import * as fs from 'fs';
import * as path from 'path';
import { encodeS3Segment } from '../headless/offsite';
import { awsRequest, type CredentialSource, type FetchLike } from './aws';

/** Where a hosted clinic's vault lives: one S3 bucket (or prefix) per clinic. */
export interface ObjectStore {
    readonly description: string;
    /** Null when the key does not exist. */
    get(key: string): Promise<Buffer | null>;
    put(key: string, body: Buffer): Promise<void>;
    /** Every key under the prefix, in byte order. */
    list(prefix: string): Promise<string[]>;
    delete(keys: string[]): Promise<void>;
}

export interface S3StoreOptions {
    bucket: string;
    region: string;
    /** Key prefix inside the bucket, '' or ending in '/'. */
    prefix?: string;
    credentials: CredentialSource;
    fetch?: FetchLike;
}

export class S3ObjectStore implements ObjectStore {
    readonly description: string;
    private readonly host: string;
    private readonly prefix: string;

    constructor(private readonly options: S3StoreOptions) {
        if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(options.bucket)) throw new Error(`${options.bucket} is not a bucket name hosted mode supports.`);
        this.host = `${options.bucket}.s3.${options.region}.amazonaws.com`;
        this.prefix = options.prefix ?? '';
        this.description = `s3://${options.bucket}/${this.prefix}`;
    }

    private path(key: string): string {
        return `/${`${this.prefix}${key}`.split('/').map(encodeS3Segment).join('/')}`;
    }

    private send(method: 'GET' | 'PUT' | 'DELETE', key: string | null, extra: { query?: Record<string, string>; body?: Buffer } = {}) {
        return awsRequest({
            method, service: 's3', region: this.options.region, host: this.host,
            path: key === null ? '/' : this.path(key), ...extra,
            ...(extra.body ? { headers: { 'content-type': 'application/octet-stream' } } : {})
        }, this.options.credentials, this.options.fetch);
    }

    async get(key: string): Promise<Buffer | null> {
        const res = await this.send('GET', key);
        if (res.status === 404) return null;
        if (res.status !== 200) throw new Error(`S3 GET ${key} failed (HTTP ${res.status}${s3Code(res.body)}).`);
        return res.body;
    }

    async put(key: string, body: Buffer): Promise<void> {
        const res = await this.send('PUT', key, { body });
        if (res.status < 200 || res.status >= 300) throw new Error(`S3 PUT ${key} failed (HTTP ${res.status}${s3Code(res.body)}).`);
    }

    async list(prefix: string): Promise<string[]> {
        const keys: string[] = [];
        let token: string | undefined;
        do {
            const query: Record<string, string> = { 'list-type': '2', prefix: `${this.prefix}${prefix}` };
            if (token) query['continuation-token'] = token;
            const res = await this.send('GET', null, { query });
            if (res.status !== 200) throw new Error(`S3 list ${prefix} failed (HTTP ${res.status}${s3Code(res.body)}).`);
            const xml = res.body.toString('utf8');
            for (const match of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) keys.push(decodeXml(match[1]).slice(this.prefix.length));
            token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
                ? decodeXml(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '') || undefined
                : undefined;
        } while (token);
        return keys.sort(compareBytes);
    }

    async delete(keys: string[]): Promise<void> {
        for (const key of keys) {
            const res = await this.send('DELETE', key);
            if (res.status !== 204 && res.status !== 200 && res.status !== 404) {
                throw new Error(`S3 DELETE ${key} failed (HTTP ${res.status}${s3Code(res.body)}).`);
            }
        }
    }
}

/** A folder standing in for a bucket: local runs, tests and a self-hosted share. */
export class FolderObjectStore implements ObjectStore {
    readonly description: string;

    constructor(private readonly root: string) {
        this.description = `folder ${root}`;
    }

    private file(key: string): string {
        const target = path.resolve(this.root, key);
        if (!target.startsWith(path.resolve(this.root) + path.sep)) throw new Error(`Key ${key} leaves the store.`);
        return target;
    }

    async get(key: string): Promise<Buffer | null> {
        try {
            return fs.readFileSync(this.file(key));
        } catch (error: any) {
            if (error?.code === 'ENOENT') return null;
            throw error;
        }
    }

    async put(key: string, body: Buffer): Promise<void> {
        const target = this.file(key);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        const partial = `${target}.partial-${process.pid}`;
        fs.writeFileSync(partial, body);
        fs.renameSync(partial, target);
    }

    async list(prefix: string): Promise<string[]> {
        const out: string[] = [];
        const walk = (dir: string) => {
            let entries: fs.Dirent[];
            try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
            for (const entry of entries) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full);
                else if (!entry.name.includes('.partial-')) {
                    const key = path.relative(this.root, full).split(path.sep).join('/');
                    if (key.startsWith(prefix)) out.push(key);
                }
            }
        };
        walk(this.root);
        return out.sort(compareBytes);
    }

    async delete(keys: string[]): Promise<void> {
        for (const key of keys) fs.rmSync(this.file(key), { force: true });
    }
}

function compareBytes(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

function decodeXml(text: string): string {
    return text.replace(/&(lt|gt|amp|quot|apos);/g, (_, name) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" } as Record<string, string>)[name]);
}

function s3Code(body: Buffer): string {
    const code = /<Code>([^<]{1,100})<\/Code>/.exec(body.toString('utf8'))?.[1];
    return code ? `, ${code}` : '';
}
