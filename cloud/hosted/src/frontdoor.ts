import type { ClinicRecord, Directory, VmRef } from './directory.js';
import type { ProxyRequest, ProxyResponse, VmControl } from './vms.js';

/**
 * Routes a clinic's API requests to its MicroVM, starting one when the
 * clinic is asleep and replacing it after `handoverAfterMs`.
 *
 * Every state change is a conditional write on the clinic's directory row,
 * and each step can be repeated by any front-door environment, so a step
 * interrupted halfway is finished by the next request rather than lost.
 */

export interface FrontDoorOptions {
    directory: Directory;
    vms: VmControl;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    log?: (line: string) => void;
    /** How long a request is held while the clinic starts or hands over. */
    holdMs?: number;
    /** A boot or handover step with no progress for this long is retried or abandoned. */
    staleMs?: number;
    handoverAfterMs?: number;
    /** Hand over even if the clinic is busy. */
    forceHandoverAfterMs?: number;
    /** The old VM must have been quiet this long before a handover. */
    quietMs?: number;
    handoverRetryMs?: number;
    pollMs?: number;
}

export type Outcome =
    | { kind: 'proxied'; response: ProxyResponse }
    | { kind: 'error'; status: number; error: string };

const HOUR = 60 * 60_000;

export class FrontDoor {
    private readonly now: () => number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly log: (line: string) => void;
    private readonly holdMs: number;
    private readonly staleMs: number;
    private readonly handoverAfterMs: number;
    private readonly forceHandoverAfterMs: number;
    private readonly quietMs: number;
    private readonly handoverRetryMs: number;
    private readonly pollMs: number;
    private readonly handovers = new Set<string>();

    constructor(private readonly options: FrontDoorOptions) {
        this.now = options.now ?? Date.now;
        this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        this.log = options.log ?? ((line) => console.log(`[FrontDoor] ${line}`));
        this.holdMs = options.holdMs ?? 30_000;
        this.staleMs = options.staleMs ?? 90_000;
        this.handoverAfterMs = options.handoverAfterMs ?? 5 * HOUR;
        this.forceHandoverAfterMs = options.forceHandoverAfterMs ?? 6 * HOUR;
        this.quietMs = options.quietMs ?? 5_000;
        this.handoverRetryMs = options.handoverRetryMs ?? 10 * 60_000;
        this.pollMs = options.pollMs ?? 500;
    }

    private get directory() { return this.options.directory; }

    /** The clinic's id and name for the sign-in pages, or null if it is unknown or disabled. Never wakes it. */
    async clinicInfo(clinicId: string): Promise<{ id: string; name: string } | null> {
        const row = await this.directory.get(clinicId);
        return row && row.status === 'active' ? { id: row.clinicId, name: row.name ?? row.clinicId } : null;
    }
    private get vms() { return this.options.vms; }

