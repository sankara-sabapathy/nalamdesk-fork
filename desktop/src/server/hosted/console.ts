import * as crypto from 'crypto';

/**
 * The hosted operator console: the hosted form of running `nalamdesk-server
 * join-code` or `devices` on a self-hosted server's machine.
 *
 * There is no shell into a clinic's MicroVM, so an operator sends the command
 * to the VM itself. The caller proves who they are the way HashiCorp Vault's
 * AWS IAM auth does: they sign an `sts:GetCallerIdentity` request with their
 * AWS credentials and send the signed headers, and the VM sends that request
 * to STS. STS checks the signature and answers with the caller's ARN, which
 * must be a session of the stage's operator role. The signature covers the
 * clinic and a hash of the command, so a proof works for one command on one
 * clinic, once, within a few minutes.
 *
 * Only these commands exist. None of them reads patient data.
 */

export const CONSOLE_CLINIC_HEADER = 'x-nalamdesk-console-clinic';
export const CONSOLE_BODY_HEADER = 'x-nalamdesk-console-body';
export const STS_BODY = 'Action=GetCallerIdentity&Version=2011-06-15';
export const STS_CONTENT_TYPE = 'application/x-www-form-urlencoded; charset=utf-8';
const MAX_AGE_MS = 5 * 60_000;

export type ConsoleCommand =
    | { command: 'join-code'; name?: string; minutes: number }
    | { command: 'devices-list' }
    | { command: 'devices-revoke'; deviceId: string };

export interface ConsoleOperator {
    /** The verified STS ARN, e.g. arn:aws:sts::123456789012:assumed-role/nd-hosted-sandbox-operator/asha */
    arn: string;
    /** The role session name: who the operator is. */
    session: string;
    /** Why, e.g. a support ticket. */
    reason: string;
}

export interface ConsoleEnvelope {
    /** The command as JSON text; its SHA-256 is signed into the proof. */
    request: string;
    /** Headers of a SigV4-signed sts:GetCallerIdentity request. */
    proof: Record<string, string>;
}

interface ConsoleRequest {
    command: string;
    name?: unknown;
    minutes?: unknown;
    deviceId?: unknown;
    reason?: unknown;
    nonce?: unknown;
    issuedAt?: unknown;
}

export class ConsoleError extends Error {
    constructor(readonly status: number, code: string) {
        super(code);
    }
}

export interface ConsoleVerifierOptions {
    clinicId: string;
    region: string;
    /** arn:aws:iam::<account>:role/<path/>name: only its sessions may run commands. */
    operatorRoleArn: string;
    fetchImpl?: typeof fetch;
    now?: () => number;
}

const ROLE_ARN = /^arn:aws:iam::(\d{12}):role\/(?:[\w+=,.@-]+\/)*([\w+=,.@-]{1,64})$/;

export function isOperatorRoleArn(value: unknown): value is string {
    return typeof value === 'string' && ROLE_ARN.test(value);
}

export class ConsoleVerifier {
    private readonly seen = new Map<string, number>();
    private readonly account: string;
    private readonly roleName: string;

    constructor(private readonly options: ConsoleVerifierOptions) {
        const match = ROLE_ARN.exec(options.operatorRoleArn);
        if (!match) throw new Error('operatorRoleArn is not an IAM role ARN.');
        this.account = match[1]!;
        this.roleName = match[2]!;
    }

    private get now() {
        return (this.options.now ?? Date.now)();
    }

