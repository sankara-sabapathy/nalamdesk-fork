import * as crypto from 'crypto';
import * as fs from 'fs';
import { encodeS3Segment, signS3Request } from '../headless/offsite';

/**
 * Minimal AWS access for hosted mode (S3, Parameter Store), signed with
 * SigV4. The server image carries no AWS SDK, so this is all it needs.
 */

export interface AwsCredentials {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    /** Epoch ms; absent for long-lived keys. */
    expiresAt?: number;
}

export type CredentialSource = () => Promise<AwsCredentials>;

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: Buffer | string }) =>
    Promise<{ status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer>; headers: { get(name: string): string | null } }>;

const REFRESH_MARGIN_MS = 5 * 60_000;
const IMDS = 'http://169.254.169.254';

/**
 * Environment keys, then a container credentials endpoint, then the instance
 * metadata service. Temporary credentials are refreshed before they expire.
 */
export function defaultCredentials(env: NodeJS.ProcessEnv = process.env, fetchImpl: FetchLike = fetch as unknown as FetchLike,
    now: () => number = Date.now): CredentialSource {
    let cached: AwsCredentials | null = null;
    const load = async (): Promise<AwsCredentials> => {
        if (env['AWS_ACCESS_KEY_ID'] && env['AWS_SECRET_ACCESS_KEY']) {
            return {
                accessKeyId: env['AWS_ACCESS_KEY_ID'],
                secretAccessKey: env['AWS_SECRET_ACCESS_KEY'],
                ...(env['AWS_SESSION_TOKEN'] ? { sessionToken: env['AWS_SESSION_TOKEN'] } : {})
            };
        }
        const full = env['AWS_CONTAINER_CREDENTIALS_FULL_URI']
            || (env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI'] ? `http://169.254.170.2${env['AWS_CONTAINER_CREDENTIALS_RELATIVE_URI']}` : '');
        if (full) {
            const headers: Record<string, string> = {};
            const tokenFile = env['AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'];
            const token = tokenFile ? fs.readFileSync(tokenFile, 'utf8').trim() : env['AWS_CONTAINER_AUTHORIZATION_TOKEN'];
            if (token) headers['authorization'] = token;
            const res = await fetchImpl(full, { method: 'GET', headers });
            if (res.status !== 200) throw new Error(`AWS_CREDENTIALS_UNAVAILABLE: the credentials endpoint answered ${res.status}.`);
            return parseCredentials(JSON.parse(await res.text()));
        }
        const tokenRes = await fetchImpl(`${IMDS}/latest/api/token`, { method: 'PUT', headers: { 'x-aws-ec2-metadata-token-ttl-seconds': '21600' } });
        if (tokenRes.status !== 200) throw new Error('AWS_CREDENTIALS_UNAVAILABLE: no environment keys, container endpoint or instance metadata.');
        const imdsToken = await tokenRes.text();
        const auth = { 'x-aws-ec2-metadata-token': imdsToken };
        const roleRes = await fetchImpl(`${IMDS}/latest/meta-data/iam/security-credentials/`, { method: 'GET', headers: auth });
        const role = (await roleRes.text()).split('\n')[0]?.trim();
        if (roleRes.status !== 200 || !role) throw new Error('AWS_CREDENTIALS_UNAVAILABLE: instance metadata has no role.');
        const credRes = await fetchImpl(`${IMDS}/latest/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, { method: 'GET', headers: auth });
        if (credRes.status !== 200) throw new Error(`AWS_CREDENTIALS_UNAVAILABLE: instance metadata answered ${credRes.status}.`);
        return parseCredentials(JSON.parse(await credRes.text()));
    };
    return async () => {
        if (cached && (cached.expiresAt === undefined || cached.expiresAt - REFRESH_MARGIN_MS > now())) return cached;
        cached = await load();
        return cached;
    };
}

function parseCredentials(body: any): AwsCredentials {
    const accessKeyId = body?.AccessKeyId, secretAccessKey = body?.SecretAccessKey;
    if (typeof accessKeyId !== 'string' || typeof secretAccessKey !== 'string') throw new Error('AWS_CREDENTIALS_UNAVAILABLE: malformed credentials.');
    const token = body.Token ?? body.SessionToken;
    const expiresAt = body.Expiration ? Date.parse(body.Expiration) : undefined;
    return { accessKeyId, secretAccessKey, ...(token ? { sessionToken: token } : {}), ...(expiresAt ? { expiresAt } : {}) };
}

export interface AwsRequest {
    method: 'GET' | 'PUT' | 'POST' | 'DELETE' | 'HEAD';
    service: string;
    region: string;
    host: string;
    /** Already-encoded path, e.g. `/gen/1/snapshot.db`. */
    path: string;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    body?: Buffer;
}

export interface AwsResponse { status: number; body: Buffer; headers: { get(name: string): string | null } }

export async function awsRequest(request: AwsRequest, credentials: CredentialSource, fetchImpl: FetchLike = fetch as unknown as FetchLike,
    now: () => Date = () => new Date()): Promise<AwsResponse> {
    const creds = await credentials();
    const body = request.body ?? Buffer.alloc(0);
    const payloadHash = crypto.createHash('sha256').update(body).digest('hex');
    const query = Object.entries(request.query ?? {})
        .map(([k, v]) => [encodeS3Segment(k), encodeS3Segment(v)])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
    const headers: Record<string, string> = { ...(request.headers ?? {}), host: request.host, 'x-amz-content-sha256': payloadHash };
    if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
    const signed = signS3Request({
        method: request.method, canonicalUri: request.path, canonicalQuery: query, headers, payloadHash,
        region: request.region, accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey,
        now: now(), service: request.service
    });
    // fetch sets Host itself, to the same value that was signed.
    delete signed['host'];
    const url = `https://${request.host}${request.path}${query ? `?${query}` : ''}`;
    const res = await fetchImpl(url, {
        method: request.method, headers: signed,
        ...(request.body && request.method !== 'GET' && request.method !== 'HEAD' ? { body: request.body } : {})
    });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

/** Reads a SecureString from Parameter Store. */
export async function getParameter(name: string, region: string, credentials: CredentialSource, fetchImpl?: FetchLike): Promise<string> {
    const res = await awsRequest({
        method: 'POST', service: 'ssm', region, host: `ssm.${region}.amazonaws.com`, path: '/',
        headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AmazonSSM.GetParameter' },
        body: Buffer.from(JSON.stringify({ Name: name, WithDecryption: true }))
    }, credentials, fetchImpl);
    if (res.status !== 200) throw new Error(`Parameter Store refused ${name} (HTTP ${res.status}).`);
    const value = JSON.parse(res.body.toString('utf8'))?.Parameter?.Value;
    if (typeof value !== 'string') throw new Error(`Parameter ${name} has no value.`);
    return value;
}

/**
 * Creates a SecureString under the account's default SSM key. Returns false,
 * changing nothing, when the parameter already exists and `overwrite` is off.
 */
export async function putSecureParameter(name: string, value: string, region: string, credentials: CredentialSource,
    options: { overwrite?: boolean; description?: string } = {}, fetchImpl?: FetchLike): Promise<boolean> {
    const res = await awsRequest({
        method: 'POST', service: 'ssm', region, host: `ssm.${region}.amazonaws.com`, path: '/',
        headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AmazonSSM.PutParameter' },
        body: Buffer.from(JSON.stringify({
            Name: name, Value: value, Type: 'SecureString', Tier: 'Standard', Overwrite: !!options.overwrite,
            ...(options.description ? { Description: options.description } : {})
        }))
    }, credentials, fetchImpl);
    if (res.status === 200) return true;
    if (res.status === 400 && /ParameterAlreadyExists/.test(res.body.toString('utf8'))) return false;
    throw new Error(`Parameter Store refused to write ${name} (HTTP ${res.status}).`);
}
