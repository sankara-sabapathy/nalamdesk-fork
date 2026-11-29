import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryDirectory, type ClinicRecord, type VmRef } from '../src/directory.js';
import { FrontDoor } from '../src/frontdoor.js';
import type { AgentStatus, Position, ProxyRequest, ProxyResponse, VmControl } from '../src/vms.js';

const HOUR = 3_600_000;

class FakeVms implements VmControl {
    vms = new Map<string, { ref: VmRef; role: string; agent: AgentStatus; alive: boolean; served: string[] }>();
    log: string[] = [];
    next = 1;
    failPromote = false;
    constructor(private readonly clock: { t: number }) {}
    provisioned: string[] = [];
    async run(record: ClinicRecord, role: 'serve' | 'standby'): Promise<VmRef> {
        if (record.provision) this.provisioned.push(`${role} ${record.provision.clinicName}`);
        const ref = { id: `vm-${this.next++}`, endpoint: 'e', secret: 's', startedAt: this.clock.t };
        this.vms.set(ref.id, { ref, role, agent: { state: 'booting', failure: null, inFlight: 0, idleForMs: 0 }, alive: true, served: [] });
        this.log.push(`run ${ref.id} ${role}`);
        return ref;
    }
    async terminate(id: string) { const vm = this.vms.get(id); if (vm) vm.alive = false; this.log.push(`terminate ${id}`); }
    async describe(id: string) { return this.vms.get(id)?.alive ? 'RUNNING' : null; }
    async forward(vm: VmRef, request: ProxyRequest): Promise<ProxyResponse> {
        const v = this.vms.get(vm.id)!;
        if (!v.alive) throw new Error('connection refused');
        if (v.agent.state !== 'serving') {
            const error = v.agent.state === 'asleep' ? 'CLINIC_ASLEEP' : v.agent.state.startsWith('drain') ? 'HANDING_OVER' : 'CLINIC_STARTING';
            return { status: 503, headers: new Headers({ 'content-type': 'application/json' }), body: new Response(JSON.stringify({ error })).body };
        }
        v.served.push(request.path);
        return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), body: new Response(`{"vm":"${vm.id}"}`).body };
    }
    async status(vm: VmRef) { const v = this.vms.get(vm.id); return v?.alive ? { ...v.agent } : null; }
    async drain(vm: VmRef): Promise<Position> { this.vms.get(vm.id)!.agent.state = 'drained'; this.log.push(`drain ${vm.id}`); return { generation: 'g', offset: 7 }; }
    async promote(vm: VmRef, until: Position) {
        if (this.failPromote) throw new Error('promote failed');
        this.vms.get(vm.id)!.agent.state = 'serving'; this.log.push(`promote ${vm.id} ${until.offset}`); return this.vms.get(vm.id)!.agent;
    }
    async resume(vm: VmRef) { this.vms.get(vm.id)!.agent.state = 'serving'; this.log.push(`resume ${vm.id}`); return this.vms.get(vm.id)!.agent; }
    ready(id: string, state: AgentStatus['state'] = 'serving') { this.vms.get(id)!.agent.state = state; }
}

