import * as crypto from 'crypto';
import * as http from 'http';
import { ConsoleError, ConsoleVerifier, isOperatorRoleArn, type ConsoleCommand, type ConsoleOperator } from './console';
import type { StreamPosition } from './vault-stream';

/**
 * The process inside a clinic's MicroVM. It owns the public port and stands
 * between the front door and the NalamDesk server running on loopback:
 *
 * - answers 503 with a reason while the clinic boots, sleeps or hands over;
 * - forwards requests while serving, and confirms an API response only once
 *   the save it made is in the bucket (`runtime.sync()`);
 * - takes `/_hosted/*` control calls from the front door (status, drain,
 *   promote, resume), authenticated with the secret from the run hook;
 * - takes `/_hosted/console` commands from operators, authenticated with
 *   their AWS identity (console.ts), not with the front door's secret;
 * - puts the clinic to sleep after `idleMs` with no user request.
 *
 * The MicroVM lifecycle hooks (`/aws/lambda-microvms/runtime/v1/*`) arrive on
 * a separate port that is not reachable through ingress.
 */

export type AgentState = 'waiting' | 'booting' | 'standby' | 'serving' | 'draining' | 'drained' | 'asleep' | 'failed';

export interface RunPayload {
    clinicId: string;
    region: string;
    bucket: string;
    prefix?: string;
    keyParameter: string;
    controlSecret: string;
    /** standby restores but does not open the vault until promoted (a handover). */
    role: 'serve' | 'standby';
    /** Minutes without a user request before the clinic sleeps; the front door sets it. */
    idleMinutes?: number;
    /**
     * Set only for a clinic that was never started: with an empty bucket, the VM
     * makes the vault itself and leaves the one-time sign-in details in
     * `handoffParameter`. A bucket that holds a vault is always restored instead.
     */
    provision?: { clinicName: string; handoffParameter: string };
    /** Sessions of this IAM role may run operator console commands (console.ts). */
    operatorRoleArn?: string;
}

/** What the agent drives; main.ts builds it over the real vault and server. */
export interface HostedRuntime {
    /** Fetches the key and restores the vault from the bucket, up to `until` when given. */
    restore(until?: StreamPosition): Promise<StreamPosition>;
    /** Unlocks the vault, starts streaming and the server on loopback. */
    open(): Promise<void>;
    /** Uploads every save made so far. */
    sync(): Promise<StreamPosition>;
    /** Stops the server and its background work; the vault stays open. */
    stop(): Promise<void>;
    /** Starts the server again after stop() (an aborted handover). */
    start(): Promise<void>;
    /** Runs a verified operator console command against the open vault. */
    console(command: ConsoleCommand, operator: ConsoleOperator): Promise<unknown>;
}

export interface AgentOptions {
    innerPort: number;
    createRuntime(payload: RunPayload, microvmId: string): HostedRuntime;
    idleMs?: number;
    drainTimeoutMs?: number;
    now?: () => number;
    log?: (line: string) => void;
    /** Reaches STS for console proofs; tests replace it. */
    consoleFetch?: typeof fetch;
}

export const CONTROL_HEADER = 'x-nalamdesk-control';
const HOOK_PREFIX = '/aws/lambda-microvms/runtime/v1/';
/** Requests that don't count as someone using the app. */
const PASSIVE_PATHS = ['/api/events', '/api/server/hello', '/api/auth/refresh'];
const STREAM_PATHS = ['/api/events'];
const MAX_BODY = 32 * 1024 * 1024;

export class HostedAgent {
    state: AgentState = 'waiting';
    private runtime: HostedRuntime | null = null;
    private payload: RunPayload | null = null;
    private failure: string | null = null;
    private lastActivity: number;
    private startedAt: number;
    private inFlight = 0;
    private readonly idleWaiters: Array<() => void> = [];
    private readonly streams = new Set<http.ServerResponse>();
    private idleMs: number;
    private readonly drainTimeoutMs: number;
    private readonly now: () => number;
    private readonly log: (line: string) => void;
    private idleTimer: NodeJS.Timeout | null = null;
    private transition: Promise<unknown> = Promise.resolve();
    private consoleVerifier: ConsoleVerifier | null = null;

