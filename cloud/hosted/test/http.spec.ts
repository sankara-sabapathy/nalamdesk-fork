import { mkdtempSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryDirectory } from '../src/directory.js';
import { FrontDoor } from '../src/frontdoor.js';
import { createHandler } from '../src/http.js';
import { MemorySignupStore, SignupLimiter, suggestClinicId, validateSignup } from '../src/signups.js';
import type { VmControl } from '../src/vms.js';

const noVms = new Proxy({}, { get: () => async () => { throw new Error('no VM in these tests'); } }) as VmControl;

describe('front door pages', () => {
    let server: http.Server;
    let base: string;
    let signups: MemorySignupStore;

    beforeEach(async () => {
        const web = mkdtempSync(join(tmpdir(), 'web-'));
        writeFileSync(join(web, 'index.html'), '<html><head><title>NalamDesk</title></head><body><app-root></app-root></body></html>');
        const directory = new MemoryDirectory();
        directory.rows.set('demo-clinic', {
            clinicId: 'demo-clinic', version: 1, name: 'Demo Clinic', status: 'active', bucket: 'b', prefix: '', keyParameter: '/k', roleArn: 'r',
            state: 'asleep', stateSince: 0, vm: null, standby: null, handoverNotBefore: 0, provision: null
        });
        signups = new MemorySignupStore();
        const handler = createHandler({
            frontDoor: new FrontDoor({ directory, vms: noVms, log: () => undefined }), webDir: web, signups,
            signupLimiter: new SignupLimiter(2, 100)
        });
        server = http.createServer(handler);
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterEach(() => new Promise((resolve) => server.close(resolve)));

    const get = (path: string, cookie?: string) => fetch(base + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
    const form = (fields: Record<string, string>) => fetch(`${base}/signup`, {
        method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString()
    });
    const good = { clinicName: 'Sunrise Clinic', clinicId: '', contactName: 'Dr Asha', email: 'asha@example.in', phone: '+91 98765 43210', city: 'Madurai', notes: '' };

    it('shows the sign-in page until a clinic is chosen, then the app', async () => {
        const page = await get('/');
        expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
        expect(await page.text()).toContain('Sign in to your clinic');
        expect(await (await get('/patients')).text()).toContain('Sign in to your clinic');
        const app = await get('/', 'nd_clinic=demo-clinic');
        expect(app.headers.get('cache-control')).toBe('no-store');
        expect(await app.text()).toBe('<html><head><meta name="nalamdesk-clinic" content="demo-clinic" data-name="Demo Clinic"><title>NalamDesk</title></head><body><app-root></app-root></body></html>');
        const gone = await get('/', 'nd_clinic=closed-clinic');
        expect(gone.headers.get('location')).toBe('/?missing=closed-clinic');
        expect(gone.headers.get('set-cookie')).toMatch(/Max-Age=0/);
    });

    it('opens a known clinic from the form or its link, and says so for an unknown one', async () => {
        const go = await get('/go?clinic=Demo-Clinic');
        expect(go.status).toBe(303);
        expect(go.headers.get('set-cookie')).toMatch(/^nd_clinic=demo-clinic;.*HttpOnly/);
        expect((await get('/c/demo-clinic')).headers.get('set-cookie')).toMatch(/^nd_clinic=demo-clinic;/);
        expect((await get('/go?clinic=https://x.on.aws/c/demo-clinic')).headers.get('set-cookie')).toMatch(/^nd_clinic=demo-clinic;/);
        const missing = await get('/c/nope');
        expect(missing.headers.get('location')).toBe('/?missing=nope');
        expect(missing.headers.get('set-cookie')).toMatch(/Max-Age=0/);
        expect(await (await get('/?missing=nope')).text()).toContain('find a clinic called “nope”');
    });

    it('forgets the clinic on /switch and tells the app which clinic it is in', async () => {
        expect((await get('/switch', 'nd_clinic=demo-clinic')).headers.get('set-cookie')).toMatch(/^nd_clinic=; .*Max-Age=0/);
        expect(await (await get('/_door/clinic', 'nd_clinic=demo-clinic')).json()).toEqual({ id: 'demo-clinic', name: 'Demo Clinic' });
        expect((await get('/_door/clinic')).status).toBe(404);
    });

    it('stores a good sign-up request and suggests the clinic link from the name', async () => {
        const res = await form(good);
        expect(res.status).toBe(200);
        expect(await res.text()).toContain('we have your request');
        expect(signups.rows).toHaveLength(1);
        expect(signups.rows[0]).toMatchObject({ clinicId: 'sunrise-clinic', phone: '+919876543210', email: 'asha@example.in', status: 'pending' });
    });

    it('sends the form back with messages, escaped, and keeps nothing', async () => {
        const res = await form({ ...good, email: 'nope', contactName: '<script>x</script>' });
        expect(res.status).toBe(400);
        const html = await res.text();
        expect(html).toContain('Enter an email address');
        expect(html).not.toContain('<script>x');
        expect(html).toContain('&lt;script&gt;');
        expect(signups.rows).toHaveLength(0);
    });

    it('refuses a taken clinic link, ignores bots, and limits repeats', async () => {
        expect(await (await form({ ...good, clinicId: 'demo-clinic' })).text()).toContain('That clinic link is taken');
        expect((await form({ ...good, website: 'spam.example' })).status).toBe(200);
        expect(signups.rows).toHaveLength(0);
        await form(good);
        await form(good);
        expect((await form(good)).status).toBe(429);
        expect(signups.rows).toHaveLength(2);
    });
});

describe('sign-up checks', () => {
    it('makes a link name from a clinic name', () => {
        expect(suggestClinicId('  Sri Murugan Hospital & Clinic ')).toBe('sri-murugan-hospital-clinic');
        expect(suggestClinicId('Café Health')).toBe('cafe-health');
    });

    it('refuses reserved and malformed link names', () => {
        const base = { clinicName: 'A Clinic', contactName: 'Asha', email: 'a@b.in', phone: '9876543210', city: 'Salem' };
        expect(validateSignup({ ...base, clinicId: 'admin' })).toEqual({ errors: { clinicId: expect.stringContaining('reserved') } });
        expect(validateSignup({ ...base, clinicId: 'a--b' })).toEqual({ errors: { clinicId: expect.stringContaining('single hyphens') } });
        expect('request' in validateSignup({ ...base, clinicId: 'a-clinic' })).toBe(true);
        expect(validateSignup({ ...base, clinicName: 'S', clinicId: '' })).toEqual({ errors: { clinicName: expect.any(String) } });
    });
});
