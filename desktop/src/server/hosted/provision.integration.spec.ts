import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunPayload } from './agent';
import { createRuntime } from './main';
import { FolderObjectStore } from './object-store';
import { MANIFEST_KEY } from './vault-stream';
import { runCli } from '../headless/cli';
import { deps } from '../headless/server-deps';

// Needs the real cipher; CI builds it for Electron (scripts/run-security-integration.js runs this file there).
const native = (() => {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        new (require('better-sqlite3-multiple-ciphers'))(':memory:').close();
        return true;
    } catch {
        return false;
    }
})();

const PAYLOAD: RunPayload = {
    clinicId: 'demo-clinic', region: 'ap-south-1', bucket: 'nd-test', prefix: '', role: 'serve',
    keyParameter: '/nd/clinics/demo-clinic/key', controlSecret: 'x'.repeat(43),
    provision: { clinicName: 'Demo Clinic', handoffParameter: '/nd/clinics/demo-clinic/handoff' }
};

describe.skipIf(!native)('first boot of a new hosted clinic', () => {
    let dir: string;
    let secrets: Map<string, string>;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-provision-'));
        secrets = new Map();
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const runtime = (vm: string, payload: RunPayload = PAYLOAD) => createRuntime(payload, {
        env: { NALAMDESK_DATA_DIR: path.join(dir, vm, 'data'), NALAMDESK_HOSTED_KEY_FILE: path.join(dir, vm, 'key', 'vault.key'), NALAMDESK_STATIC_PATH: dir },
        innerPort: 13999,
        credentials: async () => ({ accessKeyId: 'x', secretAccessKey: 'x' }),
        createStore: () => new FolderObjectStore(path.join(dir, 'bucket')),
        fetchKey: async (p) => {
            const value = secrets.get(p.keyParameter);
            if (!value) throw new Error(`Parameter Store refused ${p.keyParameter} (HTTP 400).`);
            return Buffer.from(value, 'base64');
        },
        putSecret: async (name, value, overwrite) => {
            if (secrets.has(name) && !overwrite) return false;
            secrets.set(name, value);
            return true;
        },
        initVault: async (env, clinicName) => {
            const out: string[] = [];
            const code = await runCli(['init', '--clinic-name', clinicName], {
                out: (l) => out.push(l), err: (l) => out.push(l), interactive: false, env,
                prompt: async () => { throw new Error('no prompts'); }
            }, deps);
            if (code !== 0) throw new Error(out.join('\n'));
            return out.join('\n');
        }
    });

    it('makes the key, vault and sign-in details once, and later boots only restore', async () => {
        await runtime('vm1').restore();
        const key = secrets.get(PAYLOAD.keyParameter)!;
        expect(Buffer.from(key, 'base64')).toHaveLength(32);
        const handoff = JSON.parse(secrets.get(PAYLOAD.provision!.handoffParameter)!);
        expect(handoff).toMatchObject({ clinicId: 'demo-clinic', clinicName: 'Demo Clinic', adminUser: 'admin' });
        expect(handoff.adminPassword).toMatch(/^[A-Za-z0-9_-]{16}$/);
        expect(handoff.recoveryCode).toBeTruthy();
        expect(handoff.firstJoinCode).toBeTruthy();
        expect(fs.existsSync(path.join(dir, 'bucket', MANIFEST_KEY))).toBe(true);
        // Nothing secret is written to the bucket.
        for (const file of fs.readdirSync(path.join(dir, 'bucket'), { recursive: true }) as string[]) {
            const full = path.join(dir, 'bucket', file);
            if (fs.statSync(full).isFile()) expect(fs.readFileSync(full).includes(Buffer.from(handoff.adminPassword))).toBe(false);
        }

        const manifest = fs.readFileSync(path.join(dir, 'bucket', MANIFEST_KEY), 'utf8');
        await runtime('vm2').restore();
        expect(secrets.get(PAYLOAD.keyParameter)).toBe(key);
        expect(fs.readFileSync(path.join(dir, 'bucket', MANIFEST_KEY), 'utf8')).toBe(manifest);
        expect(fs.existsSync(path.join(dir, 'vm2', 'data', 'nalamdesk.db'))).toBe(true);
    }, 60_000);

    it('never makes a vault without the provision request', async () => {
        const { provision: _ignored, ...plain } = PAYLOAD;
        await expect(runtime('vm1', plain).restore()).rejects.toThrow(/refused/);
        expect(secrets.size).toBe(0);
    });
});
