import type { SignupField, SignupRequest } from './signups.js';

/**
 * The front door's own pages: signing in to a clinic and asking for one.
 * Plain HTML forms with no scripts, so they work on any browser and the
 * pages can run under a strict Content-Security-Policy.
 */

export const PAGE_HEADERS = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
};

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

const STYLE = `
:root { --bg: #f4f6f8; --card: #ffffff; --text: #17212b; --muted: #5b6875; --line: #d9dee3; --accent: #0f766e; --accent-text: #ffffff; --error: #b42318; --notice: #e7f5f3; }
@media (prefers-color-scheme: dark) { :root { --bg: #0f1418; --card: #182027; --text: #e6ebef; --muted: #9aa7b2; --line: #2b3640; --accent: #2dd4bf; --accent-text: #07201d; --error: #ff8a80; --notice: #12302c; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 440px; margin: 0 auto; padding: 48px 16px; }
.brand { font-weight: 700; font-size: 22px; letter-spacing: -0.01em; margin: 0 0 4px; }
.brand span { color: var(--accent); }
.lead { color: var(--muted); margin: 0 0 28px; }
.card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 24px; margin-bottom: 16px; }
h1, h2 { font-size: 18px; margin: 0 0 6px; }
p { margin: 0 0 16px; }
.hint { color: var(--muted); font-size: 14px; }
label { display: block; font-weight: 600; font-size: 14px; margin: 14px 0 6px; }
label small { font-weight: 400; color: var(--muted); }
input, textarea { width: 100%; padding: 10px 12px; font: inherit; color: var(--text); background: var(--bg); border: 1px solid var(--line); border-radius: 8px; }
input:focus, textarea:focus { outline: 2px solid var(--accent); outline-offset: 1px; border-color: transparent; }
textarea { min-height: 80px; resize: vertical; }
.prefix { display: flex; align-items: stretch; }
.prefix span { padding: 10px 10px; border: 1px solid var(--line); border-right: 0; border-radius: 8px 0 0 8px; color: var(--muted); font-size: 14px; display: flex; align-items: center; white-space: nowrap; }
.prefix input { border-radius: 0 8px 8px 0; }
button, .button { display: inline-block; width: 100%; margin-top: 20px; padding: 11px 16px; font: inherit; font-weight: 600; text-align: center; text-decoration: none; color: var(--accent-text); background: var(--accent); border: 0; border-radius: 8px; cursor: pointer; }
.secondary { color: var(--accent); background: transparent; border: 1px solid var(--line); }
.error { color: var(--error); font-size: 14px; margin: 6px 0 0; }
.banner { background: var(--notice); border-radius: 8px; padding: 12px 14px; margin-bottom: 16px; }
.banner.bad { color: var(--error); background: transparent; border: 1px solid var(--error); }
.trap { position: absolute; left: -10000px; width: 1px; height: 1px; overflow: hidden; }
footer { color: var(--muted); font-size: 13px; text-align: center; margin-top: 24px; }
a { color: var(--accent); }
`;

