import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import type { FrontDoor } from './frontdoor.js';
import { PAGE_HEADERS, signInPage, signUpPage, signUpReceivedPage } from './pages.js';
import { SignupLimiter, validateSignup, type SignupStore } from './signups.js';

/**
 * The front door's HTTP surface:
 *   /                 sign-in page until a clinic is chosen, then the app
 *   /go?clinic=<id>   the sign-in form's target
 *   /c/<clinic>       remembers a known clinic in a cookie and opens the app
 *   /switch           forgets the clinic and returns to sign-in
 *   /signup           asks for a clinic (stored, approved by an operator)
 *   /_door/clinic     the chosen clinic's id and name (the app reads it from a meta tag in index.html)
 *   /api/*            the clinic's server, through FrontDoor.route
 *   anything else     the NalamDesk browser UI, served from the bundle
 * A clinic is named by its subdomain when HOSTED_DOMAIN is set, else by the cookie.
 */

export interface HttpOptions {
    frontDoor: FrontDoor;
    webDir: string;
    /** e.g. clinics.nalamdesk.app: <clinic>.clinics.nalamdesk.app names a clinic. */
    domain?: string;
    /** Where sign-up requests go; without it, /signup is off. */
    signups?: SignupStore;
    signupLimiter?: SignupLimiter;
}

const MAX_FORM = 16 * 1024;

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

/** The client address the edge saw; earlier x-forwarded-for entries are the client's own claims. */
function clientAddress(req: http.IncomingMessage): string {
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return forwarded.at(-1) ?? req.socket.remoteAddress ?? '';
}

function sendPage(res: http.ServerResponse, status: number, html: string): void {
    res.writeHead(status, { ...PAGE_HEADERS, 'content-length': Buffer.byteLength(html) });
    res.end(html);
}

function redirect(res: http.ServerResponse, location: string, cookie?: string): void {
    res.writeHead(303, { location, 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) });
    res.end();
}