    /**
     * `wake` is false for the app's background checks (hello probes, the live
     * stream), so an open tab never keeps a clinic awake or wakes it.
     */
    async route(clinicId: string, request: ProxyRequest, wake: boolean): Promise<Outcome> {
        const deadline = this.now() + this.holdMs;
        for (;;) {
            const row = await this.directory.get(clinicId);
            if (!row || row.status !== 'active') return { kind: 'error', status: 404, error: 'UNKNOWN_CLINIC' };
            const late = this.now() >= deadline;

            if (row.state === 'asleep') {
                if (!wake) return { kind: 'error', status: 503, error: 'CLINIC_ASLEEP' };
                await this.boot(row);
                continue;
            }

            if (row.state === 'booting') {
                const verdict = await this.checkBoot(row);
                if (verdict === 'failed') return { kind: 'error', status: 503, error: 'CLINIC_FAILED' };
                if (verdict === 'ready') continue;
                if (late) return { kind: 'error', status: 503, error: 'CLINIC_STARTING' };
                await this.sleep(this.pollMs);
                continue;
            }

            if (row.state === 'handover') {
                if (this.now() - row.stateSince > this.staleMs / 3) await this.finishHandover(row);
                else if (late) return { kind: 'error', status: 503, error: 'HANDING_OVER' };
                else await this.sleep(this.pollMs / 2);
                continue;
            }

            // serving. A due handover happens before this request, while the
            // clinic has been quiet: the old VM's idle time is the gap since its last request.
            if (wake && row.standby && await this.considerHandover(row)) continue;
            const vm = row.vm!;
            let response: ProxyResponse;
            try {
                response = await this.vms.forward(vm, request);
            } catch (error: any) {
                this.log(`${clinicId}: forward failed (${error?.message ?? error}); checking the VM.`);
                if (await this.vms.describe(vm.id).catch(() => 'UNKNOWN') === null) await this.markAsleep(row, 'VM gone');
                else if (late) return { kind: 'error', status: 502, error: 'CLINIC_UNREACHABLE' };
                else await this.sleep(this.pollMs);
                continue;
            }
            const reason = await agentRefusal(response);
            if (reason === 'CLINIC_ASLEEP' || reason === 'CLINIC_FAILED') {
                await this.markAsleep(row, reason);
                if (!wake) return { kind: 'error', status: 503, error: 'CLINIC_ASLEEP' };
                continue;
            }
            if (reason) {
                // HANDING_OVER or CLINIC_STARTING: the directory catches up in a moment.
                if (late) return { kind: 'error', status: 503, error: reason };
                await this.sleep(this.pollMs / 2);
                continue;
            }
            if (response.status === 403 || response.status === 502 || response.status === 404) {
                // The MicroVM proxy itself answered: the VM is gone or not ready.
                if (await this.vms.describe(vm.id).catch(() => 'UNKNOWN') === null) {
                    await this.markAsleep(row, `proxy ${response.status}`);
                    continue;
                }
            }
            // Starts the standby in the background; the switch itself waits for a quiet moment above.
            if (wake && !row.standby) void this.considerHandover(row);
            return { kind: 'proxied', response };
        }
    }

    private async boot(row: ClinicRecord): Promise<void> {
        const claimed = await this.directory.replace(row, { ...row, state: 'booting', stateSince: this.now(), vm: null, standby: null });
        if (!claimed) return;
        let vm: VmRef;
        try {
            vm = await this.vms.run(claimed, 'serve');
        } catch (error: any) {
            this.log(`${row.clinicId}: RunMicrovm failed: ${error?.message ?? error}`);
            await this.directory.replace(claimed, { ...claimed, state: 'asleep', stateSince: this.now() });
            throw error;
        }
        this.log(`${row.clinicId}: booting ${vm.id}.`);
        if (!await this.directory.replace(claimed, { ...claimed, vm })) await this.vms.terminate(vm.id).catch(() => undefined);
    }

    private async checkBoot(row: ClinicRecord): Promise<'ready' | 'waiting' | 'failed'> {
        const stale = this.now() - row.stateSince > this.staleMs;
        if (!row.vm) {
            if (stale) await this.markAsleep(row, 'boot never started');
            return stale ? 'ready' : 'waiting';
        }
        const status = await this.vms.status(row.vm);
        if (status?.state === 'serving') {
            await this.directory.replace(row, { ...row, state: 'serving', stateSince: this.now(), provision: null });
            this.log(`${row.clinicId}: serving after ${this.now() - row.vm.startedAt} ms.`);
            return 'ready';
        }
        if (status?.state === 'failed' || stale) {
            this.log(`${row.clinicId}: boot failed: ${status?.failure ?? 'no answer'}`);
            await this.markAsleep(row, 'boot failed');
            return 'failed';
        }
        return 'waiting';
    }

    private async markAsleep(row: ClinicRecord, why: string): Promise<void> {
        const done = await this.directory.replace(row, { ...row, state: 'asleep', stateSince: this.now(), vm: null, standby: null });
        if (!done) return;
        this.log(`${row.clinicId}: asleep (${why}).`);
        for (const vm of [row.vm, row.standby]) if (vm) await this.vms.terminate(vm.id).catch(() => undefined);
    }