    constructor(private readonly options: AgentOptions) {
        this.idleMs = options.idleMs ?? 5 * 60_000;
        this.drainTimeoutMs = options.drainTimeoutMs ?? 15_000;
        this.now = options.now ?? Date.now;
        this.log = options.log ?? ((line) => console.log(`[HostedAgent] ${line}`));
        this.lastActivity = this.now();
        this.startedAt = this.now();
    }

    // --- Lifecycle hooks ---------------------------------------------------

    readonly hookHandler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
        void (async () => {
            const url = req.url ?? '';
            if (!url.startsWith(HOOK_PREFIX)) return send(res, 404, { error: 'NOT_FOUND' });
            const hook = url.slice(HOOK_PREFIX.length).split('?')[0];
            const body = await readBody(req).catch(() => Buffer.alloc(0));
            if (hook === 'run') {
                let parsed: any;
                try { parsed = JSON.parse(body.toString('utf8') || '{}'); } catch { parsed = {}; }
                const microvmId = String(parsed.microvmId ?? '');
                try {
                    const raw = parsed.runHookPayload;
                    const payload = parseRunPayload(typeof raw === 'string' ? JSON.parse(raw) : raw);
                    // Answer the hook at once; the front door polls status until ready.
                    send(res, 200, { ok: true });
                    this.boot(payload, microvmId);
                } catch (error: any) {
                    this.fail(`bad run payload: ${error?.message ?? error}`);
                    send(res, 200, { ok: false });
                }
                return;
            }
            if (hook === 'terminate' || hook === 'suspend') {
                // Everything confirmed is already in the bucket; ship any background save too.
                if (this.state === 'serving' && this.runtime) await this.runtime.sync().catch(() => undefined);
            }
            send(res, 200, { ok: true });
        })();
    };

    boot(payload: RunPayload, microvmId: string): void {
        if (this.state !== 'waiting') return;
        this.payload = payload;
        if (payload.idleMinutes) this.idleMs = payload.idleMinutes * 60_000;
        if (payload.operatorRoleArn) {
            this.consoleVerifier = new ConsoleVerifier({
                clinicId: payload.clinicId, region: payload.region, operatorRoleArn: payload.operatorRoleArn,
                fetchImpl: this.options.consoleFetch, now: this.now
            });
        }
        this.runtime = this.options.createRuntime(payload, microvmId);
        this.state = 'booting';
        this.startedAt = this.now();
        this.serialize(async () => {
            try {
                await this.runtime!.restore();
                if (payload.role === 'standby') {
                    this.state = 'standby';
                    this.log('standby: vault restored, waiting for promote.');
                    return;
                }
                await this.runtime!.open();
                this.becomeServing();
            } catch (error: any) {
                this.fail(error?.message ?? String(error));
            }
        });
    }

    // --- Public port -------------------------------------------------------

    readonly ingressHandler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
        const url = req.url ?? '/';
        if (url.split('?')[0] === '/_hosted/console') {
            void this.console(req, res);
            return;
        }
        if (url.startsWith('/_hosted/')) {
            void this.control(req, res, url.slice('/_hosted/'.length).split('?')[0]);
            return;
        }
        if (this.state !== 'serving') return this.unavailable(res);
        const pathname = url.split('?')[0];
        if (pathname.startsWith('/api/') && !PASSIVE_PATHS.includes(pathname)) this.lastActivity = this.now();
        if (STREAM_PATHS.includes(pathname)) return this.proxyStream(req, res);
        void this.proxy(req, res, pathname.startsWith('/api/'));
    };

    private unavailable(res: http.ServerResponse): void {
        const error = this.state === 'asleep' ? 'CLINIC_ASLEEP'
            : this.state === 'draining' || this.state === 'drained' ? 'HANDING_OVER'
                : this.state === 'failed' ? 'CLINIC_FAILED' : 'CLINIC_STARTING';
        res.setHeader('retry-after', '2');
        send(res, 503, { error });
    }

    private async proxy(req: http.IncomingMessage, res: http.ServerResponse, durable: boolean): Promise<void> {
        this.inFlight++;
        try {
            const body = await readBody(req);
            const upstream = await forward(this.options.innerPort, req, body);
            if (durable) {
                try {
                    await this.runtime!.sync();
                } catch (error: any) {
                    this.log(`save not confirmed: ${error?.message ?? error}`);
                    return send(res, 503, { error: 'The clinic server could not back up this change. Check your connection and try again.' });
                }
            }
            res.writeHead(upstream.status, upstream.headers);
            res.end(upstream.body);
        } catch (error: any) {
            if (!res.headersSent) send(res, error?.message === 'BODY_TOO_LARGE' ? 413 : 502, { error: 'UPSTREAM_FAILED' });
            else res.destroy();
        } finally {
            this.inFlight--;
            if (this.inFlight === 0) for (const done of this.idleWaiters.splice(0)) done();
        }
    }

    private proxyStream(req: http.IncomingMessage, res: http.ServerResponse): void {
        const upstream = http.request({
            host: '127.0.0.1', port: this.options.innerPort, method: req.method, path: req.url,
            headers: forwardedHeaders(req)
        }, (inner) => {
            res.writeHead(inner.statusCode ?? 502, inner.headers);
            this.streams.add(res);
            inner.pipe(res);
            inner.on('error', () => res.destroy());
        });
        res.on('close', () => { this.streams.delete(res); upstream.destroy(); });
        upstream.on('error', () => { if (!res.headersSent) send(res, 502, { error: 'UPSTREAM_FAILED' }); else res.destroy(); });
        req.pipe(upstream);
    }

    // --- Control calls from the front door ---------------------------------

    private async control(req: http.IncomingMessage, res: http.ServerResponse, action: string): Promise<void> {
        if (!this.payload || !secretMatches(req.headers[CONTROL_HEADER], this.payload.controlSecret)) {
            return send(res, 403, { error: 'FORBIDDEN' });
        }
        const body = await readBody(req).catch(() => Buffer.alloc(0));
        try {
            switch (action) {
                case 'status':
                    return send(res, 200, this.status());
                case 'drain':
                    return send(res, 200, { position: await this.serialize(() => this.drain('drained')) });
                case 'promote': {
                    const until = parsePosition(JSON.parse(body.toString('utf8') || '{}').until);
                    await this.serialize(() => this.promote(until));
                    return send(res, 200, this.status());
                }
                case 'resume':
                    await this.serialize(() => this.resume());
                    return send(res, 200, this.status());
                default:
                    return send(res, 404, { error: 'NOT_FOUND' });
            }
        } catch (error: any) {
            return send(res, 409, { error: error?.message ?? String(error), ...this.status() });
        }
    }

    // --- Operator console ----------------------------------------------------

    private async console(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (req.method !== 'POST' || !this.consoleVerifier) return send(res, 404, { error: 'NOT_FOUND' });
        let envelope: unknown;
        try {
            envelope = JSON.parse((await readBody(req, 16 * 1024)).toString('utf8'));
        } catch {
            return send(res, 400, { error: 'BAD_CONSOLE_REQUEST' });
        }
        try {
            const { command, operator } = await this.consoleVerifier.verify(envelope);
            if (this.state !== 'serving') return send(res, 409, { error: 'CLINIC_NOT_SERVING', state: this.state });
            this.inFlight++;
            try {
                const result = await this.runtime!.console(command, operator);
                // Confirmed only once the change and its audit entry are in the bucket.
                await this.runtime!.sync();
                this.log(`console ${command.command} by ${operator.session}`);
                return send(res, 200, result);
            } finally {
                this.inFlight--;
                if (this.inFlight === 0) for (const done of this.idleWaiters.splice(0)) done();
            }
        } catch (error: any) {
            if (error instanceof ConsoleError) return send(res, error.status, { error: error.message });
            return send(res, 500, { error: 'CONSOLE_FAILED', message: String(error?.message ?? error).slice(0, 200) });
        }
    }

    status() {
        return {
            state: this.state,
            clinicId: this.payload?.clinicId ?? null,
            role: this.payload?.role ?? null,
            failure: this.failure,
            startedAt: this.startedAt,
            lastActivity: this.lastActivity,
            idleForMs: this.now() - this.lastActivity,
            inFlight: this.inFlight
        };
    }

    /** Stops taking requests, finishes the running ones, stops background work and ships the last save. */
    private async drain(next: 'drained' | 'asleep'): Promise<StreamPosition> {
        if (this.state !== 'serving' && this.state !== 'drained') throw new Error(`CANNOT_DRAIN_${this.state.toUpperCase()}`);
        if (this.state === 'serving') {
            this.state = 'draining';
            this.stopIdleTimer();
            // End live streams cleanly; clients reconnect and reach the next VM.
            for (const stream of this.streams) stream.end();
            await this.waitForIdle();
            await this.runtime!.stop();
        }
        const position = await this.runtime!.sync();
        this.state = next;
        this.log(`${next} at ${position.generation}:${position.offset}.`);
        return position;
    }

    private async promote(until: StreamPosition): Promise<void> {
        // A retried promote (the front door lost the answer) is already done.
        if (this.state === 'serving') return;
        if (this.state !== 'standby') throw new Error(`CANNOT_PROMOTE_${this.state.toUpperCase()}`);
        this.state = 'booting';
        try {
            await this.runtime!.restore(until);
            await this.runtime!.open();
            this.becomeServing();
        } catch (error: any) {
            // A standby that cannot catch up is useless; the front door resumes the old VM.
            this.fail(error?.message ?? String(error));
            throw error;
        }
    }

    private async resume(): Promise<void> {
        if (this.state === 'serving') return;
        if (this.state !== 'drained') throw new Error(`CANNOT_RESUME_${this.state.toUpperCase()}`);
        await this.runtime!.start();
        this.becomeServing();
    }

    private becomeServing(): void {
        this.state = 'serving';
        this.lastActivity = this.now();
        this.log(`serving clinic ${this.payload?.clinicId}.`);
        this.startIdleTimer();
    }

    /** Checks idleness; exposed for tests. */
    async checkIdle(): Promise<void> {
        if (this.state !== 'serving' || this.now() - this.lastActivity < this.idleMs) return;
        this.log('no activity for the idle limit; going to sleep.');
        await this.serialize(() => this.state === 'serving' ? this.drain('asleep') : Promise.resolve(null)).catch((error: any) => {
            this.log(`sleep failed: ${error?.message ?? error}`);
        });
    }

    private startIdleTimer(): void {
        this.stopIdleTimer();
        this.idleTimer = setInterval(() => void this.checkIdle(), Math.min(60_000, Math.max(5_000, this.idleMs / 6)));
        this.idleTimer.unref?.();
    }

    private stopIdleTimer(): void {
        if (this.idleTimer) clearInterval(this.idleTimer);
        this.idleTimer = null;
    }

    private waitForIdle(): Promise<void> {
        if (this.inFlight === 0) return Promise.resolve();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('DRAIN_TIMEOUT')), this.drainTimeoutMs);
            this.idleWaiters.push(() => { clearTimeout(timer); resolve(); });
        });
    }

    private fail(message: string): void {
        this.state = 'failed';
        this.failure = message;
        this.stopIdleTimer();
        this.log(`failed: ${message}`);
    }

    private serialize<T>(work: () => Promise<T>): Promise<T> {
        const run = this.transition.then(work, work);
        this.transition = run.catch(() => undefined);
        return run;
    }

    close(): void {
        this.stopIdleTimer();
        for (const stream of this.streams) stream.destroy();
    }
}

