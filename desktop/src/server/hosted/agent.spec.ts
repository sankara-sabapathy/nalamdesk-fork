import * as http from 'http';
import type { AddressInfo } from 'net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONTROL_HEADER, HostedAgent, parseRunPayload, type HostedRuntime, type RunPayload } from './agent';

const SECRET = 'control-secret-control-secret-0123456789';
const PAYLOAD: RunPayload = {
    clinicId: 'demo-clinic', region: 'ap-south-1', bucket: 'demo-bucket', prefix: '',
    keyParameter: '/nalamdesk/hosted/demo/key', controlSecret: SECRET, role: 'serve'
};

describe('HostedAgent', () => {
    let inner: http.Server;
    let ingress: http.Server;
    let base: string;
    let clock: number;
    let agent: HostedAgent;
    let calls: string[];
    let syncFails: boolean;
    let offset: number;

    const runtime = (): HostedRuntime => ({
        restore: async (until) => { calls.push(`restore${until ? `:${until.offset}` : ''}`); return { generation: 'g1', offset }; },
        open: async () => { calls.push('open'); },
        sync: async () => {
            calls.push('sync');
            if (syncFails) throw new Error('S3 down');
            return { generation: 'g1', offset };
        },
        stop: async () => { calls.push('stop'); },
        start: async () => { calls.push('start'); },
        console: async () => { calls.push('console'); return {}; }
    });

    beforeEach(async () => {
        calls = [];
        syncFails = false;
        offset = 100;
        clock = 1_000_000;
        inner = http.createServer((req, res) => {
            if (req.url === '/api/events') {
                res.writeHead(200, { 'content-type': 'text/event-stream' });
                res.write('data: hi\n\n');
                return;
            }
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ path: req.url, body, forwardedControl: req.headers[CONTROL_HEADER] ?? null }));
            });
        });
        await new Promise<void>((resolve) => inner.listen(0, '127.0.0.1', resolve));
        agent = new HostedAgent({
            innerPort: (inner.address() as AddressInfo).port,
            createRuntime: runtime,
            idleMs: 30 * 60_000,
            now: () => clock,
            log: () => undefined
        });
        ingress = http.createServer(agent.ingressHandler);
        await new Promise<void>((resolve) => ingress.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(ingress.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        agent.close();
        await new Promise((resolve) => ingress.close(resolve));
        inner.closeAllConnections?.();
        await new Promise((resolve) => inner.close(resolve));
    });

    const ready = async (payload: RunPayload = PAYLOAD) => {
        agent.boot(payload, 'vm-1');
        for (let i = 0; i < 50 && agent.state === 'booting'; i++) await new Promise((r) => setTimeout(r, 5));
    };
    const control = (action: string, body?: unknown, secret = SECRET) => fetch(`${base}/_hosted/${action}`, {
        method: action === 'status' ? 'GET' : 'POST',
        headers: { [CONTROL_HEADER]: secret, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {})
    });

    it('answers CLINIC_STARTING until the vault is open', async () => {
        const res = await fetch(`${base}/api/ipc/getPatients`, { method: 'POST', body: '[]' });
        expect(res.status).toBe(503);
        expect(res.headers.get('retry-after')).toBe('2');
        expect(await res.json()).toEqual({ error: 'CLINIC_STARTING' });
    });

    it('forwards API calls and confirms them only after the sync', async () => {
        await ready();
        expect(agent.state).toBe('serving');
        const res = await fetch(`${base}/api/ipc/savePatient`, { method: 'POST', body: '[{"name":"A"}]' });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ path: '/api/ipc/savePatient', body: '[{"name":"A"}]' });
        expect(calls).toEqual(['restore', 'open', 'sync']);
    });

    it('turns an unconfirmed save into an error instead of a silent success', async () => {
        await ready();
        syncFails = true;
        const res = await fetch(`${base}/api/ipc/savePatient`, { method: 'POST', body: '[]' });
        expect(res.status).toBe(503);
        expect((await res.json()).error).toMatch(/could not back up/);
    });

    it('refuses control calls without the secret and never forwards it', async () => {
        await ready();
        expect((await control('status', undefined, 'wrong')).status).toBe(403);
        const res = await fetch(`${base}/api/ipc/getPatients`, { method: 'POST', headers: { [CONTROL_HEADER]: SECRET }, body: '[]' });
        expect((await res.json()).forwardedControl).toBeNull();
    });

    it('drains to a position, refuses new requests, and can resume', async () => {
        await ready();
        const drained = await control('drain');
        expect(await drained.json()).toEqual({ position: { generation: 'g1', offset: 100 } });
        expect(calls.slice(-2)).toEqual(['stop', 'sync']);
        const blocked = await fetch(`${base}/api/ipc/getPatients`, { method: 'POST', body: '[]' });
        expect(await blocked.json()).toEqual({ error: 'HANDING_OVER' });
        expect((await (await control('resume')).json()).state).toBe('serving');
        expect(calls.at(-1)).toBe('start');
    });

    it('promotes a standby to exactly the drained position', async () => {
        await ready({ ...PAYLOAD, role: 'standby' });
        expect(agent.state).toBe('standby');
        expect(calls).toEqual(['restore']);
        const res = await control('promote', { until: { generation: 'g1', offset: 4242 } });
        expect((await res.json()).state).toBe('serving');
        expect(calls).toEqual(['restore', 'restore:4242', 'open']);
    });

    it('sleeps after the idle limit, ignoring the live stream and hello checks', async () => {
        await ready();
        await fetch(`${base}/api/ipc/getPatients`, { method: 'POST', body: '[]' });
        clock += 20 * 60_000;
        await fetch(`${base}/api/server/hello`);
        clock += 11 * 60_000;
        await agent.checkIdle();
        expect(agent.state).toBe('asleep');
        const res = await fetch(`${base}/api/ipc/getPatients`, { method: 'POST', body: '[]' });
        expect(await res.json()).toEqual({ error: 'CLINIC_ASLEEP' });
    });

    it('takes the idle limit from the run payload', async () => {
        await ready({ ...PAYLOAD, idleMinutes: 1 });
        await fetch(`${base}/api/ipc/getPatients`, { method: 'POST', body: '[]' });
        clock += 50_000;
        await agent.checkIdle();
        expect(agent.state).toBe('serving');
        clock += 11_000;
        await agent.checkIdle();
        expect(agent.state).toBe('asleep');
    });

    it('stays awake while someone keeps working', async () => {
        await ready();
        clock += 29 * 60_000;
        await fetch(`${base}/api/ipc/getPatients`, { method: 'POST', body: '[]' });
        clock += 29 * 60_000;
        await agent.checkIdle();
        expect(agent.state).toBe('serving');
    });

    it('closes live streams when it drains', async () => {
        await ready();
        const controller = new AbortController();
        const stream = await fetch(`${base}/api/events`, { signal: controller.signal });
        expect(stream.status).toBe(200);
        const reader = stream.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toContain('data: hi');
        await control('drain');
        await expect((async () => { for (;;) { const r = await reader.read(); if (r.done) return 'ended'; } })()).resolves.toBe('ended');
    });

    it('validates the run payload', () => {
        expect(() => parseRunPayload({ ...PAYLOAD, bucket: 'Bad_Bucket' })).toThrow(/bucket/);
        expect(() => parseRunPayload({ ...PAYLOAD, controlSecret: 'short' })).toThrow(/controlSecret/);
        expect(parseRunPayload({ ...PAYLOAD, role: 'anything' }).role).toBe('serve');
        expect(() => parseRunPayload({ ...PAYLOAD, idleMinutes: 0 })).toThrow(/idleMinutes/);
        expect(parseRunPayload({ ...PAYLOAD, idleMinutes: 5 }).idleMinutes).toBe(5);
        const provision = { clinicName: 'Demo Clinic', handoffParameter: '/nalamdesk/hosted/s/clinics/demo/handoff' };
        expect(parseRunPayload({ ...PAYLOAD, provision }).provision).toEqual(provision);
        expect(parseRunPayload({ ...PAYLOAD, role: 'standby', provision }).provision).toBeUndefined();
        expect(() => parseRunPayload({ ...PAYLOAD, provision: { ...provision, handoffParameter: 'no-slash' } })).toThrow(/handoffParameter/);
    });
});
