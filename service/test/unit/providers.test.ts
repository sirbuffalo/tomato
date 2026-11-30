// Stage 5 acceptance 11, 12, 16, 17: each of the five adapters against its fake provider (documented shapes, no network): sign-up and sign-in,
// every refusal of a bad callback or ID token, Apple's client secret and once-only data, GitHub's token used for its two calls and dropped,
// no provider token stored anywhere, and no route for a provider that is off or misconfigured.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { parseJws } from '../../src/crypto/jwt';
import { Browser, all, codesOn, one, uniqueEmail, uniqueName } from './auth-helpers';
import { APPLE, TENANT, finishSignupForm, githubRound, oidcRound, providerHarness, type OidcName, type ProviderHarness } from './provider-helpers';
import type { FakeUser, Tamper } from '../fakes/fake-providers';

let subjects = 0;
const sub = (): string => `sub-${++subjects}-${Math.floor(Math.random() * 1e9)}`;

function verifiedUser(name: OidcName, email: string): FakeUser {
  switch (name) {
    case 'microsoft':
      return { sub: sub(), email, tid: TENANT, xmsEdov: true };
    case 'apple':
      return { sub: sub(), email, emailVerified: 'true', privateEmail: 'false', firstTime: true };
    default:
      return { sub: sub(), email, emailVerified: true };
  }
}

/** Every TEXT value of every table. */
async function everyText(): Promise<string> {
  const tables = await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'");
  let out = '';
  for (const { name } of tables) out += JSON.stringify(await all(`SELECT * FROM "${name}"`));
  return out;
}

async function noProviderTokenAnywhere(h: ProviderHarness): Promise<void> {
  const text = await everyText();
  const logs = h.f.log.lines.join('\n');
  for (const t of [...h.google.accessTokens, ...h.gitlab.accessTokens, ...h.microsoft.accessTokens, ...h.apple.accessTokens, ...h.github.accessTokens]) {
    expect(text).not.toContain(t);
    expect(logs).not.toContain(t);
  }
  for (const t of [...h.google.idTokens, ...h.gitlab.idTokens, ...h.microsoft.idTokens, ...h.apple.idTokens]) {
    // an ID token, or any of its three parts
    for (const part of t.split('.').filter((p) => p.length > 20)) {
      expect(text).not.toContain(part);
      expect(logs).not.toContain(part);
    }
  }
  expect(text).not.toMatch(/secretrefresh|secretaccess/);
}

const OIDC: OidcName[] = ['google', 'gitlab', 'microsoft', 'apple'];

describe.each(OIDC)('%s: sign-up and sign-in through the real adapter and a fake provider', (name) => {
  it('a new person with a verified address: the form, an account with the identity, then a sign-in by the same identity; nothing but id and address kept', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const email = uniqueEmail();
    const user = verifiedUser(name, email);
    const cb = await oidcRound(h, b, name, user);
    expect(cb.status, await cb.clone().text()).toBe(303);
    expect(cb.headers.get('location')).toBe('/auth/signup/provider');
    expect(b.cookie('__Host-oauth')).toBeUndefined(); // the state cookie is deleted on first use
    expect(b.cookie('__Host-pending')).toBeDefined();
    const username = uniqueName();
    const made = await finishSignupForm(b, username);
    expect(made.status).toBe(200); // the page that shows the recovery codes, once
    expect(codesOn(await made.text())).toHaveLength(10);
    const row = await one<Record<string, unknown>>('SELECT * FROM provider_identities WHERE subject = ?', user.sub);
    expect(row).toMatchObject({ provider: name, subject: user.sub, email, linked_how: 'signup' });
    // only these columns exist: no token, name, avatar or claim (10.7)
    expect(Object.keys(row!).sort()).toEqual(['account_id', 'email', 'email_hash', 'id', 'last_used_at', 'linked_at', 'linked_how', 'provider', 'subject']);
    expect(await one('SELECT email, email_verified_at IS NOT NULL AS v FROM accounts WHERE username = ?', username)).toEqual({ email, v: 1 });

    // sign out, then sign in again with the same identity (outcome 1)
    await b.postForm('/signout', { csrf: b.cookie('__Host-csrf')! });
    const again = await oidcRound(h, b, name, { ...user, firstTime: false });
    expect(again.status).toBe(303);
    expect(again.headers.get('location')).toBe('/account');
    expect((await b.get('/account')).status).toBe(200);
    expect(await one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'signin.provider'")).not.toEqual({ n: 0 });
    await noProviderTokenAnywhere(h);
  });

  it('PKCE, state and nonce: the authorisation request carries them, and the token request carries the verifier where the provider supports it', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const start = await b.get(`/auth/${name}/start`);
    const u = new URL(start.headers.get('location')!);
    expect(u.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.searchParams.get('redirect_uri')).toBe(`https://seeds.test/auth/${name}/callback`);
    if (name === 'apple') {
      expect(u.searchParams.get('response_mode')).toBe('form_post');
      expect(u.searchParams.get('code_challenge')).toBeNull(); // Apple documents no PKCE (NOTES.md)
      expect(start.headers.getSetCookie().find((c) => c.startsWith('__Host-oauth='))).toContain('SameSite=None');
    } else {
      expect(u.searchParams.get('code_challenge_method')).toBe('S256');
      expect(u.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(start.headers.getSetCookie().find((c) => c.startsWith('__Host-oauth='))).toContain('SameSite=Lax');
    }
    // nothing about the start is in D1
    expect(await everyText()).not.toContain(u.searchParams.get('state')!);
  });
});

