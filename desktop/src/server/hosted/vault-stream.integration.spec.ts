import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FolderObjectStore, type ObjectStore } from './object-store';
import { VaultStreamer, restoreVault, segmentKey } from './vault-stream';

// CI builds the cipher for Electron's ABI, so under plain Node it may not load;
// scripts/run-security-integration.js runs this file under Electron.
const Database = (() => {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const module = require('better-sqlite3-multiple-ciphers');
        new module(':memory:').close();
        return module;
    } catch {
        return null;
    }
})();
const KEY = `x'${'ab'.repeat(32)}'`;

function open(file: string) {
    const db = new Database(file);
    db.pragma(`key = "${KEY}"`);
    return db;
}

describe.skipIf(!Database)('VaultStreamer', () => {
    let dir: string;
    let store: FolderObjectStore;
    let dbPath: string;
    let db: any;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-stream-'));
        store = new FolderObjectStore(path.join(dir, 'store'));
        fs.mkdirSync(path.join(dir, 'live'));
        dbPath = path.join(dir, 'live', 'nalamdesk.db');
        db = open(dbPath);
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
        fs.writeFileSync(path.join(dir, 'live', 'security.json'), '{"version":3}');
        VaultStreamer.prepare(db);
    });

    afterEach(() => {
        try { db.close(); } catch { /* already closed */ }
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const streamer = (overrides: Partial<ConstructorParameters<typeof VaultStreamer>[0]> = {}) => new VaultStreamer({
        store, dbPath, dataDir: path.join(dir, 'live'), getDb: () => db, sidecars: ['security.json'],
        retryDelayMs: 1, log: () => undefined, ...overrides
    });

    const restoreInto = async (name: string, until?: { generation: string; offset: number }) => {
        const target = path.join(dir, name);
        const position = await restoreVault({ store, dbPath: path.join(target, 'nalamdesk.db'), dataDir: target, sidecars: ['security.json'], until });
        return { target, position };
    };

    const rows = (file: string) => {
        const copy = open(file);
        try { return copy.prepare('SELECT v FROM t ORDER BY id').all().map((r: any) => r.v); } finally { copy.close(); }
    };

    it('restores every synced save into a fresh directory', async () => {
        const s = streamer();
        await s.begin();
        for (const v of ['a', 'b', 'c']) {
            db.prepare('INSERT INTO t (v) VALUES (?)').run(v);
            await s.sync();
        }
        const { target, position } = await restoreInto('restored');
        expect(position).toEqual(s.position());
        expect(rows(path.join(target, 'nalamdesk.db'))).toEqual(['a', 'b', 'c']);
        expect(fs.readFileSync(path.join(target, 'security.json'), 'utf8')).toBe('{"version":3}');
    });

    it('uploads nothing when nothing changed', async () => {
        const s = streamer();
        await s.begin();
        db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
        const first = await s.sync();
        const before = await store.list('gen/');
        expect(await s.sync()).toEqual(first);
        expect(await store.list('gen/')).toEqual(before);
    });

    it('never uploads the plaintext of a save', async () => {
        const s = streamer();
        await s.begin();
        db.prepare('INSERT INTO t (v) VALUES (?)').run('PATIENT-NAME-SECRET');
        await s.sync();
        for (const key of await store.list('')) {
            expect((await store.get(key))!.includes(Buffer.from('PATIENT-NAME-SECRET'))).toBe(false);
        }
    });

    it('starts a new generation when something else resets the WAL', async () => {
        const s = streamer();
        const first = await s.begin();
        db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
        await s.sync();
        db.pragma('wal_checkpoint(TRUNCATE)');
        db.prepare('INSERT INTO t (v) VALUES (?)').run('b');
        const after = await s.sync();
        expect(after.generation).not.toBe(first.generation);
        db.prepare('INSERT INTO t (v) VALUES (?)').run('c');
        await s.sync();
        const { target } = await restoreInto('restored');
        expect(rows(path.join(target, 'nalamdesk.db'))).toEqual(['a', 'b', 'c']);
    });

    it('rolls over to a new generation past the WAL limit and keeps the newest two', async () => {
        const s = streamer({ maxWalBytes: 20_000 });
        await s.begin();
        const generations = new Set<string>();
        for (let i = 0; i < 30; i++) {
            db.prepare('INSERT INTO t (v) VALUES (?)').run(`row-${i}-${'x'.repeat(2000)}`);
            generations.add((await s.sync()).generation);
        }
        expect(generations.size).toBeGreaterThan(2);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const kept = new Set((await store.list('gen/')).map((key) => key.split('/')[1]));
        expect(kept.size).toBeLessThanOrEqual(2);
        const { target } = await restoreInto('restored');
        expect(rows(path.join(target, 'nalamdesk.db'))).toHaveLength(30);
    });

    it('keeps a failed save pending and ships it on the next sync', async () => {
        let failing = true;
        const flaky: ObjectStore = {
            description: 'flaky',
            get: (key) => store.get(key),
            list: (prefix) => store.list(prefix),
            delete: (keys) => store.delete(keys),
            put: async (key, body) => {
                if (failing && key.includes('/wal/')) throw new Error('network down');
                return store.put(key, body);
            }
        };
        const s = streamer({ store: flaky, attempts: 2 });
        await s.begin();
        db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
        await expect(s.sync()).rejects.toThrow(/VAULT_STREAM_FAILED/);
        expect(s.position()!.offset).toBe(0);
        failing = false;
        db.prepare('INSERT INTO t (v) VALUES (?)').run('b');
        await s.sync();
        const { target } = await restoreInto('restored');
        expect(rows(path.join(target, 'nalamdesk.db'))).toEqual(['a', 'b']);
    });

    it('restores exactly to a handover position and refuses one the store has not reached', async () => {
        const s = streamer();
        await s.begin();
        db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
        const handover = await s.sync();
        db.prepare('INSERT INTO t (v) VALUES (?)').run('b');
        await s.sync();
        const { target, position } = await restoreInto('at-handover', handover);
        expect(position).toEqual(handover);
        expect(rows(path.join(target, 'nalamdesk.db'))).toEqual(['a']);
        await expect(restoreInto('too-far', { ...handover, offset: handover.offset + 4096 })).rejects.toThrow(/VAULT_STREAM_GAP/);
    });

    it('refuses to restore across a missing segment', async () => {
        const s = streamer();
        const { generation } = await s.begin();
        db.prepare('INSERT INTO t (v) VALUES (?)').run('a');
        await s.sync();
        db.prepare('INSERT INTO t (v) VALUES (?)').run('b');
        await s.sync();
        await store.delete([segmentKey(generation, 0)]);
        await expect(restoreInto('restored')).rejects.toThrow(/VAULT_STREAM_GAP/);
    });

    it('returns null for an empty store', async () => {
        expect((await restoreInto('restored')).position).toBeNull();
    });
});
