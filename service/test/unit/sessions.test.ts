// Stage 5 acceptance 4 and the S6, S7, S8 rules of the routes: sessions slide, expire and are revoked; a cookie without the `__Host-` rules or a
// missing CSRF value is refused on EVERY state-changing route (a table-driven test over the route table); every write declares a rate limit.
import { describe, expect, it } from 'vitest';
import { ACCOUNT_ROUTES } from '../../src/app';
import { tableProblems, type RouteSpec } from '../../src/routes/guard';
import { Browser, all, harness, one, signUp, uniqueEmail, uniqueName } from './auth-helpers';

const DAY = 86_400;

describe('sessions (acceptance 4)', () => {
  it('a session slides, expires, and is revoked by signing out; only a SHA-256 of its id is stored', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const raw = b.cookie('__Host-session')!;
    expect(raw).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const stored = await all<Record<string, unknown>>('SELECT * FROM sessions WHERE account_id = (SELECT id FROM accounts WHERE username = ?)', username);
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(raw);
    expect(JSON.stringify(stored)).not.toContain(b.cookie('__Host-csrf')!);

    // slides: 20 days later it still works, and its end moved forward
    const before = stored[0]!.expires_at as number;
    h.f.clock.advanceSeconds(20 * DAY);
    expect((await b.get('/account')).status).toBe(200);
    const slid = (await one<{ expires_at: number }>('SELECT expires_at FROM sessions WHERE id = ?', stored[0]!.id))!.expires_at;
    expect(slid).toBeGreaterThan(before);
    // the response renewed the browser's cookies too (the same values, a fresh Max-Age), so the cookie does not die before the session
    const renewed = (await b.get('/account')).headers.getSetCookie();
    expect(renewed.length).toBe(0); // within session_touch_s of the last slide: not written again
    h.f.clock.advanceSeconds(301);
    const again = await b.get('/account');
    expect(again.headers.getSetCookie().map((c) => c.split('=')[0]).sort()).toEqual(['__Host-csrf', '__Host-session']);
    expect(again.headers.getSetCookie().join(';')).toContain(`__Host-session=${raw}`);
    // expires: 31 days with no use
    h.f.clock.advanceSeconds(31 * DAY);
    const expired = await b.get('/account');
    expect(expired.status).toBe(303);
    expect(expired.headers.get('location')).toBe('/signin');
  });

  it('signing out revokes the session on the server, and a stolen copy of the cookie no longer works', async () => {
    const h = harness();
    const { b } = await signUp(h);
    const copy = new Browser(h);
    copy.jar.set('__Host-session', b.cookie('__Host-session')!);
    expect((await copy.get('/account')).status).toBe(200);
    const csrf = await b.csrf('/account');
    expect((await b.postForm('/signout', { csrf })).status).toBe(303);
    expect(b.cookie('__Host-session')).toBeUndefined();
    expect((await copy.get('/account')).status).toBe(303);
  });

  it('a session cookie WITHOUT the __Host- prefix is not looked at', async () => {
    const h = harness();
    const { b } = await signUp(h);
    const res = await b.get('/account', { noCookies: true, headers: { cookie: `session=${b.cookie('__Host-session')}; Host-session=${b.cookie('__Host-session')}` } });
    expect(res.status).toBe(303);
  });

  it('a suspended account cannot use its session', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    await h.env.DB.prepare("UPDATE accounts SET status = 'suspended' WHERE username = ?").bind(username).run();
    expect((await b.get('/account')).status).toBe(303);
  });

  it('sets the cookies with __Host-, Secure, HttpOnly, SameSite=Lax and Path=/ only', async () => {
    const h = harness();
    const b = new Browser(h);
    const res = await b.get('/signup');
    const lines = res.headers.getSetCookie();
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatch(/^__Host-[a-z]+=[^;]*; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
  });

  it('every answer carries HSTS, nosniff and no-referrer; a page carries a CSP with a nonce and no unsafe-inline', async () => {
    const h = harness();
    const res = await new Browser(h).get('/signin');
    expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(res.headers.get('cache-control')).toBe('no-store');
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9_-]+'/);
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('unsafe-eval');
  });

  it('plain HTTP gets nothing but a redirect in production (25.2 rule 6)', async () => {
    const h = harness({ secrets: { ENVIRONMENT: 'production' } });
    const res = await h.handle(new Request('http://seeds.test/signin?x=1'));
    expect(res.status).toBe(308);
    expect(res.headers.get('location')).toBe('https://seeds.test/signin?x=1');
    expect(await res.text()).toBe('');
  });
});