function page(title: string, body: string): string {
    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<p class="brand">Nalam<span>Desk</span></p>
${body}
<footer>NalamDesk keeps each clinic's records in its own encrypted vault.</footer>
</main>
</body>
</html>`;
}

export interface SignInOptions {
    /** A clinic name that was not found, to say so. */
    missing?: string;
    host: string;
}

export function signInPage(options: SignInOptions): string {
    const missing = options.missing
        ? `<div class="banner bad" role="alert">We couldn't find a clinic called “${escape(options.missing)}”. Check the name in your clinic's link, or ask whoever set NalamDesk up for you.</div>`
        : '';
    return page('Sign in to your clinic · NalamDesk', `
<p class="lead">Your clinic's records, from any browser.</p>
${missing}
<section class="card">
  <h1>Sign in to your clinic</h1>
  <p class="hint">Your clinic's link looks like <strong>${escape(options.host)}/c/your-clinic</strong>. Enter the last part.</p>
  <form method="get" action="/go">
    <label for="clinic">Clinic</label>
    <div class="prefix"><span>/c/</span><input id="clinic" name="clinic" autocomplete="organization" autocapitalize="none" spellcheck="false" required maxlength="41" pattern="[A-Za-z0-9][A-Za-z0-9-]{1,40}"></div>
    <button type="submit">Continue</button>
  </form>
</section>
<section class="card">
  <h2>New to NalamDesk?</h2>
  <p class="hint">Ask for a clinic. We check every request and email you when it's ready, usually within a working day.</p>
  <a class="button secondary" href="/signup">Request a clinic</a>
</section>`);
}

export interface SignUpOptions {
    values?: Partial<Record<SignupField, string>>;
    errors?: Partial<Record<SignupField, string>>;
    /** A message for the whole form, e.g. too many requests. */
    problem?: string;
    host: string;
}

export function signUpPage(options: SignUpOptions): string {
    const v = (name: SignupField) => escape(options.values?.[name] ?? '');
    const err = (name: SignupField) => options.errors?.[name] ? `<p class="error" id="${name}-error">${escape(options.errors[name]!)}</p>` : '';
    const aria = (name: SignupField) => options.errors?.[name] ? ` aria-invalid="true" aria-describedby="${name}-error"` : '';
    const problem = options.problem ? `<div class="banner bad" role="alert">${escape(options.problem)}</div>` : '';
    const count = options.errors ? Object.keys(options.errors).length : 0;
    const summary = count ? `<div class="banner bad" role="alert">Check the ${count === 1 ? 'field' : `${count} fields`} marked below.</div>` : '';
    return page('Request a clinic · NalamDesk', `
<p class="lead">Tell us about your clinic. We'll set it up and email you how to sign in.</p>
${problem}${summary}
<section class="card">
  <h1>Request a clinic</h1>
  <form method="post" action="/signup" novalidate>
    <label for="clinicName">Clinic or hospital name</label>
    <input id="clinicName" name="clinicName" value="${v('clinicName')}" autocomplete="organization" required maxlength="120"${aria('clinicName')}>
    ${err('clinicName')}
    <label for="clinicId">Clinic link <small>(optional, we'll make one from the name)</small></label>
    <div class="prefix"><span>${escape(options.host)}/c/</span><input id="clinicId" name="clinicId" value="${v('clinicId')}" autocapitalize="none" spellcheck="false" maxlength="41"${aria('clinicId')}></div>
    ${err('clinicId')}
    <label for="contactName">Your name</label>
    <input id="contactName" name="contactName" value="${v('contactName')}" autocomplete="name" required maxlength="80"${aria('contactName')}>
    ${err('contactName')}
    <label for="email">Email</label>
    <input id="email" name="email" type="email" value="${v('email')}" autocomplete="email" required maxlength="120"${aria('email')}>
    ${err('email')}
    <label for="phone">Phone</label>
    <input id="phone" name="phone" type="tel" value="${v('phone')}" autocomplete="tel" required maxlength="20"${aria('phone')}>
    ${err('phone')}
    <label for="city">City or town</label>
    <input id="city" name="city" value="${v('city')}" autocomplete="address-level2" required maxlength="60"${aria('city')}>
    ${err('city')}
    <label for="notes">Anything we should know? <small>(optional)</small></label>
    <textarea id="notes" name="notes" maxlength="500"${aria('notes')}>${v('notes')}</textarea>
    ${err('notes')}
    <div class="trap" aria-hidden="true"><label for="website">Website</label><input id="website" name="website" tabindex="-1" autocomplete="off"></div>
    <button type="submit">Send request</button>
  </form>
</section>
<p class="hint">Already have a clinic? <a href="/">Sign in</a></p>`);
}

export function signUpReceivedPage(request: Pick<SignupRequest, 'clinicName' | 'email'>): string {
    return page('Request received · NalamDesk', `
<section class="card">
  <h1>Thanks, we have your request</h1>
  <p>We'll check the details for <strong>${escape(request.clinicName)}</strong> and email <strong>${escape(request.email)}</strong> with your clinic's link and how to sign in, usually within a working day.</p>
  <p class="hint">You don't need to do anything else. If you don't hear from us, check your spam folder.</p>
  <a class="button secondary" href="/">Back to sign in</a>
</section>`);
}
