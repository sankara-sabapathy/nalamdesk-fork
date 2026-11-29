import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { HostedAgent, type HostedRuntime, type RunPayload } from './agent';
import { defaultCredentials, getParameter, type CredentialSource } from './aws';
import { FolderObjectStore, S3ObjectStore, type ObjectStore } from './object-store';
import { MANIFEST_KEY, VaultStreamer, restoreVault, type StreamPosition } from './vault-stream';
import { unlock, type CliIO, type RunningServer } from '../headless/cli';
import { loadServerConfig, type ServerConfig } from '../headless/config';
import { deps } from '../headless/server-deps';
import { servingStateFrom, writeServingState } from '../headless/serving-state';

/**
 * Hosted mode entry (docs/architecture/hosted.md). Only the hosted MicroVM
 * image runs this file; the desktop app and `nalamdesk-server` never load it.
 *
 *   node dist/server/server/hosted/main.js agent   run inside a clinic MicroVM
 *   node dist/server/server/hosted/main.js seed    upload a vault made with `nalamdesk-server init`
 */

if (process.platform !== 'win32') process.umask(0o077);

export const SIDECARS = ['security.json'];

const io: CliIO = {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    interactive: false,
    prompt: async () => { throw new Error('Hosted mode never prompts.'); },
    env: process.env
};

/** The server always sits behind the agent on loopback, as plain HTTP. */
function hostedConfig(env: NodeJS.ProcessEnv, innerPort: number, keyPath: string): ServerConfig {
    // startServer reads TLS settings from the process environment.
    process.env['NALAMDESK_TLS'] = 'proxy';
    process.env['NALAMDESK_NO_DOTENV'] = '1';
    return loadServerConfig({
        env: {
            ...env,
            NALAMDESK_HOST: '127.0.0.1',
            NALAMDESK_PORT: String(innerPort),
            NALAMDESK_KEY_PROVIDER: 'key-file',
            NALAMDESK_KEY_FILE: keyPath,
            NALAMDESK_OFFSITE_TARGET: 'none'
        }
    });
}

export interface RuntimeDeps {
    env: NodeJS.ProcessEnv;
    innerPort: number;
    credentials?: CredentialSource;
    /** Tests use a folder; the VM uses the clinic's bucket. */
    createStore?: (payload: RunPayload, credentials: CredentialSource) => ObjectStore;
    fetchKey?: (payload: RunPayload, credentials: CredentialSource) => Promise<Buffer>;
    syncIntervalMs?: number;
}

