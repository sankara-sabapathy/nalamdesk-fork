import * as http from 'node:http';
import * as path from 'node:path';
import { DynamoDirectory } from './directory.js';
import { FrontDoor } from './frontdoor.js';
import { createHandler } from './http.js';
import { DynamoSignupStore } from './signups.js';
import { MicrovmControl } from './vms.js';

/** Front door entry: a Lambda Web Function listening on AWS_LAMBDA_HTTP_ENDPOINT. */

const env = process.env;
const region = env['AWS_REGION'] ?? 'ap-south-1';
const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is not set.`);
    return value;
};

// The stack deploys a new front-door revision whenever the clinic image changes.
const image = { arn: required('HOSTED_IMAGE_ARN'), version: required('HOSTED_IMAGE_VERSION') };
const currentImage = async () => image;

const frontDoor = new FrontDoor({
    directory: new DynamoDirectory(required('HOSTED_DIRECTORY_TABLE')),
    vms: new MicrovmControl({
        region,
        imageArn: currentImage,
        idleMinutes: Number(env['HOSTED_IDLE_MINUTES'] ?? 5),
        suspendedSeconds: Number(env['HOSTED_VM_SUSPENDED_SECONDS'] ?? 60),
        maxDurationSeconds: 8 * 60 * 60,
        logs: env['HOSTED_LOGS'] === 'on',
        ...(env['HOSTED_OPERATOR_ROLE_ARN'] ? { operatorRoleArn: env['HOSTED_OPERATOR_ROLE_ARN'] } : {})
    }),
    handoverAfterMs: Number(env['HOSTED_HANDOVER_AFTER_MINUTES'] ?? 300) * 60_000,
    forceHandoverAfterMs: Number(env['HOSTED_FORCE_HANDOVER_AFTER_MINUTES'] ?? 360) * 60_000,
    log: env['HOSTED_LOGS'] === 'on' ? (line) => console.log(`[FrontDoor] ${line}`) : () => undefined
});

const handler = createHandler({
    frontDoor,
    webDir: env['HOSTED_WEB_DIR'] ?? path.join(__dirname, 'web'),
    ...(env['HOSTED_SIGNUP_TABLE'] ? { signups: new DynamoSignupStore(env['HOSTED_SIGNUP_TABLE']) } : {}),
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