describe('FrontDoor', () => {
    let clock: { t: number };
    let directory: MemoryDirectory;
    let vms: FakeVms;
    let door: FrontDoor;
    const req: ProxyRequest = { method: 'POST', path: '/api/ipc/getPatients', headers: {} };

    beforeEach(() => {
        clock = { t: 10 * HOUR };
        directory = new MemoryDirectory();
        directory.rows.set('demo', {
            clinicId: 'demo', version: 1, status: 'active', bucket: 'b', prefix: '', keyParameter: '/k', roleArn: 'arn:role',
            state: 'asleep', stateSince: 0, vm: null, standby: null, handoverNotBefore: 0, provision: null
        });
        vms = new FakeVms(clock);
        door = new FrontDoor({
            directory, vms, now: () => clock.t, log: () => undefined, holdMs: 30_000, staleMs: 90_000, pollMs: 500,
            // Each wait advances the clock; the first boot becomes ready after one poll.
            sleep: async (ms) => { clock.t += ms; for (const v of vms.vms.values()) if (v.agent.state === 'booting' && v.role === 'serve') v.agent.state = 'serving'; }
        });
    });

    const body = async (outcome: Awaited<ReturnType<FrontDoor['route']>>) =>
        outcome.kind === 'proxied' ? JSON.parse(await new Response(outcome.response.body).text()) : outcome;

    it('does not wake a sleeping clinic for background checks', async () => {
        expect(await door.route('demo', { ...req, path: '/api/server/hello' }, false)).toEqual({ kind: 'error', status: 503, error: 'CLINIC_ASLEEP' });
        expect(vms.log).toEqual([]);
    });

    it('boots on a real request, holds it, then serves it', async () => {
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: 'vm-1' });
        expect(vms.log).toEqual(['run vm-1 serve']);
        expect((await directory.get('demo'))!.state).toBe('serving');
    });

    it('sets up a new clinic on its first boot only', async () => {
        const row = directory.rows.get('demo')!;
        row.provision = { clinicName: 'Demo Clinic', handoffParameter: '/h' };
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: 'vm-1' });
        expect(vms.provisioned).toEqual(['serve Demo Clinic']);
        expect((await directory.get('demo'))!.provision).toBeNull();
    });

    it('answers CLINIC_STARTING when the boot takes longer than the hold', async () => {
        door = new FrontDoor({ directory, vms, now: () => clock.t, log: () => undefined, holdMs: 2_000, sleep: async (ms) => { clock.t += ms; } });
        expect(await door.route('demo', req, true)).toEqual({ kind: 'error', status: 503, error: 'CLINIC_STARTING' });
        expect((await directory.get('demo'))!.state).toBe('booting');
    });

    it('marks a failed boot asleep and says so', async () => {
        door = new FrontDoor({ directory, vms, now: () => clock.t, log: () => undefined, sleep: async (ms) => { clock.t += ms; vms.ready('vm-1', 'failed'); } });
        expect(await door.route('demo', req, true)).toEqual({ kind: 'error', status: 503, error: 'CLINIC_FAILED' });
        expect((await directory.get('demo'))!.state).toBe('asleep');
        expect(vms.log).toContain('terminate vm-1');
    });

    it('notices a clinic that went to sleep and boots a fresh VM on the next click', async () => {
        await door.route('demo', req, true);
        vms.ready('vm-1', 'asleep');
        expect(await door.route('demo', { ...req, path: '/api/events' }, false)).toEqual({ kind: 'error', status: 503, error: 'CLINIC_ASLEEP' });
        expect(vms.log).toContain('terminate vm-1');
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: 'vm-2' });
    });

    it('replaces a VM that disappeared', async () => {
        await door.route('demo', req, true);
        vms.vms.get('vm-1')!.alive = false;
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: 'vm-2' });
    });

    it('never runs two VMs when two environments race to boot', async () => {
        const second = new FrontDoor({ directory, vms, now: () => clock.t, log: () => undefined, sleep: async (ms) => { clock.t += ms; for (const v of vms.vms.values()) if (v.agent.state === 'booting') v.agent.state = 'serving'; } });
        await Promise.all([door.route('demo', req, true), second.route('demo', req, true)]);
        expect(vms.log.filter((l) => l.startsWith('run'))).toEqual(['run vm-1 serve']);
    });

    it('hands over after five hours: warm a standby, drain, promote, switch', async () => {
        await door.route('demo', req, true);
        clock.t += 5 * HOUR + 1;
        let row = (await directory.get('demo'))!;
        await door.considerHandover(row);
        expect(vms.log.at(-1)).toBe('run vm-2 standby');
        vms.ready('vm-2', 'standby');
        vms.vms.get('vm-1')!.agent.idleForMs = 10_000;
        row = (await directory.get('demo'))!;
        await door.considerHandover(row);
        expect(vms.log.slice(-3)).toEqual(['drain vm-1', 'promote vm-2 7', 'terminate vm-1']);
        row = (await directory.get('demo'))!;
        expect(row.state).toBe('serving');
        expect(row.vm!.id).toBe('vm-2');
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: 'vm-2' });
    });

    it('switches before a request that follows a quiet gap, so that request reaches the new VM', async () => {
        await door.route('demo', req, true);
        clock.t += 5 * HOUR + 1;
        await door.route('demo', req, true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(vms.log.at(-1)).toBe('run vm-2 standby');
        vms.ready('vm-2', 'standby');
        vms.vms.get('vm-1')!.agent.idleForMs = 1_000;
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: 'vm-1' });
        vms.vms.get('vm-1')!.agent.idleForMs = 8_000;
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: 'vm-2' });
        expect(vms.log.slice(-3)).toEqual(['drain vm-1', 'promote vm-2 7', 'terminate vm-1']);
        expect(vms.vms.get('vm-1')!.served).toHaveLength(3);
    });

    it('waits for a quiet moment, but not past the forced limit', async () => {
        await door.route('demo', req, true);
        clock.t += 5 * HOUR + 1;
        await door.considerHandover((await directory.get('demo'))!);
        vms.ready('vm-2', 'standby');
        vms.vms.get('vm-1')!.agent.idleForMs = 1_000;
        await door.considerHandover((await directory.get('demo'))!);
        expect((await directory.get('demo'))!.vm!.id).toBe('vm-1');
        clock.t += HOUR;
        await door.considerHandover((await directory.get('demo'))!);
        expect((await directory.get('demo'))!.vm!.id).toBe('vm-2');
    });

    it('resumes the old VM when the standby cannot take over', async () => {
        await door.route('demo', req, true);
        clock.t += 5 * HOUR + 1;
        await door.considerHandover((await directory.get('demo'))!);
        vms.ready('vm-2', 'standby');
        vms.vms.get('vm-1')!.agent.idleForMs = 10_000;
        vms.failPromote = true;
        await door.considerHandover((await directory.get('demo'))!);
        const row = (await directory.get('demo'))!;
        expect(row.state).toBe('serving');
        expect(row.vm!.id).toBe('vm-1');
        expect(row.standby).toBeNull();
        expect(row.handoverNotBefore).toBeGreaterThan(clock.t);
        expect(vms.log).toEqual(expect.arrayContaining(['terminate vm-2', 'resume vm-1']));
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: 'vm-1' });
    });

    it('finishes a handover another environment left halfway', async () => {
        await door.route('demo', req, true);
        const row = (await directory.get('demo'))!;
        const standby = await vms.run(row, 'standby');
        vms.ready(standby.id, 'standby');
        await directory.replace(row, { ...row, state: 'handover', stateSince: clock.t, standby });
        clock.t += 60_000;
        expect(await body(await door.route('demo', req, true))).toEqual({ vm: standby.id });
    });

    it('rejects unknown and disabled clinics', async () => {
        expect(await door.route('nope', req, true)).toEqual({ kind: 'error', status: 404, error: 'UNKNOWN_CLINIC' });
        const row = (await directory.get('demo'))!;
        await directory.replace(row, { ...row, status: 'disabled' });
        expect(await door.route('demo', req, true)).toEqual({ kind: 'error', status: 404, error: 'UNKNOWN_CLINIC' });
    });
});