export function parseRunPayload(value: any): RunPayload {
    const text = (name: string, pattern: RegExp) => {
        const v = value?.[name];
        if (typeof v !== 'string' || !pattern.test(v)) throw new Error(`${name} is missing or invalid.`);
        return v;
    };
    const role = value?.role === 'standby' ? 'standby' : 'serve';
    const prefix = value?.prefix === undefined ? '' : text('prefix', /^([A-Za-z0-9._-]+\/)*$/);
    return {
        clinicId: text('clinicId', /^[a-z0-9][a-z0-9-]{1,40}$/),
        region: text('region', /^[a-z]{2}-[a-z]+-\d$/),
        bucket: text('bucket', /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
        prefix,
        keyParameter: text('keyParameter', /^\/[A-Za-z0-9/_.-]{1,500}$/),
        controlSecret: text('controlSecret', /^[A-Za-z0-9_-]{32,128}$/),
        role,
        ...(value?.idleMinutes === undefined ? {} : { idleMinutes: idleMinutes(value.idleMinutes) }),
        ...(value?.provision && role === 'serve' ? { provision: {
            clinicName: provisionText(value.provision.clinicName, 'provision.clinicName', /^[^\x00-\x1f]{1,120}$/),
            handoffParameter: provisionText(value.provision.handoffParameter, 'provision.handoffParameter', /^\/[A-Za-z0-9/_.-]{1,500}$/)
        } } : {}),
        ...(value?.operatorRoleArn === undefined ? {} : {
            operatorRoleArn: isOperatorRoleArn(value.operatorRoleArn) ? value.operatorRoleArn : (() => { throw new Error('operatorRoleArn is invalid.'); })()
        })
    };
}

function provisionText(value: unknown, name: string, pattern: RegExp): string {
    if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`${name} is missing or invalid.`);
    return value;
}