const clinicCookie = (id: string) => `${CLINIC_COOKIE}=${id}; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`;
const CLEAR_COOKIE = `${CLINIC_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;

export function createHandler(options: HttpOptions): http.RequestListener {
    const webRoot = path.resolve(options.webDir);
    const limiter = options.signupLimiter ?? new SignupLimiter();
    return (req, res) => {
        void handle(req, res).catch((error) => {
            console.error('[FrontDoor] request failed', error);
            if (!res.headersSent) sendJson(res, 500, { error: 'FRONT_DOOR_ERROR' });
            else res.destroy();
        });
    };

    async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const url = new URL(req.url ?? '/', 'http://front.door');
        const host = String(req.headers.host ?? 'nalamdesk').split(':')[0]!;
        const pick = /^\/c\/([A-Za-z0-9-]+)\/?$/.exec(url.pathname);
        if (pick && req.method === 'GET') return openClinic(res, pick[1]!.toLowerCase());
        if (url.pathname === '/go' && req.method === 'GET') {
            const wanted = String(url.searchParams.get('clinic') ?? '').trim().toLowerCase().replace(/^.*\/c\//, '').replace(/\/+$/, '');
            return openClinic(res, wanted);
        }
        if (url.pathname === '/switch') return redirect(res, '/', CLEAR_COOKIE);
        if (url.pathname === '/signup' && options.signups) {
            if (req.method === 'GET') return sendPage(res, 200, signUpPage({ host }));
            if (req.method === 'POST') return signUp(req, res, host);
        }
        if (url.pathname === '/_door/clinic' && req.method === 'GET') {
            const id = clinicFor(req, options.domain);
            const info = id ? await options.frontDoor.clinicInfo(id) : null;
            return info ? sendJson(res, 200, info) : sendJson(res, 404, { error: 'UNKNOWN_CLINIC' });
        }
        if (url.pathname.startsWith('/_hosted/') || url.pathname.startsWith('/_door/')) return sendJson(res, 404, { error: 'NOT_FOUND' });
        if (url.pathname.startsWith('/api/')) return api(req, res, url);
        return serveStatic(req, res, url, host);
    }

    async function openClinic(res: http.ServerResponse, id: string): Promise<void> {
        const info = CLINIC_ID.test(id) ? await options.frontDoor.clinicInfo(id) : null;
        if (!info) return redirect(res, `/?missing=${encodeURIComponent(id.slice(0, 60))}`, CLEAR_COOKIE);
        return redirect(res, '/', clinicCookie(info.id));
    }

    async function signUp(req: http.IncomingMessage, res: http.ServerResponse, host: string): Promise<void> {
        if (!String(req.headers['content-type'] ?? '').startsWith('application/x-www-form-urlencoded')) return sendJson(res, 415, { error: 'UNSUPPORTED_MEDIA_TYPE' });
        const raw = await readBody(req, MAX_FORM);
        const form = Object.fromEntries(new URLSearchParams(raw.toString('utf8')));
        // Bots fill the hidden field; tell them it worked and keep nothing.
        if (form['website']) return sendPage(res, 200, signUpReceivedPage({ clinicName: String(form['clinicName'] ?? '').slice(0, 120), email: String(form['email'] ?? '').slice(0, 120) }));
        const checked = validateSignup(form);
        if ('errors' in checked) return sendPage(res, 400, signUpPage({ host, values: form, errors: checked.errors }));
        if (await options.frontDoor.clinicInfo(checked.request.clinicId)) {
            return sendPage(res, 400, signUpPage({ host, values: form, errors: { clinicId: 'That clinic link is taken. Pick another.' } }));
        }
        if (!limiter.allow(clientAddress(req))) {
            return sendPage(res, 429, signUpPage({ host, values: form, problem: 'We are getting a lot of requests right now. Try again in an hour.' }));
        }
        await options.signups!.add(checked.request, clientAddress(req));
        return sendPage(res, 200, signUpReceivedPage(checked.request));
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
        const client = clientAddress(req);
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

    async function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, url: URL, host: string): Promise<void> {
        const pathname = url.pathname;
        let file = path.resolve(webRoot, `.${decodeURIComponent(pathname)}`);
        if (!file.startsWith(webRoot + path.sep) && file !== webRoot) return sendJson(res, 404, { error: 'NOT_FOUND' });
        let stat = safeStat(file);
        if (stat?.isDirectory()) { file = path.join(file, 'index.html'); stat = safeStat(file); }
        if (!stat) { file = path.join(webRoot, 'index.html'); stat = safeStat(file); }
        if (!stat) return sendJson(res, 404, { error: 'NOT_FOUND' });
        // Opening the app needs a clinic first: until one is chosen, every page is the sign-in page.
        if (file === path.join(webRoot, 'index.html')) {
            const id = clinicFor(req, options.domain);
            if (!id) return sendPage(res, 200, signInPage({ host, ...(url.searchParams.get('missing') ? { missing: url.searchParams.get('missing')! } : {}) }));
            const info = await options.frontDoor.clinicInfo(id);
            if (!info) return redirect(res, `/?missing=${encodeURIComponent(id.slice(0, 60))}`, CLEAR_COOKIE);
            // The app reads which clinic it is in from this tag: its name for the sign-in
            // page, and its id to keep each clinic's browser join apart on one origin.
            const html = fs.readFileSync(file, 'utf8').replace(/<head>/i, `<head><meta name="nalamdesk-clinic" content="${escapeAttr(info.id)}" data-name="${escapeAttr(info.name)}">`);
            res.writeHead(200, {
                'content-type': 'text/html; charset=utf-8',
                'content-length': Buffer.byteLength(html),
                'cache-control': 'no-store',
                'x-content-type-options': 'nosniff',
                'x-frame-options': 'DENY',
                'referrer-policy': 'same-origin'
            });
            res.end(html);
            return;
        }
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

const escapeAttr = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function safeStat(file: string): fs.Stats | null {
    try { return fs.statSync(file); } catch { return null; }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
    res.end(text);
}

function readBody(req: http.IncomingMessage, max = MAX_BODY): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > max) { req.destroy(); reject(new Error('BODY_TOO_LARGE')); return; }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}