export function createRuntime(payload: RunPayload, runtimeDeps: RuntimeDeps): HostedRuntime {
    const env = runtimeDeps.env;
    const dataDir = env['NALAMDESK_DATA_DIR'] || '/var/lib/nalamdesk';
    const keyPath = env['NALAMDESK_HOSTED_KEY_FILE'] || path.join(path.dirname(dataDir), 'nalamdesk-key', 'vault.key');
    const config = hostedConfig({ ...env, NALAMDESK_DATA_DIR: dataDir }, runtimeDeps.innerPort, keyPath);
    const credentials = runtimeDeps.credentials ?? defaultCredentials(env);
    const store = runtimeDeps.createStore?.(payload, credentials)
        ?? (env['HOSTED_STORE_DIR'] ? new FolderObjectStore(env['HOSTED_STORE_DIR']) : null)
        ?? new S3ObjectStore({ bucket: payload.bucket, region: payload.region, prefix: payload.prefix, credentials });
    const fetchKey = runtimeDeps.fetchKey ?? (env['HOSTED_KEY_BASE64'] ? async () => Buffer.from(env['HOSTED_KEY_BASE64']!, 'base64') : null) ?? (async (p: RunPayload, c: CredentialSource) =>
        Buffer.from((await getParameter(p.keyParameter, p.region, c)).trim(), 'base64'));

    let opened: Awaited<ReturnType<typeof unlock>> | null = null;
    let streamer: VaultStreamer | null = null;
    let running: RunningServer | null = null;
    let syncTimer: NodeJS.Timeout | null = null;

    const startServer = async () => {
        running = await deps.startServer(opened!.vault, opened!.database, opened!.store, config, io);
    };

    return {
        async restore(until?: StreamPosition) {
            if (!fs.existsSync(keyPath)) {
                const key = await fetchKey(payload, credentials);
                if (key.length !== 32) throw new Error('The clinic key in Parameter Store is not a NalamDesk key.');
                fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
                fs.writeFileSync(keyPath, key, { mode: 0o600 });
            }
            fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
            const position = await restoreVault({ store, dbPath: config.dbPath, dataDir, sidecars: SIDECARS, until });
            if (!position) throw new Error(`CLINIC_NOT_PROVISIONED: ${store.description} holds no vault.`);
            return position;
        },
        async open() {
            opened = await unlock(config, io, deps);
            VaultStreamer.prepare(opened.vault.getDb());
            streamer = new VaultStreamer({
                store, dbPath: config.dbPath, dataDir, sidecars: SIDECARS, getDb: () => opened!.vault.getDb()
            });
            // A fresh generation: migrations and the restore's replay are folded into its snapshot.
            await streamer.begin();
            await startServer();
            // Saves made by background work (mailbox, booking sync) are shipped on a timer.
            syncTimer = setInterval(() => void streamer!.sync().catch(() => undefined), runtimeDeps.syncIntervalMs ?? 5_000);
            syncTimer.unref?.();
        },
        sync() {
            if (!streamer) return Promise.reject(new Error('VAULT_NOT_OPEN'));
            return streamer.sync();
        },
        async stop() {
            const server = running;
            running = null;
            if (server) await server.close();
        },
        async start() {
            if (!running) await startServer();
        }
    };
}

/** Uploads a vault made with `nalamdesk-server init` as a clinic's first generation. */
async function seed(env: NodeJS.ProcessEnv): Promise<number> {
    const required = (name: string) => {
        const value = env[name];
        if (!value) throw new Error(`Set ${name}.`);
        return value;
    };
    const keyPath = required('NALAMDESK_KEY_FILE');
    const config = hostedConfig(env, 3000, keyPath);
    const store: ObjectStore = env['HOSTED_STORE_DIR']
        ? new FolderObjectStore(env['HOSTED_STORE_DIR'])
        : new S3ObjectStore({
            bucket: required('HOSTED_BUCKET'), region: required('AWS_REGION'),
            prefix: env['HOSTED_PREFIX'] ?? '', credentials: defaultCredentials(env)
        });
    if (await store.get(MANIFEST_KEY) && env['HOSTED_SEED_FORCE'] !== '1') {
        throw new Error(`${store.description} already holds a vault. Nothing was uploaded.`);
    }
    const { vault, database } = await unlock(config, io, deps);
    try {
        VaultStreamer.prepare(vault.getDb());
        let joinCode: string | null = null;
        if (env['HOSTED_SEED_JOIN_CODE'] !== '0') {
            // The clinic's first browser joins with this code; admins issue the rest in the app.
            writeServingState(config.dataDir, servingStateFrom({ behindProxy: true }));
            const issued = deps.createDeviceAdmin(database, config, env).issueJoinCode({ deviceName: null, ttlMs: 24 * 60 * 60_000 });
            database.logAudit('JOIN_CODE_ISSUE', 'join_codes', null, null, 'Issued the first join code while seeding the hosted vault');
            joinCode = issued.code;
        }
        const streamer = new VaultStreamer({ store, dbPath: config.dbPath, dataDir: config.dataDir, sidecars: SIDECARS, getDb: () => vault.getDb() });
        const position = await streamer.begin();
        await streamer.sync();
        io.out(`Uploaded the vault to ${store.description} (generation ${position.generation}).`);
        if (joinCode) io.out(`First join code (valid 24 hours): ${joinCode}`);
        return 0;
    } finally {
        vault.closeDb();
    }
}

