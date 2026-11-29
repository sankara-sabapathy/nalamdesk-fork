import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { ObjectStore } from './object-store';

/**
 * Streams a hosted clinic's vault to its bucket, one save at a time.
 *
 * The vault runs in WAL mode with automatic checkpoints off, so a save only
 * ever appends frames to `<db>-wal`. After each save the new bytes are put
 * as the next segment of the current generation; the app confirms the save
 * only once that put succeeds. A generation starts from a snapshot taken
 * right after a TRUNCATE checkpoint, so restore = snapshot + the segments
 * concatenated as the -wal file. SQLite replays frames up to the last
 * commit, so a trailing partial transaction is ignored, never corrupting.
 *
 * Layout under the store:
 *   manifest.json                 { format, generation } (written after the snapshot)
 *   gen/<generation>/snapshot.db  SQLCipher file, encrypted as on disk
 *   gen/<generation>/wal/<offset as 16 hex digits>.seg
 *   files/<name>                  key slots (security.json) and other sidecars
 *
 * Everything uploaded is already encrypted by SQLCipher or wrapped by the key
 * slots; the key file itself never goes to the bucket.
 */

export const MANIFEST_KEY = 'manifest.json';
export const STREAM_FORMAT = 1;
const WAL_HEADER_BYTES = 32;
const WAL_MAGIC = [0x377f0682, 0x377f0683];

export interface StreamPosition { generation: string; offset: number }

export interface Manifest { format: number; generation: string; createdAt: string }

export const snapshotKey = (generation: string) => `gen/${generation}/snapshot.db`;
export const segmentKey = (generation: string, offset: number) => `gen/${generation}/wal/${offset.toString(16).padStart(16, '0')}.seg`;
const fileKey = (name: string) => `files/${name}`;

export interface VaultStreamerOptions {
    store: ObjectStore;
    dbPath: string;
    dataDir: string;
    /** The open vault connection (better-sqlite3). */
    getDb: () => any;
    /** Files in dataDir that travel with the vault. */
    sidecars?: string[];
    /** A new generation starts once the WAL passes this size. */
    maxWalBytes?: number;
    attempts?: number;
    retryDelayMs?: number;
    now?: () => number;
    log?: (line: string) => void;
}

export class VaultStreamer {
    private chain: Promise<unknown> = Promise.resolve();
    private generation: string | null = null;
    private offset = 0;
    private salt: Buffer | null = null;
    private readonly sidecarHashes = new Map<string, string>();
    private readonly maxWalBytes: number;
    private readonly attempts: number;
    private readonly retryDelayMs: number;
    private readonly now: () => number;
    private readonly log: (line: string) => void;
    private readonly walPath: string;

    constructor(private readonly options: VaultStreamerOptions) {
        this.maxWalBytes = options.maxWalBytes ?? 32 * 1024 * 1024;
        this.attempts = options.attempts ?? 4;
        this.retryDelayMs = options.retryDelayMs ?? 250;
        this.now = options.now ?? Date.now;
        this.log = options.log ?? ((line) => console.log(`[VaultStream] ${line}`));
        this.walPath = `${options.dbPath}-wal`;
    }

    /** Puts the vault in WAL mode with automatic checkpoints off. Call once after unlock. */
    static prepare(db: any): void {
        const mode = String(db.pragma('journal_mode = WAL', { simple: true })).toLowerCase();
        if (mode !== 'wal') throw new Error(`VAULT_STREAM_UNAVAILABLE: the vault would not switch to WAL mode (${mode}).`);
        db.pragma('wal_autocheckpoint = 0');
        db.pragma('synchronous = FULL');
    }

    position(): StreamPosition | null {
        return this.generation ? { generation: this.generation, offset: this.offset } : null;
    }

    /** Starts a fresh generation from a snapshot. */
    begin(): Promise<StreamPosition> {
        return this.enqueue(() => this.newGeneration());
    }

    /** Uploads every save made since the last sync. Resolves once they are in the store. */
    sync(): Promise<StreamPosition> {
        return this.enqueue(() => this.syncOnce());
    }