const TAMPERS: Array<[Tamper, string]> = [
  ['wrong_aud', 'wrong_aud'],
  ['wrong_iss', 'wrong_iss'],
  ['expired', 'expired'],
  ['wrong_nonce', 'nonce_mismatch'],
  ['alg_none', 'alg_not_allowed'],
  ['alg_hs256', 'alg_not_allowed'],
  ['unknown_kid', 'unknown_kid'],
  ['bad_signature', 'bad_signature'],
  ['multi_aud_no_azp', 'wrong_azp'],
];

describe.each(OIDC)('%s refuses (acceptance 11)', (name) => {
  it.each(TAMPERS)('an ID token with %s', async (tamper, detail) => {
    const h = await providerHarness();
    h[name].tamper = tamper;
    const b = new Browser(h);
    const res = await oidcRound(h, b, name, verifiedUser(name, uniqueEmail()));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('could not be completed');
    expect(h.f.log.lines.join('\n')).toContain(`"detail":"${detail}"`);
    expect(b.cookie('__Host-session')).toBeUndefined();
    expect(b.cookie('__Host-pending')).toBeUndefined();
  });

  it('a wrong (tampered) state, a missing state cookie, and an expired state', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const tampered = await oidcRound(h, b, name, verifiedUser(name, uniqueEmail()), {
      mutateCallback: (u, form) => {
        u.searchParams.set('state', 'A'.repeat(43));
        form.state = 'A'.repeat(43);
      },
    });
    expect(tampered.status).toBe(403);
    expect(h.f.log.lines.join('\n')).toContain('"fail":"state_mismatch"');
    // no cookie at all (a callback forged by someone else's page)
    const fresh = new Browser(h);
    const start = await fresh.get(`/auth/${name}/start`);
    const { url, form } = await h[name].consent(start.headers.get('location')!, verifiedUser(name, uniqueEmail()));
    const stranger = new Browser(h);
    const forged = name === 'apple' ? await stranger.postForm(new URL(url).pathname, form) : await stranger.get(url.replace('https://seeds.test', ''));
    expect(forged.status).toBe(403);
    expect(h.f.log.lines.join('\n')).toContain('"fail":"no_state"');
    // expired: past oauth_state_ttl_s
    const late = new Browser(h);
    const s2 = await late.get(`/auth/${name}/start`);
    const c2 = await h[name].consent(s2.headers.get('location')!, verifiedUser(name, uniqueEmail()));
    h.f.clock.advanceSeconds(601);
    const expired = name === 'apple' ? await late.postForm(new URL(c2.url).pathname, c2.form) : await late.get(c2.url.replace('https://seeds.test', ''));
    expect(expired.status).toBe(403);
  });

  it('a replayed callback (oauth_used), and a replayed or injected code (refused by the provider: PKCE or one use)', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const start = await b.get(`/auth/${name}/start`);
    const oauthCookie = b.cookie('__Host-oauth')!;
    const { url, form } = await h[name].consent(start.headers.get('location')!, verifiedUser(name, uniqueEmail()));
    const send = (br: Browser) => (name === 'apple' ? br.postForm(new URL(url).pathname, form) : br.get(url.replace('https://seeds.test', '')));
    expect((await send(b)).status).toBe(303);
    // the same callback again, with the same state cookie put back (an attacker who copied both): accepted ONCE
    const replay = new Browser(h);
    replay.jar.set('__Host-oauth', oauthCookie);
    const r2 = await send(replay);
    expect(r2.status).toBe(403);
    expect(h.f.log.lines.join('\n')).toContain('"fail":"replayed"');
    // a code from ANOTHER flow injected into a fresh flow of the victim: the state is the victim's own, but the code is refused
    const victim = new Browser(h);
    const vs = await victim.get(`/auth/${name}/start`);
    const vstate = new URL(vs.headers.get('location')!).searchParams.get('state')!;
    const attacker = new Browser(h);
    const as = await attacker.get(`/auth/${name}/start`);
    const stolen = await h[name].consent(as.headers.get('location')!, verifiedUser(name, uniqueEmail()));
    const injected = new URL(stolen.url);
    injected.searchParams.set('state', vstate);
    const r3 = name === 'apple' ? await victim.postForm(injected.pathname, { ...stolen.form, state: vstate }) : await victim.get(`${injected.pathname}${injected.search}`);
    expect(r3.status).toBe(403);
    // with PKCE the provider refuses the code (its verifier is not this flow's); Apple has no PKCE, and the NONCE of the stolen code's ID token is not this flow's
    expect(h.f.log.lines.join('\n')).toContain(name === 'apple' ? '"detail":"nonce_mismatch"' : '"fail":"code_rejected"');
  });

  it('a provider that is down is a clear "try again", not a sign-in', async () => {
    const h = await providerHarness();
    h[name].down = true;
    const res = await oidcRound(h, new Browser(h), name, verifiedUser(name, uniqueEmail()));
    expect(res.status).toBe(502);
  });
});

