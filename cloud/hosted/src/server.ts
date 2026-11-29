import * as http from 'node:http';
import * as path from 'node:path';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDirectory } from './directory.js';
import { FrontDoor } from './frontdoor.js';
import { createHandler } from './http.js';
import { MicrovmControl } from './vms.js';

/** Front door entry: a Lambda Web Function listening on AWS_LAMBDA_HTTP_ENDPOINT. */

const env = process.env;
const region = env['AWS_REGION'] ?? 'ap-south-1';
const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set.`);
    return value;
};

const ssm = new SSMClient({ region });
let image: { value: { arn: string; version: string }; at: number } | null = null;
/** The current MicroVM image, published by scripts/build-image.ts; re-read every minute. */
async function currentImage(): Promise<{ arn: string; version: string }> {
    if (image && Date.now() - image.at < 60_000) return image.value;
    const res = await ssm.send(new GetParameterCommand({ Name: required('HOSTED_IMAGE_PARAM') }));
    const value = JSON.parse(res.Parameter?.Value ?? '{}');
    if (!value.arn || !value.version) throw new Error('The hosted image parameter has no arn and version.');
    image = { value, at: Date.now() };
    return value;
}

const frontDoor = new FrontDoor({
    directory: new DynamoDirectory(required('HOSTED_DIRECTORY_TABLE')),
    vms: new MicrovmControl({
        region,
        imageArn: currentImage,
        idleSeconds: Number(env['HOSTED_VM_IDLE_SECONDS'] ?? 1800),
        suspendedSeconds: Number(env['HOSTED_VM_SUSPENDED_SECONDS'] ?? 60),
        maxDurationSeconds: 8 * 60 * 60,
        logs: env['HOSTED_LOGS'] === 'on'
    }),
    handoverAfterMs: Number(env['HOSTED_HANDOVER_AFTER_MINUTES'] ?? 300) * 60_000,
    forceHandoverAfterMs: Number(env['HOSTED_FORCE_HANDOVER_AFTER_MINUTES'] ?? 360) * 60_000,
    log: env['HOSTED_LOGS'] === 'on' ? (line) => console.log(`[FrontDoor] ${line}`) : () => undefined
});

const handler = createHandler({
    frontDoor,
    webDir: env['HOSTED_WEB_DIR'] ?? path.join(__dirname, 'web'),
    ...(env['HOSTED_DOMAIN'] ? { domain: env['HOSTED_DOMAIN'] } : {})
});

const [host, port] = (() => {
    const endpoint = env['AWS_LAMBDA_HTTP_ENDPOINT'] ?? '0.0.0.0:3000';
    const at = endpoint.lastIndexOf(':');
    return [endpoint.slice(0, at) || '0.0.0.0', Number(endpoint.slice(at + 1)) || 3000] as const;
})();
const server = http.createServer(handler);
// Live streams stay open far longer than Node's default request timeout.
server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.listen(port, host, () => console.log(`[FrontDoor] listening on ${host}:${port}`));