    private enqueue<T>(work: () => Promise<T>): Promise<T> {
        const run = this.chain.then(work, work);
        this.chain = run.catch(() => undefined);
        return run;
    }

    private async syncOnce(): Promise<StreamPosition> {
        await this.syncSidecars();
        if (!this.generation) return this.newGeneration();
        const { size, salt } = this.readWalState();
        if (size < this.offset || (this.salt && salt && !salt.equals(this.salt))) {
            // Something else checkpointed and reset the WAL: start over from a snapshot.
            this.log('WAL was reset outside the streamer; starting a new generation.');
            return this.newGeneration();
        }
        if (size > this.offset) {
            const bytes = readRange(this.walPath, this.offset, size);
            await this.retry(`segment ${this.offset}`, () => this.options.store.put(segmentKey(this.generation!, this.offset), bytes));
            if (!this.salt && salt) this.salt = salt;
            this.offset = size;
        }
        if (this.offset >= this.maxWalBytes) return this.newGeneration();
        return { generation: this.generation, offset: this.offset };
    }

    private readWalState(): { size: number; salt: Buffer | null } {
        let size = 0;
        try { size = fs.statSync(this.walPath).size; } catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
        if (size < WAL_HEADER_BYTES) return { size, salt: null };
        const header = readRange(this.walPath, 0, WAL_HEADER_BYTES);
        if (!WAL_MAGIC.includes(header.readUInt32BE(0))) throw new Error('VAULT_STREAM_CORRUPT: the WAL header is not a SQLite WAL.');
        return { size, salt: header.subarray(16, 24) };
    }

    private async newGeneration(): Promise<StreamPosition> {
        const db = this.options.getDb();
        const result = db.pragma('wal_checkpoint(TRUNCATE)')?.[0];
        if (result && Number(result.busy) !== 0) throw new Error('VAULT_STREAM_BUSY: the checkpoint could not finish.');
        // Synchronous, so no save lands between the checkpoint and the copy.
        const snapshot = fs.readFileSync(this.options.dbPath);
        const generation = `${String(this.now()).padStart(15, '0')}-${crypto.randomBytes(4).toString('hex')}`;
        this.generation = generation;
        this.offset = 0;
        this.salt = null;
        try {
            await this.retry('snapshot', () => this.options.store.put(snapshotKey(generation), snapshot));
            const manifest: Manifest = { format: STREAM_FORMAT, generation, createdAt: new Date(this.now()).toISOString() };
            await this.retry('manifest', () => this.options.store.put(MANIFEST_KEY, Buffer.from(JSON.stringify(manifest))));
        } catch (error) {
            // Without its snapshot the generation is unusable; the next sync starts another.
            this.generation = null;
            throw error;
        }
        this.log(`generation ${generation} started (${snapshot.length} bytes).`);
        void this.pruneBefore(generation);
        return { generation, offset: 0 };
    }

    /** Removes generations older than the newest two. Best effort. */
    private async pruneBefore(current: string): Promise<void> {
        try {
            const keys = await this.options.store.list('gen/');
            const generations = [...new Set(keys.map((key) => key.split('/')[1]))].sort();
            const keep = new Set(generations.filter((g) => g <= current).slice(-2));
            const stale = keys.filter((key) => {
                const g = key.split('/')[1];
                return g < current && !keep.has(g);
            });
            if (stale.length) await this.options.store.delete(stale);
        } catch (error: any) {
            this.log(`pruning old generations failed: ${error?.message ?? error}`);
        }
    }

    private async syncSidecars(): Promise<void> {
        for (const name of this.options.sidecars ?? []) {
            let content: Buffer;
            try { content = fs.readFileSync(path.join(this.options.dataDir, name)); } catch { continue; }
            const hash = crypto.createHash('sha256').update(content).digest('hex');
            if (this.sidecarHashes.get(name) === hash) continue;
            await this.retry(name, () => this.options.store.put(fileKey(name), content));
            this.sidecarHashes.set(name, hash);
        }
    }

