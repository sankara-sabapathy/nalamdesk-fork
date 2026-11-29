import { createHash, randomBytes } from 'node:crypto';
import { Hash } from '@smithy/hash-node';
import { HttpRequest } from '@smithy/protocol-http';
import { SignatureV4 } from '@smithy/signature-v4';

/**
 * The operator's side of the hosted console (desktop/src/server/hosted/console.ts
 * is the clinic VM's side). A command is sent with a signed
 * sts:GetCallerIdentity request that the VM forwards to STS to learn who sent
 * it. The signature covers the clinic and the command's hash.
 */

export const CONSOLE_CLINIC_HEADER = 'x-nalamdesk-console-clinic';
export const CONSOLE_BODY_HEADER = 'x-nalamdesk-console-body';
const STS_BODY = 'Action=GetCallerIdentity&Version=2011-06-15';
const STS_CONTENT_TYPE = 'application/x-www-form-urlencoded; charset=utf-8';

export type ConsoleCommandInput =
    | { command: 'join-code'; name?: string; minutes?: number }
    | { command: 'devices-list' }
    | { command: 'devices-revoke'; deviceId: string };

export interface Credentials {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
}

export interface ConsoleEnvelope {
    request: string;
    proof: Record<string, string>;
}

export async function signConsoleCommand(input: {
    clinicId: string;
    region: string;
    command: ConsoleCommandInput;
    reason: string;
    credentials: Credentials;
    now?: Date;
}): Promise<ConsoleEnvelope> {
    const now = input.now ?? new Date();
    const request = JSON.stringify({ ...input.command, reason: input.reason, nonce: randomBytes(16).toString('hex'), issuedAt: now.getTime() });
    const host = `sts.${input.region}.amazonaws.com`;
    const signer = new SignatureV4({
        service: 'sts', region: input.region, credentials: input.credentials,
        sha256: Hash.bind(null, 'sha256'), applyChecksum: false
    });
    const signed = await signer.sign(new HttpRequest({
        method: 'POST', protocol: 'https:', hostname: host, path: '/',
        headers: {
            host,
            'content-type': STS_CONTENT_TYPE,
            [CONSOLE_CLINIC_HEADER]: input.clinicId,
            [CONSOLE_BODY_HEADER]: createHash('sha256').update(request).digest('hex')
        },
        body: STS_BODY
    }), { signingDate: now });
    const proof = Object.fromEntries(Object.entries(signed.headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
    return { request, proof };
}

/** A role session name from the caller's own identity, so the audit log names the person. */
export function sessionNameFor(callerArn: string): string {
    const last = callerArn.split('/').pop() ?? '';
    const clean = last.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);
    return clean.length >= 2 ? clean : 'operator';
}
