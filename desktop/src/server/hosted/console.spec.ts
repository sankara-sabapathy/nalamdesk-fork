import * as crypto from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HostedAgent, parseRunPayload, type HostedRuntime, type RunPayload } from './agent';
import { CONSOLE_BODY_HEADER, CONSOLE_CLINIC_HEADER, ConsoleVerifier, STS_BODY, type ConsoleCommand, type ConsoleOperator } from './console';

const ROLE = 'arn:aws:iam::123456789012:role/nd-hosted-sandbox-operator';
const OPERATOR_ARN = 'arn:aws:sts::123456789012:assumed-role/nd-hosted-sandbox-operator/asha';
const NOW = 1_800_000_000_000;

/** What the operator CLI sends: the command and the signed STS headers bound to it. */
function envelope(command: Record<string, unknown>, overrides: { clinic?: string; issuedAt?: number; nonce?: string; signed?: string; reason?: string } = {}) {
    const request = JSON.stringify({ reason: overrides.reason ?? 'Ticket 42: admin lost every browser', nonce: overrides.nonce ?? crypto.randomBytes(16).toString('hex'), issuedAt: overrides.issuedAt ?? NOW, ...command });
    return {
        request,
        proof: {
            host: 'sts.ap-south-1.amazonaws.com',
            'x-amz-date': '20270115T080000Z',
            'x-amz-security-token': 'session-token',
            [CONSOLE_CLINIC_HEADER]: overrides.clinic ?? 'demo-clinic',
            [CONSOLE_BODY_HEADER]: crypto.createHash('sha256').update(request).digest('hex'),
            authorization: `AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE/20270115/ap-south-1/sts/aws4_request, SignedHeaders=${overrides.signed ?? `content-type;host;x-amz-date;x-amz-security-token;${CONSOLE_BODY_HEADER};${CONSOLE_CLINIC_HEADER}`}, Signature=abc`
        }
    };
}

/** A stand-in for STS: answers the caller it was told, or rejects the signature. */
function fakeSts(answer: { arn?: string; status?: number }, seen: Array<{ url: string; init: RequestInit }> = []): typeof fetch {
    return (async (url: any, init: any) => {
        seen.push({ url: String(url), init });
        if (answer.status && answer.status !== 200) return new Response('<Error/>', { status: answer.status });
        return new Response(JSON.stringify({ GetCallerIdentityResponse: { GetCallerIdentityResult: { Arn: answer.arn, Account: '123456789012' } } }), { status: 200 });
    }) as typeof fetch;
}

describe('ConsoleVerifier', () => {
    const verifier = (sts: typeof fetch) => new ConsoleVerifier({ clinicId: 'demo-clinic', region: 'ap-south-1', operatorRoleArn: ROLE, fetchImpl: sts, now: () => NOW });

    it('accepts a session of the operator role and sends the signed request to STS in this region', async () => {
        const seen: Array<{ url: string; init: RequestInit }> = [];
        const result = await verifier(fakeSts({ arn: OPERATOR_ARN }, seen)).verify(envelope({ command: 'join-code', name: 'Front desk', minutes: 30 }));
        expect(result).toEqual({
            command: { command: 'join-code', name: 'Front desk', minutes: 30 },
            operator: { arn: OPERATOR_ARN, session: 'asha', reason: 'Ticket 42: admin lost every browser' }
        });
        expect(seen[0]!.url).toBe('https://sts.ap-south-1.amazonaws.com/');
        expect(seen[0]!.init.body).toBe(STS_BODY);
        expect((seen[0]!.init.headers as Record<string, string>)['x-amz-security-token']).toBe('session-token');
    });

    it('refuses other roles, rejected signatures, and proofs for another clinic or command', async () => {
        const v = verifier(fakeSts({ arn: OPERATOR_ARN }));
        await expect(verifier(fakeSts({ arn: 'arn:aws:sts::123456789012:assumed-role/Admin/asha' })).verify(envelope({ command: 'devices-list' }))).rejects.toThrow('NOT_AN_OPERATOR');
        await expect(verifier(fakeSts({ arn: 'arn:aws:sts::999999999999:assumed-role/nd-hosted-sandbox-operator/x' })).verify(envelope({ command: 'devices-list' }))).rejects.toThrow('NOT_AN_OPERATOR');
        await expect(verifier(fakeSts({ status: 403 })).verify(envelope({ command: 'devices-list' }))).rejects.toThrow('PROOF_REJECTED');
        await expect(v.verify(envelope({ command: 'devices-list' }, { clinic: 'other-clinic' }))).rejects.toThrow('WRONG_CLINIC');
        const tampered = envelope({ command: 'devices-list' });
        tampered.request = tampered.request.replace('devices-list', 'join-code');
        await expect(v.verify(tampered)).rejects.toThrow('PROOF_DOES_NOT_MATCH');
        await expect(v.verify(envelope({ command: 'devices-list' }, { signed: 'host;x-amz-date' }))).rejects.toThrow('PROOF_NOT_BOUND');
    });

    it('refuses old or reused proofs, missing reasons and unknown commands', async () => {
        const v = verifier(fakeSts({ arn: OPERATOR_ARN }));
        await expect(v.verify(envelope({ command: 'devices-list' }, { issuedAt: NOW - 6 * 60_000 }))).rejects.toThrow('PROOF_EXPIRED');
        const once = envelope({ command: 'devices-list' });
        await v.verify(once);
        await expect(v.verify(once)).rejects.toThrow('PROOF_REUSED');
        await expect(v.verify(envelope({ command: 'devices-list' }, { reason: '' }))).rejects.toThrow('REASON_REQUIRED');
        await expect(v.verify(envelope({ command: 'export-patients' }))).rejects.toThrow('UNKNOWN_COMMAND');
        await expect(v.verify(envelope({ command: 'join-code', minutes: 100_000 }))).rejects.toThrow('BAD_MINUTES');
        await expect(v.verify(envelope({ command: 'devices-revoke', deviceId: '../x' }))).rejects.toThrow('BAD_DEVICE_ID');
    });

    it('takes the operator role only as an IAM role ARN in the run payload', () => {
        const base = { clinicId: 'demo-clinic', region: 'ap-south-1', bucket: 'demo-bucket', keyParameter: '/k', controlSecret: 'x'.repeat(32) };
        expect(parseRunPayload({ ...base, operatorRoleArn: ROLE }).operatorRoleArn).toBe(ROLE);
        expect(() => parseRunPayload({ ...base, operatorRoleArn: 'arn:aws:iam::123456789012:user/asha' })).toThrow('operatorRoleArn');
        expect(parseRunPayload(base).operatorRoleArn).toBeUndefined();
    });
});

