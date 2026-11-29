import { randomBytes } from 'node:crypto';
import {
    CreateMicrovmAuthTokenCommand, GetMicrovmCommand, LambdaMicrovmsClient, RunMicrovmCommand, TerminateMicrovmCommand
} from '@aws-sdk/client-lambda-microvms';
import type { ClinicRecord, VmRef } from './directory.js';

/** Starting, reaching and stopping clinic MicroVMs. */

export const AGENT_PORT = 8080;
export const CONTROL_HEADER = 'x-nalamdesk-control';

export interface Position { generation: string; offset: number }

export interface AgentStatus {
    state: 'waiting' | 'booting' | 'standby' | 'serving' | 'draining' | 'drained' | 'asleep' | 'failed';
    failure: string | null;
    inFlight: number;
    idleForMs?: number;
}

export interface ProxyRequest {
    method: string;
    path: string;
    headers: Record<string, string>;
    body?: Buffer;
}

export interface ProxyResponse {
    status: number;
    headers: Headers;
    body: ReadableStream<Uint8Array> | null;
}

export interface VmControl {
    run(record: ClinicRecord, role: 'serve' | 'standby'): Promise<VmRef>;
    terminate(id: string): Promise<void>;
    /** The MicroVM's lifecycle state, or null once it is gone. */
    describe(id: string): Promise<string | null>;
    forward(vm: VmRef, request: ProxyRequest, signal?: AbortSignal): Promise<ProxyResponse>;
    status(vm: VmRef): Promise<AgentStatus | null>;
    drain(vm: VmRef): Promise<Position>;
    promote(vm: VmRef, until: Position): Promise<AgentStatus>;
    resume(vm: VmRef): Promise<AgentStatus>;
}

export interface MicrovmSettings {
    region: string;
    imageArn: () => Promise<{ arn: string; version: string }>;
    /** Minutes without a user request before the agent puts the clinic to sleep. */
    idleMinutes: number;
    /** How long a suspended VM is kept before the service ends it. */
    suspendedSeconds: number;
    maxDurationSeconds: number;
    logs: boolean;
    /** Sessions of this role may run operator console commands on the clinic's VM. */
    operatorRoleArn?: string;
}

const INGRESS = (region: string) => `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:HTTP_INGRESS`;
const EGRESS = (region: string) => `arn:aws:lambda:${region}:aws:network-connector:aws-network-connector:INTERNET_EGRESS`;
const TOKEN_MINUTES = 60;

export class MicrovmControl implements VmControl {
    private readonly tokens = new Map<string, { value: string; expiresAt: number }>();

    constructor(private readonly settings: MicrovmSettings, private readonly client = new LambdaMicrovmsClient({ region: settings.region }),
        private readonly fetchImpl: typeof fetch = fetch, private readonly now: () => number = Date.now) {}

    async run(record: ClinicRecord, role: 'serve' | 'standby'): Promise<VmRef> {
        const image = await this.settings.imageArn();
        const secret = randomBytes(32).toString('base64url');
        const payload = {
            clinicId: record.clinicId, region: this.settings.region, bucket: record.bucket, prefix: record.prefix,
            keyParameter: record.keyParameter, controlSecret: secret, role, idleMinutes: this.settings.idleMinutes,
            ...(this.settings.operatorRoleArn ? { operatorRoleArn: this.settings.operatorRoleArn } : {}),
            // Only a never-started clinic's serving VM may make a vault, and only into an empty bucket.
            ...(role === 'serve' && record.provision ? { provision: record.provision } : {}),
            // Every VM resumes the same memory snapshot; this seeds its random numbers apart.
            entropy: randomBytes(32).toString('base64')
        };
        const res = await this.client.send(new RunMicrovmCommand({
            imageIdentifier: image.arn,
            imageVersion: image.version,
            executionRoleArn: record.roleArn,
            ingressNetworkConnectors: [INGRESS(this.settings.region)],
            egressNetworkConnectors: [EGRESS(this.settings.region)],
            idlePolicy: {
                // A backstop for a tab left open after the agent slept: the agent ships its
                // last save first, so the service only suspends a VM with nothing left to do.
                maxIdleDurationSeconds: this.settings.idleMinutes * 60 + 120,
                suspendedDurationSeconds: this.settings.suspendedSeconds,
                autoResumeEnabled: true
            },
            maximumDurationInSeconds: this.settings.maxDurationSeconds,
            runHookPayload: JSON.stringify(payload),
            logging: this.settings.logs ? { cloudWatch: { logGroup: `/nalamdesk/hosted/${record.clinicId}` } } : { disabled: {} }
        }));
        if (!res.microvmId || !res.endpoint) throw new Error('RunMicrovm returned no id or endpoint.');
        return { id: res.microvmId, endpoint: res.endpoint, secret, startedAt: this.now() };
    }