/** A concrete path for a route pattern. */
function pathOf(spec: RouteSpec): string {
  return spec.pattern.replace(':provider', 'github');
}

const STATE_CHANGING = ACCOUNT_ROUTES.filter((r) => r.stateChanging);
const CSRF_ROUTES = STATE_CHANGING.filter((r) => r.csrf !== 'none');

describe('CSRF on every state-changing route (acceptance 4, 25.2 rule 8): a table-driven walk of the route table', () => {
  it('the table has no state-changing route without a CSRF mode or a stated reason, and none without a limit or a reason (S7, S8)', () => {
    expect(tableProblems(ACCOUNT_ROUTES)).toEqual([]);
    // the only routes without a form's CSRF value are the provider callbacks (the sealed state) and the two device-login API calls (no cookie)
    expect(STATE_CHANGING.filter((r) => r.csrf === 'none').map((r) => `${r.method} ${r.pattern}`).sort()).toEqual(
      ['GET /auth/:provider/callback', 'GET /auth/:provider/continue', 'POST /api/v1/device', 'POST /api/v1/device/token', 'POST /auth/:provider/callback'].sort(),
    );
    expect(CSRF_ROUTES.length).toBeGreaterThanOrEqual(12);
  });

  it.each(CSRF_ROUTES.map((r) => [`${r.method} ${r.pattern}`, r] as const))('%s refuses a missing value, a wrong value, a cookie without __Host- and a foreign Origin', async (_name, spec) => {
    const h = harness();
    const { b } = await signUp(h);
    const csrf = b.cookie('__Host-csrf')!;
    const path = pathOf(spec);
    const send = (body: Record<string, string>, headers: Record<string, string> = {}, cookieOverride?: string) =>
      b.send(spec.method, path, { form: body, headers: cookieOverride === undefined ? headers : { ...headers, cookie: cookieOverride }, noCookies: cookieOverride !== undefined });
    const wrong = 'A'.repeat(43);
    const cases: Array<[string, Promise<Response>]> = [
      ['missing', send({})],
      ['wrong', send({ csrf: wrong }, { 'x-csrf-token': wrong })],
      // the CSRF cookie without its prefix, with the matching value in the form: still refused (only __Host-csrf is read)
      ['no prefix', send({ csrf }, { 'x-csrf-token': csrf }, `__Host-session=${b.cookie('__Host-session')}; csrf=${csrf}`)],
      ['foreign origin', send({ csrf }, { 'x-csrf-token': csrf, origin: 'https://evil.example' })],
    ];
    for (const [what, p] of cases) {
      const res = await p;
      expect([403], `${what}: ${res.status}`).toContain(res.status);
      const text = await res.text();
      expect(text, what).toMatch(/csrf_failed|out of date or was not made here/);
    }
  });

  it('with the right value the same routes get past the CSRF check, also with `Origin: null` (what a browser sends from a no-referrer page) and with the real origin', async () => {
    const h = harness();
    for (const spec of CSRF_ROUTES) {
      for (const origin of [undefined, 'null', 'https://seeds.test']) {
        const { b } = await signUp(h);
        const csrf = b.cookie('__Host-csrf')!;
        const res = await b.send(spec.method, pathOf(spec), { form: { csrf }, headers: { 'x-csrf-token': csrf, ...(origin === undefined ? {} : { origin }) } });
        expect(await res.text(), `${spec.method} ${spec.pattern} origin ${origin}`).not.toMatch(/csrf_failed|out of date or was not made here/);
      }
    }
  }, 120_000);

  it('`Origin: null` without the CSRF value is still refused', async () => {
    const h = harness();
    const { b } = await signUp(h);
    const res = await b.send('POST', '/signout', { form: { csrf: 'A'.repeat(43) }, headers: { origin: 'null' } });
    expect(res.status).toBe(403);
  });

  it('a browser\'s own sign-up and link flow with `Origin: null` on every POST works end to end', async () => {
    const h = harness();
    const b = new Browser(h);
    const email = uniqueEmail();
    const csrf = await b.csrf('/signup');
    expect((await b.postForm('/signup', { username: uniqueName(), email, csrf }, { origin: 'null' })).status).toBe(200);
    await h.drainMail();
    const html = await (await b.get(h.f.mailer.lastLink(email).replace('https://seeds.test', ''))).text();
    const fields: Record<string, string> = {};
    for (const m of html.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    expect((await b.postForm('/auth/link', fields, { origin: 'null' })).status).toBe(303);
    expect(b.cookie('__Host-session')).toBeDefined();
  });
});

describe('a rate limit on every write (S7, 25.2 rule 10)', () => {
  it.each(STATE_CHANGING.map((r) => [`${r.method} ${r.pattern}`, r] as const))('%s answers 429 when its limits are set to zero', async (_name, spec) => {
    const zero: Record<string, number> = {};
    for (const rule of spec.rate) zero[rule.setting] = 0;
    expect(spec.rate.length, 'declares a limit').toBeGreaterThan(0);
    const h = harness({ settings: zero });
    // a signed-in browser with a valid CSRF value, so the only thing that can stop the request is the limit
    const helper = harness();
    const { b: signedIn } = await signUp(helper);
    const b = new Browser(h);
    for (const [k, v] of signedIn.jar) b.jar.set(k, v);
    const csrf = b.cookie('__Host-csrf')!;
    const res = await b.send(spec.method, pathOf(spec), spec.method === 'GET' ? {} : { form: { csrf }, headers: { 'x-csrf-token': csrf } });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toMatch(/^\d+$/);
  });
});

import { ipBucket } from '../../src/abuse/rate';

describe('review fixes: IPv6 limits bind on the /64; HEAD never runs a state-changing GET; sign out everywhere', () => {
  it('an IPv6 address is its /64 for every per-IP limit', () => {
    expect(ipBucket('203.0.113.9')).toBe('203.0.113.9');
    expect(ipBucket('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('v6:2001:0db8:0001:0002');
    expect(ipBucket('2001:DB8:1:2::7')).toBe('v6:2001:0db8:0001:0002');
    expect(ipBucket('2001:db8::1')).toBe('v6:2001:0db8:0000:0000');
    expect(ipBucket('::1')).toBe('v6:0000:0000:0000:0000');
  });

  it('a HEAD of the callback is refused (it would burn the state)', async () => {
    const h = harness();
    const res = await new Browser(h).send('HEAD', '/auth/github/callback');
    expect(res.status).toBe(405);
  });

  it('sign out everywhere ends every session of the account', async () => {
    const h = harness();
    const { b } = await signUp(h);
    const other = new Browser(h);
    other.jar.set('__Host-session', b.cookie('__Host-session')!);
    const second = await one<{ n: number }>('SELECT COUNT(*) AS n FROM sessions');
    expect(second!.n).toBeGreaterThan(0);
    expect((await b.postForm('/signout/all', { csrf: b.cookie('__Host-csrf')! })).status).toBe(303);
    expect((await other.get('/account')).status).toBe(303);
  });
});