    /** Checks the envelope and returns the command and the verified operator. */
    async verify(envelope: unknown): Promise<{ command: ConsoleCommand; operator: ConsoleOperator }> {
        const { request, proof } = (envelope ?? {}) as Partial<ConsoleEnvelope>;
        if (typeof request !== 'string' || request.length > 4096 || !proof || typeof proof !== 'object') throw new ConsoleError(400, 'BAD_CONSOLE_REQUEST');
        const headers = Object.fromEntries(Object.entries(proof).map(([k, v]) => [k.toLowerCase(), String(v)]));

        // The proof must be bound to this clinic and this exact command.
        if (headers[CONSOLE_CLINIC_HEADER] !== this.options.clinicId) throw new ConsoleError(403, 'WRONG_CLINIC');
        if (headers[CONSOLE_BODY_HEADER] !== crypto.createHash('sha256').update(request).digest('hex')) throw new ConsoleError(403, 'PROOF_DOES_NOT_MATCH');
        const signed = /SignedHeaders=([^,\s]+)/.exec(headers['authorization'] ?? '')?.[1]?.split(';') ?? [];
        for (const name of ['host', 'x-amz-date', CONSOLE_CLINIC_HEADER, CONSOLE_BODY_HEADER]) {
            if (!signed.includes(name)) throw new ConsoleError(403, 'PROOF_NOT_BOUND');
        }

        const body = parseRequest(request);
        const issuedAt = Number(body.issuedAt);
        if (!Number.isFinite(issuedAt) || Math.abs(this.now - issuedAt) > MAX_AGE_MS) throw new ConsoleError(403, 'PROOF_EXPIRED');
        const nonce = typeof body.nonce === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(body.nonce) ? body.nonce : null;
        if (!nonce) throw new ConsoleError(400, 'BAD_CONSOLE_REQUEST');
        for (const [key, at] of this.seen) if (at < this.now - 2 * MAX_AGE_MS) this.seen.delete(key);
        if (this.seen.has(nonce)) throw new ConsoleError(403, 'PROOF_REUSED');

        // Spent before STS answers, so two copies of one proof can't both run.
        this.seen.set(nonce, this.now);
        const arn = await this.callerArn(headers);
        const prefix = `arn:aws:sts::${this.account}:assumed-role/${this.roleName}/`;
        if (!arn.startsWith(prefix)) throw new ConsoleError(403, 'NOT_AN_OPERATOR');

        const reason = typeof body.reason === 'string' ? body.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : '';
        if (reason.length < 3 || reason.length > 200) throw new ConsoleError(400, 'REASON_REQUIRED');
        return { command: parseCommand(body), operator: { arn, session: arn.slice(prefix.length), reason } };
    }

    /** Sends the signed request to STS, which answers only when the signature is valid. */
    private async callerArn(headers: Record<string, string>): Promise<string> {
        const host = `sts.${this.options.region}.amazonaws.com`;
        if (headers['host'] && headers['host'] !== host) throw new ConsoleError(403, 'PROOF_NOT_FOR_STS');
        const forward: Record<string, string> = { 'content-type': STS_CONTENT_TYPE, accept: 'application/json' };
        for (const name of ['authorization', 'x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256', CONSOLE_CLINIC_HEADER, CONSOLE_BODY_HEADER]) {
            if (headers[name]) forward[name] = headers[name]!;
        }
        let res: Response;
        try {
            res = await (this.options.fetchImpl ?? fetch)(`https://${host}/`, {
                method: 'POST', headers: forward, body: STS_BODY, signal: AbortSignal.timeout(10_000)
            });
        } catch {
            throw new ConsoleError(502, 'STS_UNREACHABLE');
        }
        if (res.status === 403 || res.status === 400) throw new ConsoleError(403, 'PROOF_REJECTED');
        if (!res.ok) throw new ConsoleError(502, 'STS_FAILED');
        const json = await res.json().catch(() => null) as any;
        const arn = json?.GetCallerIdentityResponse?.GetCallerIdentityResult?.Arn;
        if (typeof arn !== 'string') throw new ConsoleError(502, 'STS_FAILED');
        return arn;
    }
}

function parseRequest(text: string): ConsoleRequest {
    try {
        const value = JSON.parse(text);
        if (value && typeof value === 'object' && typeof value.command === 'string') return value;
    } catch { /* fall through */ }
    throw new ConsoleError(400, 'BAD_CONSOLE_REQUEST');
}

function parseCommand(body: ConsoleRequest): ConsoleCommand {
    switch (body.command) {
        case 'join-code': {
            const minutes = body.minutes === undefined ? 60 : Number(body.minutes);
            if (!Number.isInteger(minutes) || minutes < 1 || minutes > 24 * 60) throw new ConsoleError(400, 'BAD_MINUTES');
            const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) : '';
            return { command: 'join-code', minutes, ...(name ? { name } : {}) };
        }
        case 'devices-list':
            return { command: 'devices-list' };
        case 'devices-revoke':
            if (typeof body.deviceId !== 'string' || !/^[\w-]{1,64}$/.test(body.deviceId)) throw new ConsoleError(400, 'BAD_DEVICE_ID');
            return { command: 'devices-revoke', deviceId: body.deviceId };
        default:
            throw new ConsoleError(400, 'UNKNOWN_COMMAND');
    }
}
