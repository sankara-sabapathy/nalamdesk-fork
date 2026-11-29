import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = join(root, '..', '..', 'desktop');
export const HOOK_PORT = 9001;

const DOCKERFILE = `# Hosted NalamDesk clinic VM (cloud/hosted/infra/image.ts).
FROM node:22-bookworm
WORKDIR /opt/nalamdesk/app
COPY app/package.json app/package-lock.json ./
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund --package-lock \\
    && npm rebuild better-sqlite3-multiple-ciphers argon2 \\
    && rm -f package-lock.json && npm cache clean --force
COPY app/ ./
RUN mkdir -p /opt/nalamdesk/web /var/lib/nalamdesk && chmod 700 /var/lib/nalamdesk
ENV NODE_ENV=production NALAMDESK_NO_DOTENV=1 NALAMDESK_DATA_DIR=/var/lib/nalamdesk \\
    NALAMDESK_STATIC_PATH=/opt/nalamdesk/web HOSTED_HOOK_PORT=${HOOK_PORT} HOSTED_INGRESS_PORT=8080
EXPOSE 8080
CMD ["node", "dist/server/server/hosted/main.js", "launcher"]
`;

/** The packages the compiled server loads, as desktop/scripts/package-server.js lists them. */
function serverDependencies(): Record<string, string> {
    const script = readFileSync(join(desktop, 'scripts', 'package-server.js'), 'utf8');
    const list = /const SERVER_DEPENDENCIES = \[([\s\S]*?)\];/.exec(script)?.[1];
    if (!list) throw new Error('Could not read SERVER_DEPENDENCIES from desktop/scripts/package-server.js.');
    const names = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
    const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
    return Object.fromEntries(names.map((name) => {
        if (!pkg.dependencies[name]) throw new Error(`${name} is not a desktop dependency.`);
        return [name, pkg.dependencies[name]];
    }));
}

/**
 * Stages the clinic MicroVM image's build context in build/image: a
 * Dockerfile and the compiled server (run `npm run build:server` in desktop/
 * first). The MicroVM service builds it on arm64 with the server's production
 * dependencies.
 */
export function stageImage(): string {
    const server = join(desktop, 'dist', 'server', 'server', 'hosted', 'main.js');
    if (!existsSync(server)) throw new Error(`${server} is missing. Run \`npm run build:server\` in desktop/ first.`);
    const out = join(root, 'build', 'image');
    rmSync(out, { recursive: true, force: true });
    const app = join(out, 'app');
    mkdirSync(app, { recursive: true });
    cpSync(join(desktop, 'dist', 'server'), join(app, 'dist', 'server'), { recursive: true, filter: (s) => !s.endsWith('.map') });
    const pkg = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
    writeFileSync(join(app, 'package.json'), `${JSON.stringify({
        name: 'nalamdesk-hosted-vm', version: pkg.version, private: true, license: pkg.license,
        engines: pkg.engines, dependencies: serverDependencies(), ...(pkg.overrides ? { overrides: pkg.overrides } : {})
    }, null, 2)}\n`);
    cpSync(join(desktop, 'package-lock.json'), join(app, 'package-lock.json'));
    if (existsSync(join(desktop, 'build-identity.json'))) cpSync(join(desktop, 'build-identity.json'), join(app, 'build-identity.json'));
    writeFileSync(join(out, 'Dockerfile'), DOCKERFILE);
    return out;
}