function idleMinutes(value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 240) throw new Error('idleMinutes is invalid.');
    return value;
}

function parsePosition(value: any): StreamPosition {
    if (typeof value?.generation !== 'string' || !Number.isSafeInteger(value?.offset) || value.offset < 0) {
        throw new Error('INVALID_POSITION');
    }
    return { generation: value.generation, offset: value.offset };
}

function secretMatches(given: string | string[] | undefined, expected: string): boolean {
    if (typeof given !== 'string') return false;
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(expected).digest();
    return crypto.timingSafeEqual(a, b);
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return void res.end();
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
    res.end(text);
}

function readBody(req: http.IncomingMessage, max = MAX_BODY): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > max) { req.destroy(); reject(new Error('BODY_TOO_LARGE')); return; }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host']);

function forwardedHeaders(req: http.IncomingMessage): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
        if (!HOP_BY_HOP.has(name) && name !== CONTROL_HEADER && !name.startsWith('x-aws-proxy-')) headers[name] = value;
    }
    return headers;
}

function forward(port: number, req: http.IncomingMessage, body: Buffer): Promise<{ status: number; headers: http.OutgoingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
        const headers = forwardedHeaders(req);
        headers['content-length'] = String(body.length);
        const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers }, (inner) => {
            const chunks: Buffer[] = [];
            inner.on('data', (chunk: Buffer) => chunks.push(chunk));
            inner.on('end', () => {
                const out: http.OutgoingHttpHeaders = {};
                for (const [name, value] of Object.entries(inner.headers)) if (!HOP_BY_HOP.has(name) && value !== undefined) out[name] = value;
                const payload = Buffer.concat(chunks);
                out['content-length'] = String(payload.length);
                resolve({ status: inner.statusCode ?? 502, headers: out, body: payload });
            });
            inner.on('error', reject);
        });
        upstream.on('error', reject);
        upstream.end(body);
    });
}
