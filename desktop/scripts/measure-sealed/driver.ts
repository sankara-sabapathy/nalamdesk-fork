/**
 * Throwaway: save delay and server loss against real S3, with made-up records.
 * From desktop/:
 *   npx esbuild scripts/measure-sealed/driver.ts --bundle --platform=node --target=node22 --external:@sqlite.org/sqlite-wasm --outfile=OUT/driver.js
 *   npx esbuild src/server/sealed-journal/main.ts --bundle --platform=node --target=node22 --outfile=OUT/journal.js
 * and copy node_modules/@sqlite.org/sqlite-wasm into OUT/node_modules/@sqlite.org/.
 */
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import { execFileSync, spawn, ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { credentialsFrom, S3Offsite } from '../../src/server/sealed-journal/offsite';
import { JournalStore } from '../../src/server/sealed-journal/store';
import { loadSqlite, Sqlite3 } from '../../src/sealed/engine/load-sqlite';
import { addDevice, madeUpClinic, MadeUpClinic } from '../../src/sealed/testing/made-up-clinic';
import { MemoryStore } from '../../src/sealed/device/local-store';

const BUCKET = process.env.BUCKET!, REGION = process.env.REGION!;
const SERVER = process.env.SERVER!;               // host:port of the server that will be destroyed
const JOURNAL = process.env.JOURNAL!;             // path of journal.js
const VIA = process.env.VIA || undefined;          // only for a stand-in S3
const WORK = process.env.WORK ?? '/var/tmp/measure';
const out = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);
const s3 = (prefix: string) => new S3Offsite({ bucket: BUCKET, region: REGION, prefix, via: VIA, credentials: credentialsFrom(process.env) });
const desk = { userId: 1, facilityId: 1 };
let sqlite3: Sqlite3;
let mobiles = 0;

const stats = (ms: number[]) => {
    const s = [...ms].sort((a, b) => a - b);
    const at = (q: number) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))] * 10) / 10;
    return { n: s.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) };
};
const timed = async (work: () => Promise<unknown>) => { const t = performance.now(); await work(); return performance.now() - t; };

const DEVICES = ['desk', 'doctor', 'lab', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9', 'd10', 'audit'];
const make = (store: JournalStore) => madeUpClinic(sqlite3, store, { devices: DEVICES, patients: 300, visits: 300 });
const b64 = (m: Record<string, Uint8Array>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Buffer.from(v).toString('base64')]));
const un64 = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [k, new Uint8Array(Buffer.from(v, 'base64'))]));

async function open(clinic: MadeUpClinic, id: string, origin: string) {
    const d = await addDevice(sqlite3, clinic, id, { origin, store: new MemoryStore(), seen: clinic.seen });
    await d.open();
    return d;
}
type Device = Awaited<ReturnType<typeof open>>;
const register = (on: Device, name: string) =>
    on.call('savePatient', [{ name, age: 30, gender: 'Female', mobile: `91${String(++mobiles).padStart(8, '0')}` }], desk);

