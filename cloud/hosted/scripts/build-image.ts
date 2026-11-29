import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    CreateMicrovmImageCommand, GetMicrovmImageCommand, LambdaMicrovmsClient, ListMicrovmImageVersionsCommand, UpdateMicrovmImageCommand
} from '@aws-sdk/client-lambda-microvms';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { arg, hasFlag, imageName, region, sleep, stackOutputs } from './common.js';

/**
 * Builds the clinic MicroVM image from this checkout's server and publishes
 * it for the front door:
 *
 *   npm run build-image -- --stage sandbox [--logs]
 *
 * The image runs `hosted/main.js launcher` on Node 22, with the server's
 * production dependencies installed on the arm64 builder.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const desktop = join(root, '..', '..', 'desktop');
const HOOK_PORT = 9001;

const DOCKERFILE = `# Hosted NalamDesk clinic VM (cloud/hosted/scripts/build-image.ts).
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

/** The packages the compiled server loads, as scripts/package-server.js lists them. */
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

function stage(): string {
    if (!hasFlag('skip-build')) execFileSync('npm', ['run', 'build:server'], { cwd: desktop, stdio: 'inherit' });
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
    const zip = join(root, 'build', 'image.zip');
    rmSync(zip, { force: true });
    execFileSync('zip', ['-q', '-r', zip, 'Dockerfile', 'app'], { cwd: out });
    return zip;
}

async function main(): Promise<void> {
    const stageName = arg('stage', 'sandbox');
    const logs = hasFlag('logs');
    const outputs = await stackOutputs(stageName);
    const zip = stage();
    const body = readFileSync(zip);
    const key = `images/${createHash('sha256').update(body).digest('hex').slice(0, 16)}.zip`;
    await new S3Client({ region }).send(new PutObjectCommand({ Bucket: outputs.CodeBucketName, Key: key, Body: body }));
    console.log(`Uploaded ${key} (${(body.length / 1024 / 1024).toFixed(1)} MB).`);

    const client = new LambdaMicrovmsClient({ region });
    const name = imageName(stageName);
    const settings = {
        baseImageArn: `arn:aws:lambda:${region}:aws:microvm-image:al2023-1`,
        baseImageVersion: '4',
        buildRoleArn: outputs.ImageBuildRoleArn,
        codeArtifact: { uri: `s3://${outputs.CodeBucketName}/${key}` },
        cpuConfigurations: [{ architecture: 'ARM_64' as const }],
        resources: [{ minimumMemoryInMiB: 1024 }],
        hooks: {
            port: HOOK_PORT,
            microvmHooks: { run: 'ENABLED' as const, runTimeoutInSeconds: 30, terminate: 'ENABLED' as const, terminateTimeoutInSeconds: 30 },
            microvmImageHooks: { ready: 'ENABLED' as const, readyTimeoutInSeconds: 300 }
        },
        logging: logs ? { cloudWatch: { logGroup: `/nalamdesk/hosted/${stageName}/image` } } : { disabled: {} }
    };
    const arn = `arn:aws:lambda:${region}:${outputs.ImageBuildRoleArn.split(':')[4]}:microvm-image:${name}`;
    let exists = true;
    try { await client.send(new GetMicrovmImageCommand({ imageIdentifier: arn })); } catch { exists = false; }
    if (exists) await client.send(new UpdateMicrovmImageCommand({ imageIdentifier: arn, ...settings } as any));
    else await client.send(new CreateMicrovmImageCommand({ name, ...settings, tags: { project: 'nalamdesk', component: 'hosted', stage: stageName } } as any));
    console.log(`${exists ? 'Updating' : 'Creating'} image ${name}; the arm64 build takes a few minutes...`);

    for (let i = 0; i < 120; i++) {
        await sleep(10_000);
        const image = await client.send(new GetMicrovmImageCommand({ imageIdentifier: arn }));
        if (image.state === 'CREATED' || image.state === 'UPDATED') break;
        if (image.state === 'CREATE_FAILED' || image.state === 'UPDATE_FAILED') {
            throw new Error(`The image build failed: ${(image as any).stateReason ?? image.state}. Run with --logs to keep the build log.`);
        }
    }
    const versions = await client.send(new ListMicrovmImageVersionsCommand({ imageIdentifier: arn }));
    const ok = (versions.items ?? []).filter((v: any) => v.state === 'SUCCESSFUL')
        .map((v: any) => String(v.imageVersion))
        .sort((a, b) => Number(b) - Number(a));
    if (!ok[0]) throw new Error('No successful image version.');
    await new SSMClient({ region }).send(new PutParameterCommand({
        Name: outputs.ImageParameterName, Type: 'String', Overwrite: true, Value: JSON.stringify({ arn, version: ok[0] })
    }));
    console.log(`Published ${name} version ${ok[0]}; new clinic VMs use it from the next boot.`);
}

main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
});