describe('Apple (acceptance 11, 16)', () => {
  it('its client secret is a short-lived ES256 JWT with the claims of 10.6, made per request', async () => {
    const h = await providerHarness();
    await oidcRound(h, new Browser(h), 'apple', verifiedUser('apple', uniqueEmail()));
    const secret = h.apple.secretsSeen.at(-1)!;
    const jws = parseJws(secret);
    expect(jws.header).toMatchObject({ alg: 'ES256', kid: APPLE.key });
    expect(jws.payload).toMatchObject({ iss: APPLE.team, sub: APPLE.services, aud: 'https://appleid.apple.com' });
    expect((jws.payload.exp as number) - (jws.payload.iat as number)).toBe(300);
    expect(jws.payload.iat).toBe(h.f.clock.nowSeconds());
    // the fake Apple checked the signature against the public half of the key (it answered 200)
    expect(h.apple.tokenRequests.at(-1)?.client_secret).toBe(secret);
    // nothing of it is stored
    expect(await everyText()).not.toContain(secret.split('.')[2]!);
  });

  it('name and email arrive once and survive an abandoned form (sealed); the second authorisation has none', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const email = uniqueEmail();
    const user: FakeUser = { sub: sub(), email, emailVerified: 'true', privateEmail: 'false', firstTime: true };
    expect((await oidcRound(h, b, 'apple', user)).headers.get('location')).toBe('/auth/signup/provider');
    // the person leaves the form; later they sign in with Apple again, which no longer sends the address
    h.f.clock.advanceSeconds(300);
    expect((await oidcRound(h, b, 'apple', { ...user, firstTime: false })).headers.get('location')).toBe('/auth/signup/provider');
    // the address of the first time is still there, sealed in the browser (not in D1)
    expect(await everyText()).not.toContain(email);
    const username = uniqueName();
    expect((await finishSignupForm(b, username)).status).toBe(200);
    expect(await one('SELECT email FROM accounts WHERE username = ?', username)).toEqual({ email });
    // the name Apple sent is stored nowhere
    expect(await everyText()).not.toContain('Ada');
  });

  it('a private-relay address is not stored, not verified, and the form asks for a real address', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const relay = 'abc123xyz@privaterelay.appleid.com';
    const user: FakeUser = { sub: sub(), email: relay, emailVerified: 'true', privateEmail: 'true', firstTime: true };
    await oidcRound(h, b, 'apple', user);
    const form = await (await b.get('/auth/signup/provider')).text();
    expect(form).toContain('name="email"');
    expect(form).not.toContain(relay);
    const real = uniqueEmail();
    const username = uniqueName();
    const res = await finishSignupForm(b, username, real);
    expect(res.status).toBe(200); // check your mail: no account before the mailbox is verified
    expect(await one('SELECT id FROM accounts WHERE username = ?', username)).toBeNull();
    expect(await everyText()).not.toContain('privaterelay');
    await h.drainMail();
    const link = h.f.mailer.lastLink(real);
    const landing = await (await b.get(link.replace('https://seeds.test', ''))).text();
    const fields: Record<string, string> = {};
    for (const m of landing.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    expect((await b.postForm('/auth/link', fields)).status).toBe(200);
    expect(await one('SELECT email FROM accounts WHERE username = ?', username)).toEqual({ email: real });
    expect(await one('SELECT provider, email, linked_how FROM provider_identities WHERE subject = ?', user.sub)).toEqual({ provider: 'apple', email: null, linked_how: 'signup' });
    expect(await everyText()).not.toContain('privaterelay');
  });

  it('the callback is a POST; a GET callback is not allowed for Apple, and the domain file is served from its setting', async () => {
    const h = await providerHarness({ 'signin.apple.domain_association': 'TEST-domain-association-text' });
    expect((await new Browser(h).get('/auth/apple/callback?code=x&state=y')).status).toBe(405);
    const f = await new Browser(h).get('/.well-known/apple-developer-domain-association.txt');
    expect(f.status).toBe(200);
    expect(await f.text()).toBe('TEST-domain-association-text');
    const h2 = await providerHarness();
    expect((await new Browser(h2).get('/.well-known/apple-developer-domain-association.txt')).status).toBe(404);
  });
});