    /**
     * Starts or advances the 5-hour handover. Returns true when the directory
     * row changed, so the caller reads it again.
     */
    async considerHandover(row: ClinicRecord): Promise<boolean> {
        if (row.state !== 'serving' || !row.vm || this.handovers.has(row.clinicId)) return false;
        const age = this.now() - row.vm.startedAt;
        if (age < this.handoverAfterMs || this.now() < row.handoverNotBefore) return false;
        this.handovers.add(row.clinicId);
        try {
            if (!row.standby) {
                const standby = await this.vms.run(row, 'standby');
                this.log(`${row.clinicId}: warming standby ${standby.id}.`);
                if (!await this.directory.replace(row, { ...row, standby })) await this.vms.terminate(standby.id).catch(() => undefined);
                return true;
            }
            const standby = await this.vms.status(row.standby);
            if (standby?.state === 'failed' || (!standby && this.now() - row.standby.startedAt > this.staleMs)) {
                this.log(`${row.clinicId}: standby failed (${standby?.failure ?? 'no answer'}); retrying later.`);
                await this.vms.terminate(row.standby.id).catch(() => undefined);
                await this.directory.replace(row, { ...row, standby: null, handoverNotBefore: this.now() + this.handoverRetryMs });
                return true;
            }
            if (standby?.state !== 'standby') return false;
            const current = await this.vms.status(row.vm);
            const quiet = !!current && current.inFlight === 0 && (current.idleForMs ?? 0) >= this.quietMs;
            if (!quiet && age < this.forceHandoverAfterMs) return false;
            const claimed = await this.directory.replace(row, { ...row, state: 'handover', stateSince: this.now() });
            if (claimed) await this.finishHandover(claimed);
            return true;
        } catch (error: any) {
            this.log(`${row.clinicId}: handover step failed: ${error?.message ?? error}`);
            return false;
        } finally {
            this.handovers.delete(row.clinicId);
        }
    }

    /** Drain the old VM, promote the standby to exactly its last save, switch. Safe to repeat. */
    private async finishHandover(row: ClinicRecord): Promise<void> {
        const old = row.vm, standby = row.standby;
        if (!old || !standby) {
            await this.markAsleep(row, 'handover without both VMs');
            return;
        }
        const started = this.now();
        try {
            const position = await this.vms.drain(old);
            await this.vms.promote(standby, position);
            const done = await this.directory.replace(row, {
                ...row, state: 'serving', stateSince: this.now(), vm: standby, standby: null, handoverNotBefore: 0
            });
            if (done) {
                this.log(`${row.clinicId}: handed over to ${standby.id} in ${this.now() - started} ms.`);
                await this.vms.terminate(old.id).catch(() => undefined);
            }
        } catch (error: any) {
            this.log(`${row.clinicId}: handover failed (${error?.message ?? error}); resuming the old VM.`);
            await this.vms.terminate(standby.id).catch(() => undefined);
            try {
                await this.vms.resume(old);
                await this.directory.replace(row, {
                    ...row, state: 'serving', stateSince: this.now(), standby: null, handoverNotBefore: this.now() + this.handoverRetryMs
                });
            } catch {
                // The old VM can't serve again; the next request boots a fresh one from the bucket.
                await this.markAsleep(row, 'old VM could not resume');
            }
        }
    }
}

/** The agent's own 503 reasons (as opposed to an application error). */
async function agentRefusal(response: ProxyResponse): Promise<string | null> {
    if (response.status !== 503 || !String(response.headers.get('content-type') ?? '').includes('application/json')) return null;
    if (!response.body) return null;
    const text = await new Response(response.body).text();
    let error: unknown;
    try { error = JSON.parse(text)?.error; } catch { /* not JSON */ }
    // The body was consumed; hand back an equivalent one if this is an application 503.
    response.body = new Response(text).body;
    return typeof error === 'string' && /^(CLINIC_ASLEEP|CLINIC_STARTING|CLINIC_FAILED|HANDING_OVER)$/.test(error) ? error : null;
}