const children: ChildProcess[] = [];
async function startJournal(data: string, port: number, offsite: boolean) {
    const env: NodeJS.ProcessEnv = {
        ...process.env, NALAMDESK_SEALED_RECORDS: '1', NALAMDESK_SEALED_DATA: data, NALAMDESK_SEALED_PORT: String(port),
        NALAMDESK_SEALED_CLINIC_REQUESTS: '1000000',
        ...(offsite ? { NALAMDESK_SEALED_BUCKET: BUCKET, NALAMDESK_SEALED_REGION: REGION, ...(VIA ? { NALAMDESK_SEALED_S3_VIA: VIA } : {}) } : {})
    };
    const child = spawn(process.execPath, [JOURNAL], { env, stdio: ['ignore', 'inherit', 'inherit'] });
    children.push(child);
    for (let i = 0; i < 100; i++) {
        if (await reachable('127.0.0.1', port)) return;
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('journal did not start');
}
const reachable = (host: string, port: number, ms = 1500) => new Promise<boolean>((done) => {
    const socket = net.connect({ host, port, timeout: ms });
    const end = (ok: boolean) => { socket.destroy(); done(ok); };
    socket.on('connect', () => end(true)).on('timeout', () => end(false)).on('error', () => end(false));
});

/** Devices keep one address, as they do with a real service; this decides who answers it. */
async function frontDoor(port: number, first: string) {
    let target = first;
    const open = new Set<net.Socket>();
    const server = net.createServer((from) => {
        const [host, p] = target.split(':');
        const to = net.connect({ host, port: Number(p) });
        for (const s of [from, to]) { open.add(s); s.on('close', () => open.delete(s)); s.on('error', () => { from.destroy(); to.destroy(); }); }
        from.pipe(to); to.pipe(from);
    });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${port}`, drop: () => open.forEach((s) => s.destroy()), point: (to: string) => { target = to; open.forEach((s) => s.destroy()); } };
}

/** Creates the clinic whose server will be destroyed; everything it holds goes to S3. */
async function setup() {
    await fs.rm(`${WORK}/seed`, { recursive: true, force: true });
    const c = await make(new JournalStore(`${WORK}/seed`, s3('sealed/')));
    await fs.writeFile(`${WORK}/clinic.json`, JSON.stringify({ ...c, key: Buffer.from(c.key).toString('base64'), devices: b64(c.devices), signingKeys: b64(c.signingKeys), boxKeys: b64(c.boxKeys) }));
    out('SETUP DONE', c.id, JSON.stringify(c.counts));
}
async function loadClinic(): Promise<MadeUpClinic> {
    const j = JSON.parse(await fs.readFile(`${WORK}/clinic.json`, 'utf8'));
    return { ...j, key: new Uint8Array(Buffer.from(j.key, 'base64')), devices: un64(j.devices), signingKeys: un64(j.signingKeys), boxKeys: un64(j.boxKeys) };
}

async function rawS3() {
    const store = s3(`raw-${Date.now()}/`);
    for (const [label, size, count] of [['PUT 1.6 KB', 1600, 300], ['PUT 1 MB', 1 << 20, 30]] as const) {
        const ms: number[] = [];
        for (let i = 0; i < count; i++) ms.push(await timed(() => store.create(`${size}-${i}`, Buffer.alloc(size, i % 251))));
        out('RESULT S3', label, JSON.stringify(stats(ms)));
    }
}

async function series(label: string, device: Device, count: number) {
    const ms: number[] = [];
    for (let i = 0; i < count; i++) ms.push(await timed(() => register(device, `Series ${i} Testcase`)));
    out('RESULT', label, JSON.stringify(stats(ms)));
}

async function clashes(clinic: MadeUpClinic, url: string) {
    for (const n of [1, 2, 5, 10]) {
        const devices: Device[] = [];
        for (const id of DEVICES.slice(0, n)) devices.push(await open(clinic, id, url));
        const ms: number[] = []; let failed = 0; const each = Math.ceil(100 / n);
        const took = await timed(() => Promise.all(devices.map(async (d) => {
            for (let i = 0; i < each; i++) await timed(() => register(d, `Clash ${n}-${i} Testcase`)).then((t) => ms.push(t), (e) => { failed++; out('save failed', e.message); });
        })));
        out('RESULT clash', n, 'devices', JSON.stringify({ ...stats(ms), savesPerSecond: Math.round(ms.length / took * 10000) / 10, failed }));
        devices.forEach((d) => d.close());
    }
}

async function destroy(clinic: MadeUpClinic, door: Awaited<ReturnType<typeof frontDoor>>) {
    const device = await open(clinic, 'desk', door.url);
    const confirmed: string[] = [], unconfirmed: string[] = [];
    let lost = 0, restored = 0, back = 0, after = 0, n = 0;
    const [host, port] = SERVER.split(':');
    let restoring: Promise<void> | null = null;
    const restore = async () => {
        const t = performance.now();
        await fs.rm(`${WORK}/restored`, { recursive: true, force: true });
        await fs.mkdir(`${WORK}/restored`, { recursive: true });
        if (process.env.SYNC) execFileSync('sh', ['-c', process.env.SYNC.replace('%', `${WORK}/restored`)], { stdio: 'inherit' });
        else execFileSync('aws', ['s3', 'sync', '--only-show-errors', `s3://${BUCKET}/sealed/`, `${WORK}/restored/`, '--region', REGION], { stdio: 'inherit' });
        const synced = performance.now() - t;
        await startJournal(`${WORK}/restored`, 3902, true);
        door.point('127.0.0.1:3902');
        restored = performance.now();
        const files = (await fs.readdir(`${WORK}/restored`, { recursive: true })).length;
        out('RESULT restore', JSON.stringify({ syncMs: Math.round(synced), filesAndFolders: files, readyMs: Math.round(restored - t) }));
    };
    const watch = setInterval(async () => {
        if (!lost && !(await reachable(host, Number(port))) && !lost) {
            lost = performance.now(); out('SERVER GONE after', confirmed.length, 'confirmed saves');
            door.drop(); restoring = restore();
        }
    }, 1000);
    const started = performance.now();
    while (after < 20 && performance.now() - started < 15 * 60_000) {
        const name = `Loss ${String(++n).padStart(5, '0')} Testcase`;
        const wasRestored = !!restored;
        try {
            await register(device, name);
            confirmed.push(name);
            if (lost && !back) { back = performance.now(); out('RESULT first save after loss confirmed', JSON.stringify({ outageMs: Math.round(back - lost) })); }
            if (wasRestored) after++;
        } catch (e) {
            unconfirmed.push(name);
            if (unconfirmed.length < 4) out('save not confirmed:', (e as Error).message);
            await new Promise((r) => setTimeout(r, 500));
        }
        if (confirmed.length === 100 && !lost) out('KILL NOW');
    }
    clearInterval(watch);
    await restoring;
    // A device that was never there reads everything back from the new server.
    const audit = await open(clinic, 'audit', door.url);
    const held = ((await audit.call('getPatients', ['Testcase'], desk)) as { name: string }[]).map((p) => p.name).filter((x) => x.startsWith('Loss '));
    const there = new Set(held);
    out('RESULT loss', JSON.stringify({
        confirmed: confirmed.length, confirmedMissing: confirmed.filter((x) => !there.has(x)).length,
        unconfirmed: unconfirmed.length, unconfirmedPresent: unconfirmed.filter((x) => there.has(x)).length,
        twice: held.length - there.size, serverWasLost: !!lost
    }));
}

async function main() {
    await fs.mkdir(WORK, { recursive: true });
    sqlite3 = await loadSqlite();
    if (process.argv[2] === 'setup') return setup();
    await rawS3();

    // The same program without S3, on this machine: the program's own share of a save.
    await fs.rm(`${WORK}/plain`, { recursive: true, force: true });
    const plain = await make(new JournalStore(`${WORK}/plain`));
    await startJournal(`${WORK}/plain`, 3901, false);
    await series('save without S3 (own work)', await open(plain, 'desk', 'http://127.0.0.1:3901'), 200);

    const clinic = await loadClinic();
    const door = await frontDoor(3900, SERVER);
    await series('save with S3 (server on another machine)', await open(clinic, 'desk', door.url), 200);
    await clashes(clinic, door.url);
    await destroy(clinic, door);
}

main().then(() => { out('DONE'); children.forEach((c) => c.kill()); process.exit(0); },
    (e) => { out('FAILED', e.stack); children.forEach((c) => c.kill()); process.exit(1); });