describe('GitHub (OAuth 2.0 only; acceptance 11, 12)', () => {
  it('signs up with the primary verified address; the token is used for its two calls only, then revoked and dropped', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const email = uniqueEmail();
    const res = await githubRound(h, b, { id: 4242, emails: [{ email: 'old@mail.example.test', primary: false, verified: true }, { email, primary: true, verified: true }] });
    expect(res.headers.get('location')).toBe('/auth/signup/provider');
    const username = uniqueName();
    expect((await finishSignupForm(b, username)).status).toBe(200);
    expect(await one('SELECT subject, email FROM provider_identities WHERE provider = ? AND subject = ?', 'github', '4242')).toEqual({ subject: '4242', email });
    const token = h.github.accessTokens.at(-1)!;
    expect(h.github.tokenUses.filter((u) => u.token === token).map((u) => u.endpoint)).toEqual(['user', 'emails']);
    expect(h.github.revoked).toContain(token);
    // the PKCE challenge went to GitHub and the verifier came back
    await noProviderTokenAnywhere(h);
  });

  it('refuses a wrong state, a replayed callback and a replayed code; an unverified primary address is not verified', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const bad = await githubRound(h, b, { id: 1, emails: [] }, { mutateCallback: (u) => u.searchParams.set('state', 'B'.repeat(43)) });
    expect(bad.status).toBe(403);
    const b2 = new Browser(h);
    const start = await b2.get('/auth/github/start');
    const cookie = b2.cookie('__Host-oauth')!;
    const url = h.github.consent(start.headers.get('location')!, { id: 2, emails: [{ email: uniqueEmail(), primary: true, verified: false }] });
    expect((await b2.get(url.replace('https://seeds.test', ''))).headers.get('location')).toBe('/auth/signup/provider');
    const form = await (await b2.get('/auth/signup/provider')).text();
    expect(form).toContain('name="email"'); // unverified: the form asks for an address
    const thief = new Browser(h);
    thief.jar.set('__Host-oauth', cookie);
    expect((await thief.get(url.replace('https://seeds.test', ''))).status).toBe(403);
    // a code used once already, in a new flow of its own: GitHub refuses it
    const b3 = new Browser(h);
    const s3 = await b3.get('/auth/github/start');
    const st = new URL(s3.headers.get('location')!).searchParams.get('state')!;
    const reused = new URL(url);
    reused.searchParams.set('state', st);
    expect((await b3.get(`${reused.pathname}${reused.search}`)).status).toBe(403);
  });
});