    private async retry(what: string, work: () => Promise<void>): Promise<void> {
        let lastError: unknown;
        for (let attempt = 0; attempt < this.attempts; attempt++) {
            try {
                return await work();
            } catch (error) {
                lastError = error;
                if (attempt + 1 < this.attempts) await sleep(this.retryDelayMs * 2 ** attempt);
            }
        }
        this.log(`upload of ${what} failed: ${(lastError as any)?.message ?? lastError}`);
        throw new Error(`VAULT_STREAM_FAILED: ${(lastError as any)?.message ?? lastError}`);
    }
}

export interface RestoreOptions {
    store: ObjectStore;
    dbPath: string;
    dataDir: string;
    sidecars?: string[];
    /** Restore exactly to this point (a handover); refuses if the store has less. */
    until?: StreamPosition;
}

/**
 * Writes the newest generation (snapshot + every segment) into place.
 * Returns null when the store holds no vault yet.
 */
export async function restoreVault(options: RestoreOptions): Promise<StreamPosition | null> {
    const manifestBytes = await options.store.get(MANIFEST_KEY);
    if (!manifestBytes) return null;
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as Manifest;
    if (manifest.format !== STREAM_FORMAT || typeof manifest.generation !== 'string') {
        throw new Error('VAULT_STREAM_CORRUPT: unknown manifest format.');
    }
    const generation = options.until?.generation ?? manifest.generation;
    if (options.until && options.until.generation < manifest.generation) {
        throw new Error('VAULT_STREAM_CONFLICT: the store moved past the handover point.');
    }
    const snapshot = await options.store.get(snapshotKey(generation));
    if (!snapshot) throw new Error(`VAULT_STREAM_CORRUPT: generation ${generation} has no snapshot.`);

    const prefix = `gen/${generation}/wal/`;
    const offsets = (await options.store.list(prefix))
        .map((key) => /^([0-9a-f]{16})\.seg$/.exec(key.slice(prefix.length))?.[1])
        .filter((hex): hex is string => !!hex)
        .map((hex) => parseInt(hex, 16))
        .sort((a, b) => a - b);
    const parts: Buffer[] = [];
    let end = 0;
    for (const offset of offsets) {
        if (options.until && offset >= options.until.offset) break;
        if (offset !== end) throw new Error(`VAULT_STREAM_GAP: generation ${generation} is missing bytes ${end} to ${offset}.`);
        const segment = await options.store.get(segmentKey(generation, offset));
        if (!segment) throw new Error(`VAULT_STREAM_GAP: segment ${offset} vanished.`);
        parts.push(segment);
        end = offset + segment.length;
    }
    if (options.until && end !== options.until.offset) {
        throw new Error(`VAULT_STREAM_GAP: the store holds ${end} bytes of generation ${generation}, the handover needs ${options.until.offset}.`);
    }

    fs.mkdirSync(path.dirname(options.dbPath), { recursive: true, mode: 0o700 });
    for (const suffix of ['-wal', '-shm', '-journal']) fs.rmSync(`${options.dbPath}${suffix}`, { force: true });
    writeFileDurable(options.dbPath, snapshot);
    if (parts.length) writeFileDurable(`${options.dbPath}-wal`, Buffer.concat(parts));
    for (const name of options.sidecars ?? []) {
        const content = await options.store.get(fileKey(name));
        if (content) writeFileDurable(path.join(options.dataDir, name), content);
    }
    return { generation, offset: end };
}

function writeFileDurable(target: string, content: Buffer): void {
    const partial = `${target}.restore`;
    const fd = fs.openSync(partial, 'w', 0o600);
    try {
        fs.writeFileSync(fd, content);
        fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(partial, target);
}

function readRange(file: string, start: number, end: number): Buffer {
    const out = Buffer.alloc(end - start);
    const fd = fs.openSync(file, 'r');
    try {
        let read = 0;
        while (read < out.length) {
            const n = fs.readSync(fd, out, read, out.length - read, start + read);
            if (n === 0) throw new Error('VAULT_STREAM_CORRUPT: the WAL shrank while it was read.');
            read += n;
        }
    } finally { fs.closeSync(fd); }
    return out;
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
