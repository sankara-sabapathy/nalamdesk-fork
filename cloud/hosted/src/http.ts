import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import type { FrontDoor } from './frontdoor.js';

/**
 * The front door's HTTP surface:
 *   /c/<clinic>   remembers the clinic in a cookie and opens the app
 *   /api/*        the clinic's server, through FrontDoor.route
 *   anything else the NalamDesk browser UI, served from the bundle
 * A clinic is named by its subdomain when HOSTED_DOMAIN is set, else by the cookie.
 */

export interface HttpOptions {
    frontDoor: FrontDoor;
    webDir: string;
    /** e.g. clinics.nalamdesk.app: <clinic>.clinics.nalamdesk.app names a clinic. */
    domain?: string;
}

export const CLINIC_COOKIE = 'nd_clinic';
export const WAKE_HEADER = 'x-nalamdesk-wake';
const CLINIC_ID = /^[a-z0-9][a-z0-9-]{1,40}$/;
// Background calls from an open tab: they never wake a clinic unless the app asks (WAKE_HEADER).
const PASSIVE = new Set(['/api/server/hello', '/api/events', '/api/auth/refresh']);
const MAX_BODY = 32 * 1024 * 1024;
const TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon',
    '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json'
};
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host', 'content-length']);

export function clinicFor(req: http.IncomingMessage, domain?: string): string | null {
    const host = String(req.headers.host ?? '').split(':')[0]!.toLowerCase();
    if (domain && host.endsWith(`.${domain}`)) {
        const sub = host.slice(0, -domain.length - 1);
        return CLINIC_ID.test(sub) ? sub : null;
    }
    const cookie = String(req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${CLINIC_COOKIE}=`));
    const value = cookie?.slice(CLINIC_COOKIE.length + 1) ?? '';
    return CLINIC_ID.test(value) ? value : null;
}

export function createHandler(options: HttpOptions): http.RequestListener {
    const webRoot = path.resolve(options.webDir);
    return (req, res) => {
        void handle(req, res).catch((error) => {
            console.error('[FrontDoor] request failed', error);
            if (!res.headersSent) sendJson(res, 500, { error: 'FRONT_DOOR_ERROR' });
            else res.destroy();
        });
    };

    async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url ?? '/', 'http://front.door');
        const pick = /^\/c\/([a-z0-9-]+)\/?$/.exec(url.pathname);
        if (pick && req.method === 'GET') {
            if (!CLINIC_ID.test(pick[1]!)) return sendJson(res, 404, { error: 'UNKNOWN_CLINIC' });
            res.writeHead(303, {
                location: '/',
                'set-cookie': `${CLINIC_COOKIE}=${pick[1]}; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`,
                'cache-control': 'no-store'
            });
            return void res.end();
        }
        if (url.pathname.startsWith('/_hosted/')) return sendJson(res, 404, { error: 'NOT_FOUND' });
        if (url.pathname.startsWith('/api/')) return api(req, res, url);
        return serveStatic(res, url.pathname);
    }

    async function api(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
        const clinicId = clinicFor(req, options.domain);
        if (!clinicId) return sendJson(res, 404, { error: 'UNKNOWN_CLINIC' });
        const body = await readBody(req);
        const headers: Record<string, string> = {};
        for (const [name, value] of Object.entries(req.headers)) {
            if (value === undefined || HOP_BY_HOP.has(name) || name === 'cookie' || name.startsWith('x-aws-proxy-') || name === 'x-nalamdesk-control') continue;
            headers[name] = Array.isArray(value) ? value.join(', ') : value;
        }
        // Keep only the address the edge saw, so clients cannot pick their own for rate limits.
        const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
        const client = forwarded.at(-1) ?? req.socket.remoteAddress ?? '';
        if (client) headers['x-forwarded-for'] = client;
        const wake = !PASSIVE.has(url.pathname) || req.headers[WAKE_HEADER] === '1';
        const abort = new AbortController();
        res.on('close', () => abort.abort());
        const outcome = await options.frontDoor.route(clinicId, {
            method: req.method ?? 'GET', path: `${url.pathname}${url.search}`, headers,
            ...(body.length ? { body } : {})
        }, wake);
        if (outcome.kind === 'error') {
            if (outcome.status === 503) res.setHeader('retry-after', '2');
            return sendJson(res, outcome.status, { error: outcome.error });
        }
        const out: http.OutgoingHttpHeaders = {};
        outcome.response.headers.forEach((value, name) => { if (!HOP_BY_HOP.has(name)) out[name] = value; });
        res.writeHead(outcome.response.status, out);
        if (!outcome.response.body) return void res.end();
        const stream = Readable.fromWeb(outcome.response.body as any);
        stream.on('error', () => res.destroy());
        stream.pipe(res);
    }

    function serveStatic(res: http.ServerResponse, pathname: string): void {
        let file = path.resolve(webRoot, `.${decodeURIComponent(pathname)}`);
        if (!file.startsWith(webRoot + path.sep) && file !== webRoot) return sendJson(res, 404, { error: 'NOT_FOUND' });
        let stat = safeStat(file);
        if (stat?.isDirectory()) { file = path.join(file, 'index.html'); stat = safeStat(file); }
        if (!stat) { file = path.join(webRoot, 'index.html'); stat = safeStat(file); }
        if (!stat) return sendJson(res, 404, { error: 'NOT_FOUND' });
        const isHtml = file.endsWith('.html');
        res.writeHead(200, {
            'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream',
            'content-length': stat.size,
            // Hashed bundles are immutable; the page itself always revalidates.
            'cache-control': isHtml ? 'no-cache' : 'public, max-age=31536000, immutable',
            'x-content-type-options': 'nosniff',
            ...(isHtml ? { 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' } : {})
        });
        fs.createReadStream(file).pipe(res);
    }
}

function safeStat(file: string): fs.Stats | null {
    try { return fs.statSync(file); } catch { return null; }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
    res.end(text);
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY) { req.destroy(); reject(new Error('BODY_TOO_LARGE')); return; }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