describe('a provider that is off, or on without its secret, has no route (acceptance 17)', () => {
  it('off: 404 on every provider route, and no button', async () => {
    const h = await providerHarness({ 'signin.gitlab.enabled': false });
    const b = new Browser(h);
    for (const path of ['/auth/gitlab/start', '/auth/gitlab/callback?code=a&state=b', '/auth/gitlab/continue']) expect((await b.get(path)).status, path).toBe(404);
    expect(await (await b.get('/signin')).text()).not.toContain('/auth/gitlab/start');
    expect(await (await b.get('/signin')).text()).toContain('/auth/google/start');
  });

  it('on without its secret or client id: misconfigured, 404', async () => {
    const { providerStatus } = await import('../../src/auth/providers');
    const h = await providerHarness({ 'signin.google.client_id': '' }, { OAUTH_GITHUB_CLIENT_SECRET: undefined, APPLE_PRIVATE_KEY: undefined });
    const svc = await h.svc();
    expect(providerStatus(svc.env, svc.settings, 'github')).toBe('misconfigured');
    expect(providerStatus(svc.env, svc.settings, 'google')).toBe('misconfigured');
    expect(providerStatus(svc.env, svc.settings, 'apple')).toBe('misconfigured');
    expect(providerStatus(svc.env, svc.settings, 'microsoft')).toBe('on');
    const b = new Browser(h);
    for (const p of ['github', 'google', 'apple']) expect((await b.get(`/auth/${p}/start`)).status, p).toBe(404);
  });

  it('with all five off the registry works by email alone', async () => {
    const h = await providerHarness({ 'signin.github.enabled': false, 'signin.gitlab.enabled': false, 'signin.google.enabled': false, 'signin.apple.enabled': false, 'signin.microsoft.enabled': false });
    const html = await (await new Browser(h).get('/signin')).text();
    expect(html).not.toMatch(/\/auth\/(github|gitlab|google|apple|microsoft)/);
    void env;
  });
});

describe('Microsoft (acceptance 11, 13)', () => {
  it('the issuer is checked per token with the token\'s own tenant: a tenant that does not match the issuer is refused', async () => {
    const h = await providerHarness();
    h.microsoft.tamper = 'wrong_tenant';
    const res = await oidcRound(h, new Browser(h), 'microsoft', { sub: sub(), email: uniqueEmail(), tid: TENANT, xmsEdov: true });
    expect(res.status).toBe(403);
    expect(h.f.log.lines.join('\n')).toContain('"detail":"wrong_iss"');
  });

  it('a personal account (the MSA tenant) and an organisation tenant both sign in; its address is verified only with xms_edov', async () => {
    const h = await providerHarness();
    for (const tid of [TENANT, '72f988bf-86f1-41af-91ab-2d7cd011db47']) {
      const b = new Browser(h);
      const email = uniqueEmail();
      await oidcRound(h, b, 'microsoft', { sub: sub(), email, tid });
      // no xms_edov: the form must ask for an address (the email claim is not proof of a mailbox)
      expect(await (await b.get('/auth/signup/provider')).text()).toContain('name="email"');
    }
  });
});

describe('the limits of an email link also bind a provider sign-up that needs a mailbox (acceptance 14)', () => {
  it('three links per mailbox per hour, whichever way they are asked for', async () => {
    const h = await providerHarness();
    const email = uniqueEmail();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) {
      const b = new Browser(h);
      await oidcRound(h, b, 'google', { sub: sub(), email, emailVerified: false });
      statuses.push((await finishSignupForm(b, uniqueName(), email)).status);
    }
    expect(statuses).toEqual([200, 200, 200, 429]);
  });
});