function runAgent(env: NodeJS.ProcessEnv): void {
    const ingressPort = Number(env['HOSTED_INGRESS_PORT'] || 8080);
    const hookPort = Number(env['HOSTED_HOOK_PORT'] || 9001);
    const innerPort = Number(env['HOSTED_INNER_PORT'] || 3000);
    // The run payload's idleMinutes wins; this is the fallback for local runs.
    const idleMinutes = Number(env['HOSTED_IDLE_MINUTES'] || 5);
    const agent = new HostedAgent({
        innerPort,
        idleMs: idleMinutes * 60_000,
        createRuntime: (payload) => createRuntime(payload, { env, innerPort })
    });
    http.createServer(agent.ingressHandler).listen(ingressPort, '0.0.0.0');
    if (hookPort) http.createServer(agent.hookHandler).listen(hookPort, '0.0.0.0');
    io.out(`Hosted agent listening (ingress ${ingressPort}${hookPort ? `, hooks ${hookPort}` : ''}).`);
    // Local runs (no MicroVM) can boot straight from the environment.
    if (env['HOSTED_RUN_PAYLOAD']) {
        const { parseRunPayload } = require('./agent') as typeof import('./agent');
        agent.boot(parseRunPayload(JSON.parse(env['HOSTED_RUN_PAYLOAD'])), env['HOSTED_MICROVM_ID'] || 'local');
    }
}

/**
 * What the MicroVM image starts. The image is a memory snapshot taken at
 * build time, so every VM resumes with the same process state, including the
 * random number generator. This process only waits for the run hook; it then
 * mixes the front door's entropy into the kernel pool and starts the agent as
 * a fresh child process, which seeds its own generator from the kernel.
 */
function runLauncher(env: NodeJS.ProcessEnv): void {
    const hookPort = Number(env['HOSTED_HOOK_PORT'] || 9001);
    let child: import('child_process').ChildProcess | null = null;
    http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            const hook = (req.url ?? '').split('?')[0];
            if (hook === '/aws/lambda-microvms/runtime/v1/run' && !child) {
                try {
                    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
                    const raw = typeof body.runHookPayload === 'string' ? body.runHookPayload : JSON.stringify(body.runHookPayload ?? {});
                    const entropy = JSON.parse(raw)?.entropy;
                    if (typeof entropy === 'string' && entropy.length >= 32) {
                        try { fs.writeFileSync('/dev/urandom', Buffer.from(entropy, 'base64')); } catch { /* not Linux */ }
                    }
                    child = require('child_process').spawn(process.execPath, [__filename, 'agent'], {
                        env: { ...env, HOSTED_HOOK_PORT: '0', HOSTED_RUN_PAYLOAD: raw, HOSTED_MICROVM_ID: String(body.microvmId ?? '') },
                        stdio: 'inherit'
                    });
                    child!.on('exit', (code) => { io.err(`Hosted agent exited (${code}).`); });
                } catch (error: any) {
                    io.err(`Run hook failed: ${error?.message ?? error}`);
                }
            } else if (hook === '/aws/lambda-microvms/runtime/v1/terminate' && child) {
                child.kill('SIGTERM');
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('{}');
        });
    }).listen(hookPort, '0.0.0.0');
    io.out(`Hosted launcher waiting for the run hook on ${hookPort}.`);
}

if (require.main === module) {
    const command = process.argv[2] ?? 'agent';
    if (command === 'launcher') {
        runLauncher(process.env);
    } else if (command === 'agent') {
        runAgent(process.env);
    } else if (command === 'seed') {
        seed(process.env).then((code) => process.exit(code), (error) => {
            io.err(`Error: ${error?.message ?? error}`);
            process.exit(1);
        });
    } else {
        io.err(`Unknown command ${command}. Use launcher, agent or seed.`);
        process.exit(2);
    }
}