describe('HostedAgent console', () => {
    let ingress: http.Server;
    let base: string;
    let agent: HostedAgent;
    let ran: Array<{ command: ConsoleCommand; operator: ConsoleOperator }>;
    let calls: string[];

    const runtime = (): HostedRuntime => ({
        restore: async () => ({ generation: 'g1', offset: 1 }),
        open: async () => undefined,
        sync: async () => { calls.push('sync'); return { generation: 'g1', offset: 2 }; },
        stop: async () => undefined,
        start: async () => undefined,
        console: async (command, operator) => { calls.push('console'); ran.push({ command, operator }); return { code: 'AAAAA-BBBBB-CCCCC-DDDDD' }; }
    });

    const start = async (payload: Partial<RunPayload>) => {
        agent = new HostedAgent({ innerPort: 1, createRuntime: runtime, now: () => NOW, log: () => undefined, consoleFetch: fakeSts({ arn: OPERATOR_ARN }) });
        ingress = http.createServer(agent.ingressHandler);
        await new Promise<void>((resolve) => ingress.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(ingress.address() as AddressInfo).port}`;
        agent.boot({
            clinicId: 'demo-clinic', region: 'ap-south-1', bucket: 'demo-bucket', prefix: '', keyParameter: '/k',
            controlSecret: 'control-secret-control-secret-0123456789', role: 'serve', ...payload
        }, 'vm-1');
        for (let i = 0; i < 50 && agent.state === 'booting'; i++) await new Promise((r) => setTimeout(r, 5));
    };
    const post = (body: unknown) => fetch(`${base}/_hosted/console`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    beforeEach(() => { ran = []; calls = []; });
    afterEach(async () => {
        agent.close();
        await new Promise((resolve) => ingress.close(resolve));
    });

    it('runs a verified command without the front door secret, and confirms it once saved', async () => {
        await start({ operatorRoleArn: ROLE });
        const res = await post(envelope({ command: 'join-code', minutes: 60 }));
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ code: 'AAAAA-BBBBB-CCCCC-DDDDD' });
        expect(ran[0]!.operator.session).toBe('asha');
        expect(calls.slice(-2)).toEqual(['console', 'sync']);
    });

    it('is off without an operator role, and refuses a bad proof', async () => {
        await start({});
        expect((await post(envelope({ command: 'devices-list' }))).status).toBe(404);
        agent.close();
        await new Promise((resolve) => ingress.close(resolve));
        await start({ operatorRoleArn: ROLE });
        const res = await post(envelope({ command: 'devices-list' }, { clinic: 'other-clinic' }));
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: 'WRONG_CLINIC' });
        expect(ran).toEqual([]);
    });
});