    async terminate(id: string): Promise<void> {
        this.tokens.delete(id);
        try {
            await this.client.send(new TerminateMicrovmCommand({ microvmIdentifier: id }));
        } catch (error: any) {
            if (error?.name !== 'ResourceNotFoundException' && error?.name !== 'ConflictException') throw error;
        }
    }

    async describe(id: string): Promise<string | null> {
        try {
            const res = await this.client.send(new GetMicrovmCommand({ microvmIdentifier: id }));
            return res.state === 'TERMINATED' || res.state === 'TERMINATING' ? null : res.state ?? null;
        } catch (error: any) {
            if (error?.name === 'ResourceNotFoundException') return null;
            throw error;
        }
    }

    private async token(id: string): Promise<string> {
        const cached = this.tokens.get(id);
        if (cached && cached.expiresAt - 5 * 60_000 > this.now()) return cached.value;
        const res = await this.client.send(new CreateMicrovmAuthTokenCommand({
            microvmIdentifier: id, expirationInMinutes: TOKEN_MINUTES, allowedPorts: [{ port: AGENT_PORT }]
        } as any));
        const parts = (res.authToken ?? {}) as Record<string, string>;
        const value = parts['X-aws-proxy-auth'] ?? parts['x-aws-proxy-auth'] ?? Object.values(parts)[0];
        if (!value) throw new Error('CreateMicrovmAuthToken returned no token.');
        this.tokens.set(id, { value, expiresAt: this.now() + TOKEN_MINUTES * 60_000 });
        return value;
    }

    async forward(vm: VmRef, request: ProxyRequest, signal?: AbortSignal): Promise<ProxyResponse> {
        const headers = new Headers(request.headers);
        headers.set('x-aws-proxy-auth', await this.token(vm.id));
        headers.set('x-aws-proxy-port', String(AGENT_PORT));
        const res = await this.fetchImpl(`https://${vm.endpoint}${request.path}`, {
            method: request.method, headers, signal, redirect: 'manual',
            ...(request.body && request.method !== 'GET' && request.method !== 'HEAD' ? { body: new Uint8Array(request.body) } : {})
        });
        return { status: res.status, headers: res.headers, body: res.body };
    }

    private async control<T>(vm: VmRef, action: string, body?: unknown, timeoutMs = 60_000): Promise<{ status: number; json: T }> {
        const res = await this.forward(vm, {
            method: action === 'status' ? 'GET' : 'POST',
            path: `/_hosted/${action}`,
            headers: { [CONTROL_HEADER]: vm.secret, 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: Buffer.from(JSON.stringify(body)) })
        }, AbortSignal.timeout(timeoutMs));
        const text = res.body ? await new Response(res.body).text() : '';
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* not the agent */ }
        return { status: res.status, json };
    }

    async status(vm: VmRef): Promise<AgentStatus | null> {
        try {
            const res = await this.control<AgentStatus>(vm, 'status', undefined, 5_000);
            return res.status === 200 && res.json?.state ? res.json : null;
        } catch {
            return null;
        }
    }

    async drain(vm: VmRef): Promise<Position> {
        const res = await this.control<{ position: Position; error?: string }>(vm, 'drain');
        if (res.status !== 200 || !res.json?.position) throw new Error(`drain failed: ${res.status} ${(res.json as any)?.error ?? ''}`);
        return res.json.position;
    }

    async promote(vm: VmRef, until: Position): Promise<AgentStatus> {
        const res = await this.control<AgentStatus>(vm, 'promote', { until }, 120_000);
        if (res.status !== 200 || res.json?.state !== 'serving') throw new Error(`promote failed: ${res.status} ${(res.json as any)?.error ?? ''}`);
        return res.json;
    }

    async resume(vm: VmRef): Promise<AgentStatus> {
        const res = await this.control<AgentStatus>(vm, 'resume');
        if (res.status !== 200) throw new Error(`resume failed: ${res.status} ${(res.json as any)?.error ?? ''}`);
        return res.json;
    }
}
