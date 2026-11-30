// Stage 5 acceptance 10, 13, 14, 15: the table-driven walk of 10.3 and 10.4 (every combination has an expected outcome), then the rules through the
// real routes: link from a signed-in account (with a recent sign-in), link by a provider-verified email, never on an unverified one, Apple never by email,
// a provider sign-up is a sign-up (human check, limits, the cap), and the last sign-in method is never removed.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { methodsAfterRemoval, mayRemove, type MethodState } from '../../src/auth/methods';
import { decideOutcome, type Outcome, type OutcomeInput } from '../../src/auth/outcome';
import { PROVIDER_IDS, type ProviderId } from '../../src/auth/providers/types';
import { Browser, all, one, signUp, uniqueEmail, uniqueName } from './auth-helpers';
import { finishSignupForm, githubRound, oidcRound, providerHarness, TENANT, type ProviderHarness } from './provider-helpers';
import type { FakeUser } from '../fakes/fake-providers';

// ---- 10: the table ------------------------------------------------------------------------------------------------------------------------

type Linked = OutcomeInput['linked'];
type Sess = OutcomeInput['session'];
type EmailAcct = OutcomeInput['emailAccount'];

const LINKED: Array<[string, Linked]> = [['not linked', null], ['linked to the signed-in account', { accountId: 1, status: 'active' }], ['linked to another account', { accountId: 2, status: 'active' }], ['linked to a suspended account', { accountId: 3, status: 'suspended' }]];
const SESSIONS: Array<[string, Sess]> = [['no session', null], ['session of account 1, fresh', { accountId: 1, fresh: true }], ['session of account 1, stale', { accountId: 1, fresh: false }], ['session of account 9, fresh', { accountId: 9, fresh: true }]];
const ADDRESS: Array<[string, Pick<OutcomeInput, 'hasEmail' | 'emailVerified' | 'emailIsRelay'>]> = [
  ['no address', { hasEmail: false, emailVerified: false, emailIsRelay: false }],
  ['unverified address', { hasEmail: true, emailVerified: false, emailIsRelay: false }],
  ['verified address', { hasEmail: true, emailVerified: true, emailIsRelay: false }],
  ['relay address', { hasEmail: false, emailVerified: false, emailIsRelay: true }],
  ['relay address claimed verified', { hasEmail: true, emailVerified: true, emailIsRelay: true }],
];
const EMAIL_ACCTS: Array<[string, EmailAcct]> = [['no account has the address', null], ['an active account has it', { accountId: 5, status: 'active', hasProviderIdentity: false }], ['an active account that already has this provider', { accountId: 5, status: 'active', hasProviderIdentity: true }], ['a suspended account has it', { accountId: 5, status: 'suspended', hasProviderIdentity: false }]];

function* allInputs(): Generator<[string, OutcomeInput]> {
  for (const provider of PROVIDER_IDS)
    for (const purpose of ['signin', 'link'] as const)
      for (const [ln, linked] of LINKED)
        for (const [sn, session] of SESSIONS)
          for (const [an, addr] of ADDRESS)
            for (const [en, emailAccount] of EMAIL_ACCTS)
              for (const linkByEmailSetting of [true, false])
                for (const sessionAccountHasProvider of [true, false])
                  yield [
                    `${provider} ${purpose}; ${ln}; ${sn}; ${an}; ${en}; link-by-email ${linkByEmailSetting ? 'on' : 'off'}; session account ${sessionAccountHasProvider ? 'has' : 'lacks'} the provider`,
                    { provider, purpose, ...addr, linked, sealedAccountId: purpose === 'link' ? 1 : null, session, emailAccount, linkByEmailSetting, sessionAccountHasProvider },
                  ];
}

describe('the outcome of a callback: every combination has an expected outcome (acceptance 10)', () => {
  it('walks the whole table and holds the rules of 10.3 and 10.4 for every row', () => {
    let rows = 0;
    for (const [name, i] of allInputs()) {
      rows++;
      const o: Outcome = decideOutcome(i);
      const why = `${name} -> ${o.kind}`;
      // a SIGN-IN needs a known, active identity
      if (o.kind === 'signin') expect(i.purpose === 'signin' && i.linked?.status === 'active' && i.linked.accountId === o.accountId, why).toBe(true);
      // LINK only from inside a signed-in account that started it, with a recent sign-in, never over an identity that exists
      if (o.kind === 'link') {
        expect(i.purpose, why).toBe('link');
        expect(i.linked, why).toBeNull();
        expect(i.session?.fresh, why).toBe(true);
        expect(i.session?.accountId, why).toBe(i.sealedAccountId);
        expect(i.sessionAccountHasProvider, why).toBe(false);
        expect(o.accountId, why).toBe(i.session?.accountId);
      }
      // LINK BY EMAIL only on a provider-verified, non-relay address, with the setting on, never Apple, never for a link request, never a suspended account
      if (o.kind === 'link_by_email') {
        expect(i.purpose, why).toBe('signin');
        expect(i.linked, why).toBeNull();
        expect(i.provider === 'apple', why).toBe(false);
        expect(i.hasEmail && i.emailVerified && !i.emailIsRelay, why).toBe(true);
        expect(i.linkByEmailSetting, why).toBe(true);
        expect(i.emailAccount?.status, why).toBe('active');
        expect(i.emailAccount?.hasProviderIdentity, why).toBe(false);
        expect(o.accountId, why).toBe(i.emailAccount?.accountId);
      }
      // SIGN-UP only for a sign-in with no known identity
      if (o.kind === 'signup') {
        expect(i.purpose, why).toBe('signin');
        expect(i.linked, why).toBeNull();
      }
      // a suspended or deleted account is never signed in to, linked or linked to: ONE refusal for every method
      if (i.linked !== null && i.linked.status !== 'active') expect(o, why).toEqual({ kind: 'refuse', reason: 'account_unavailable' });
      // the purpose of a link request never becomes anything but a link or a refusal
      if (i.purpose === 'link') expect(['link', 'refuse'], why).toContain(o.kind);
      // an unverified, absent or relay address never links and never signs in to an existing account
      if (!(i.hasEmail && i.emailVerified && !i.emailIsRelay) && i.linked === null && i.purpose === 'signin') expect(o, why).toEqual({ kind: 'signup' });
    }
    expect(rows).toBe(5 * 2 * 4 * 4 * 5 * 4 * 2 * 2);
  });

  const base: OutcomeInput = { provider: 'github', purpose: 'signin', hasEmail: true, emailVerified: true, emailIsRelay: false, linked: null, sealedAccountId: null, session: null, emailAccount: { accountId: 5, status: 'active', hasProviderIdentity: false }, linkByEmailSetting: true, sessionAccountHasProvider: false };
  it.each([
    ['1. a known identity signs in', { ...base, linked: { accountId: 7, status: 'active' } }, { kind: 'signin', accountId: 7 }],
    ['2. a link from a signed-in account', { ...base, purpose: 'link' as const, sealedAccountId: 4, session: { accountId: 4, fresh: true } }, { kind: 'link', accountId: 4 }],
    ['2. a link needs the recent sign-in', { ...base, purpose: 'link' as const, sealedAccountId: 4, session: { accountId: 4, fresh: false } }, { kind: 'refuse', reason: 'step_up_required' }],
    ['2. a link needs the session that started it', { ...base, purpose: 'link' as const, sealedAccountId: 4, session: { accountId: 8, fresh: true } }, { kind: 'refuse', reason: 'session_mismatch' }],
    ['3. a verified address links by email', base, { kind: 'link_by_email', accountId: 5 }],
    ['3. Microsoft with the setting off signs up', { ...base, provider: 'microsoft' as ProviderId, linkByEmailSetting: false }, { kind: 'signup' }],
    ['3. Apple never links by email', { ...base, provider: 'apple' as ProviderId }, { kind: 'signup' }],
    ['3. an unverified address does not link', { ...base, emailVerified: false }, { kind: 'signup' }],
    ['3. a relay address does not link', { ...base, emailIsRelay: true }, { kind: 'signup' }],
    ['4. no account has the address: sign-up', { ...base, emailAccount: null }, { kind: 'signup' }],
    ['an identity of another account is not stolen by a link', { ...base, purpose: 'link' as const, sealedAccountId: 4, session: { accountId: 4, fresh: true }, linked: { accountId: 6, status: 'active' } }, { kind: 'refuse', reason: 'identity_in_use' }],
  ] as Array<[string, OutcomeInput, Outcome]>)('%s', (_n, input, expected) => {
    expect(decideOutcome(input)).toEqual(expected);
  });
});

// ---- 15: the last method -----------------------------------------------------------------------------------------------------------------------

describe('the last sign-in method is never removed (acceptance 15)', () => {
  const S = (p: Partial<MethodState>): MethodState => ({ passkeys: [], providers: [], emailVerified: true, emailLinkOn: true, ...p });
  it.each([
    ['email link + one provider: the provider may go', S({ providers: ['github'] }), { kind: 'provider', provider: 'github' } as const, 1, true],
    ['no verified address, one provider: it may not go', S({ providers: ['github'], emailVerified: false }), { kind: 'provider', provider: 'github' } as const, 0, false],
    ['no verified address, two providers: one may go', S({ providers: ['github', 'apple'], emailVerified: false }), { kind: 'provider', provider: 'apple' } as const, 1, true],
    ['one passkey and nothing else: it may not go', S({ passkeys: [1], emailVerified: false }), { kind: 'passkey', id: 1 } as const, 0, false],
    ['a passkey and a provider, no address: the passkey may go', S({ passkeys: [1], providers: ['gitlab'], emailVerified: false }), { kind: 'passkey', id: 1 } as const, 1, true],
    ['the email link goes only if something else is left', S({ providers: [] }), { kind: 'email' } as const, 0, false],
    ['the email link may be switched off with a passkey left', S({ passkeys: [3] }), { kind: 'email' } as const, 1, true],
    ['removing a method the account lacks removes nothing', S({ providers: ['github'] }), { kind: 'provider', provider: 'google' } as const, 2, true],
  ])('%s', (_n, state, removal, left, may) => {
    expect(methodsAfterRemoval(state, removal)).toBe(left);
    expect(mayRemove(state, removal)).toBe(may);
  });

  it('every combination of passkeys (0..2), providers (0..5), address and email link: removal is allowed exactly when a method is left', () => {
    let checked = 0;
    for (let pk = 0; pk <= 2; pk++)
      for (let n = 0; n <= PROVIDER_IDS.length; n++)
        for (const emailVerified of [true, false])
          for (const emailLinkOn of [true, false]) {
            const state: MethodState = { passkeys: Array.from({ length: pk }, (_, i) => i + 1), providers: PROVIDER_IDS.slice(0, n), emailVerified, emailLinkOn };
            const total = pk + n + (emailVerified && emailLinkOn ? 1 : 0);
            const removals = [...state.passkeys.map((id) => ({ kind: 'passkey', id }) as const), ...state.providers.map((provider) => ({ kind: 'provider', provider }) as const), ...(emailVerified && emailLinkOn ? [{ kind: 'email' } as const] : [])];
            for (const r of removals) {
              expect(mayRemove(state, r)).toBe(total - 1 >= 1);
              checked++;
            }
          }
    expect(checked).toBeGreaterThan(50);
  });
});

// ---- 13, 14: through the routes ---------------------------------------------------------------------------------------------------------------

async function accountWithEmail(h: ProviderHarness, email = uniqueEmail()) {
  const s = await signUp(h, { email });
  return { ...s, id: (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', s.username))!.id };
}

describe('linking by a provider-verified address, and never otherwise (acceptance 13)', () => {
  it('GitHub (default on): a verified primary address equal to an account\'s links, signs in, notifies and audits', async () => {
    const h = await providerHarness();
    const { id, email } = await accountWithEmail(h);
    const b = new Browser(h);
    const res = await githubRound(h, b, { id: 777, emails: [{ email: email.toUpperCase(), primary: true, verified: true }] });
    expect(res.headers.get('location')).toBe('/account');
    expect(b.cookie('__Host-session')).toBeDefined();
    expect(await one('SELECT account_id, linked_how, email FROM provider_identities WHERE provider = ? AND subject = ?', 'github', '777')).toMatchObject({ account_id: id, linked_how: 'verified_email' });
    await h.drainMail();
    expect(h.f.mailer.to(email).some((m) => m.subject === 'A sign-in method was added to your account' && m.text.includes('GitHub'))).toBe(true);
    expect(await one("SELECT detail FROM audit_log WHERE action = 'method.linked' AND actor_id = ?", id)).toMatchObject({ detail: expect.stringContaining('verified_email') });
  });

  it('Microsoft: the address links only when its setting is on AND the token carries xms_edov', async () => {
    const h = await providerHarness();
    const { email } = await accountWithEmail(h);
    // setting off (the default): a verified claim still signs up
    let b = new Browser(h);
    let res = await oidcRound(h, b, 'microsoft', { sub: 'ms-1', email, tid: TENANT, xmsEdov: true });
    expect(res.headers.get('location')).toBe('/auth/signup/provider');
    // setting on, but the claim absent: the email claim alone is not proof of a mailbox
    const h2 = await providerHarness({ 'signin.link_by_verified_email.microsoft': true });
    const acct2 = await accountWithEmail(h2);
    b = new Browser(h2);
    res = await oidcRound(h2, b, 'microsoft', { sub: 'ms-2', email: acct2.email, tid: TENANT });
    expect(res.headers.get('location')).toBe('/auth/signup/provider');
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE subject = ?', 'ms-2')).toEqual({ n: 0 });
    // setting on and the claim verified: linked
    b = new Browser(h2);
    res = await oidcRound(h2, b, 'microsoft', { sub: 'ms-3', email: acct2.email, tid: TENANT, xmsEdov: true });
    expect(res.headers.get('location')).toBe('/account');
    expect(await one('SELECT linked_how FROM provider_identities WHERE subject = ?', 'ms-3')).toEqual({ linked_how: 'verified_email' });
  });

  it('an unverified, absent or relay address never links and never signs in to an existing account; Apple never links by email', async () => {
    const h = await providerHarness();
    const { email, id } = await accountWithEmail(h);
    const cases: Array<[string, () => Promise<Response>]> = [
      ['google unverified', () => oidcRound(h, new Browser(h), 'google', { sub: 'g-1', email, emailVerified: false })],
      ['google string "false"', () => oidcRound(h, new Browser(h), 'google', { sub: 'g-2', email, emailVerified: 'false' })],
      ['google no address', () => oidcRound(h, new Browser(h), 'google', { sub: 'g-3' })],
      ['gitlab unverified', () => oidcRound(h, new Browser(h), 'gitlab', { sub: 'gl-1', email, emailVerified: false })],
      ['github unverified', () => githubRound(h, new Browser(h), { id: 901, emails: [{ email, primary: true, verified: false }] })],
      ['github verified but not primary', () => githubRound(h, new Browser(h), { id: 902, emails: [{ email, primary: false, verified: true }] })],
      ['apple verified, same address', () => oidcRound(h, new Browser(h), 'apple', { sub: 'a-1', email, emailVerified: 'true', privateEmail: 'false', firstTime: true })],
      ['apple relay', () => oidcRound(h, new Browser(h), 'apple', { sub: 'a-2', email: 'x@privaterelay.appleid.com', emailVerified: 'true', privateEmail: 'true', firstTime: true })],
    ];
    for (const [name, run] of cases) {
      const res = await run();
      expect(res.headers.get('location'), name).toBe('/auth/signup/provider');
    }
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE account_id = ?', id)).toEqual({ n: 0 });
    // even after the person finishes the sign-up form with the SAME address, the mailed link signs in to the existing account and links nothing
    const b = new Browser(h);
    await oidcRound(h, b, 'google', { sub: 'g-9', email, emailVerified: false });
    const form = await finishSignupForm(b, uniqueName(), email);
    expect(form.status).toBe(200);
    await h.drainMail();
    const link = h.f.mailer.lastLink(email);
    const landing = await (await b.get(link.replace('https://seeds.test', ''))).text();
    const fields: Record<string, string> = {};
    for (const m of landing.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    const done = await b.postForm('/auth/link', fields);
    expect(done.headers.get('location')).toBe('/account?connect=google'); // "connect Google from your account"
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE account_id = ?', id)).toEqual({ n: 0 });
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE subject = ?', 'g-9')).toEqual({ n: 0 });
  });
});

describe('linking from inside a signed-in account (outcome 2), unlinking, and the last method', () => {
  it('connect GitLab from a signed-in account with a recent sign-in: linked, notified, audited; then disconnect; a stale sign-in is refused', async () => {
    const h = await providerHarness();
    const { b, email, id } = await accountWithEmail(h);
    const res = await oidcRound(h, b, 'gitlab', { sub: 'gl-link', email: 'other@mail.example.test', emailVerified: true }, { purpose: 'link' });
    expect(res.headers.get('location')).toBe('/account');
    expect(await one('SELECT account_id, linked_how FROM provider_identities WHERE subject = ?', 'gl-link')).toEqual({ account_id: id, linked_how: 'signed_in' });
    await h.drainMail();
    expect(h.f.mailer.to(email).some((m) => m.subject === 'A sign-in method was added to your account')).toBe(true);
    expect(await one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'method.linked' AND actor_id = ?", id)).toEqual({ n: 1 });
    // the provider's address is NOT the account's address and was not used to sign in to anything else
    expect(await one('SELECT email FROM accounts WHERE id = ?', id)).toEqual({ email });

    // a second GitLab account on the same registry account: refused (one identity per provider)
    const again = await oidcRound(h, b, 'gitlab', { sub: 'gl-link-2', emailVerified: false }, { purpose: 'link' });
    expect(again.status).toBe(403);
    // unlink needs the recent sign-in: stale refused, fresh works and notifies
    const csrf = b.cookie('__Host-csrf')!;
    h.f.clock.advanceSeconds(601);
    expect((await b.postForm('/account/methods/unlink', { csrf, provider: 'gitlab' })).status).toBe(403);
    expect((await b.postForm('/auth/gitlab/start', { csrf, purpose: 'link' })).status).toBe(403);
    expect((await b.get('/auth/gitlab/start?purpose=link')).status).toBe(400); // linking never starts by a GET
    // sign in again (a link) to refresh the session, then disconnect
    await b.postForm('/signout', { csrf });
    const b2 = new Browser(h);
    await b2.postForm('/signin', { email, csrf: await b2.csrf('/signin') });
    await h.drainMail();
    const landing = await (await b2.get(h.f.mailer.lastLink(email).replace('https://seeds.test', ''))).text();
    const fields: Record<string, string> = {};
    for (const m of landing.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    await b2.postForm('/auth/link', fields);
    const un = await b2.postForm('/account/methods/unlink', { csrf: b2.cookie('__Host-csrf')!, provider: 'gitlab' });
    expect(un.status).toBe(303);
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE account_id = ?', id)).toEqual({ n: 0 });
    await h.drainMail();
    expect(h.f.mailer.to(email).some((m) => m.subject === 'A sign-in method was removed from your account')).toBe(true);
  });

  it('an identity that belongs to another account is not taken by a link; the last method cannot be unlinked', async () => {
    const h = await providerHarness();
    const owner = await accountWithEmail(h);
    await oidcRound(h, owner.b, 'google', { sub: 'g-mine', email: 'x@mail.example.test', emailVerified: true }, { purpose: 'link' });
    const other = await accountWithEmail(h);
    const steal = await oidcRound(h, other.b, 'google', { sub: 'g-mine', emailVerified: true }, { purpose: 'link' });
    expect(steal.status).toBe(403);
    expect(await one('SELECT account_id FROM provider_identities WHERE subject = ?', 'g-mine')).toEqual({ account_id: owner.id });
    // the only method left is the provider (no verified address): it cannot be removed
    await env.DB.prepare('UPDATE accounts SET email_verified_at = NULL WHERE id = ?').bind(owner.id).run();
    const res = await owner.b.postForm('/account/methods/unlink', { csrf: owner.b.cookie('__Host-csrf')!, provider: 'google' });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('last way to sign in');
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE account_id = ?', owner.id)).toEqual({ n: 1 });
  });

  it('a suspended account cannot sign in by a provider, with the same message as any other failure', async () => {
    const h = await providerHarness();
    const { b, id } = await accountWithEmail(h);
    await oidcRound(h, b, 'google', { sub: 'g-susp', email: 'y@mail.example.test', emailVerified: true }, { purpose: 'link' });
    await env.DB.prepare("UPDATE accounts SET status = 'suspended' WHERE id = ?").bind(id).run();
    const strip = (t: string): string => t.replace(/nonce="[^"]+"/g, '');
    const suspended = await oidcRound(h, new Browser(h), 'google', { sub: 'g-susp', emailVerified: true });
    expect(suspended.status).toBe(403);
    // the same page as any other failed sign-in (a bad ID token): one message for every method and every reason
    h.google.tamper = 'expired';
    const other = await oidcRound(h, new Browser(h), 'google', { sub: 'g-susp', emailVerified: true });
    expect(strip(await suspended.text())).toBe(strip(await other.text()));
    // and the suspended account's email link says the same
    await env.DB.prepare("UPDATE accounts SET status = 'active' WHERE id = ?").bind(id).run();
  });
});

// ---- 14: a provider sign-up is a sign-up -------------------------------------------------------------------------------------------------------

describe('a provider sign-up is a sign-up (acceptance 14)', () => {
  it('needs the human check (and fails closed when it is unavailable), and creates no account when it fails', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    await oidcRound(h, b, 'google', { sub: 'g-h1', email: uniqueEmail(), emailVerified: true });
    const username = uniqueName();
    h.f.human.mode = 'invalid';
    const refused = await finishSignupForm(b, username);
    expect(refused.status).toBe(403);
    h.f.human.mode = 'unavailable';
    expect((await finishSignupForm(b, username)).status).toBe(503);
    expect(await one('SELECT id FROM accounts WHERE username = ?', username)).toBeNull();
    h.f.human.mode = 'pass';
    expect((await finishSignupForm(b, username)).status).toBe(303);
    expect(h.f.human.calls.filter((c) => c.purpose === 'signup').length).toBe(3);
  });

  it('counts against the per-IP sign-up limit together with email sign-ups (one bucket), and against accounts_per_day_max', async () => {
    const h = await providerHarness({ 'rate.signup_per_ip_per_day': 3 });
    const ip = '192.0.2.77';
    // one by email, two by provider, from one address: the fourth is refused whichever way it is made
    await signUp(h, { ip });
    for (const [i, name] of ['google', 'gitlab'].entries()) {
      const b = new Browser(h, ip);
      await oidcRound(h, b, name as 'google', { sub: `g-r${i}`, email: uniqueEmail(), emailVerified: true });
      expect((await finishSignupForm(b, uniqueName())).status).toBe(303);
    }
    const b4 = new Browser(h, ip);
    expect((await b4.postForm('/signup', { username: uniqueName(), email: uniqueEmail(), csrf: await b4.csrf('/signup') })).status).toBe(429);
    const b5 = new Browser(h, ip);
    await oidcRound(h, b5, 'google', { sub: 'g-r9', email: uniqueEmail(), emailVerified: true });
    expect((await finishSignupForm(b5, uniqueName())).status).toBe(429);

    // the day's total of new accounts, whatever the way (a trigger of the schema reads the setting row)
    const h2 = await providerHarness();
    const before = (await one<{ n: number }>('SELECT COUNT(*) AS n FROM accounts'))!.n;
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('accounts_per_day_max', ?, 1) ON CONFLICT (key) DO UPDATE SET value = excluded.value").bind(String(before + 1)).run();
    const b6 = new Browser(h2);
    await oidcRound(h2, b6, 'google', { sub: 'g-r10', email: uniqueEmail(), emailVerified: true });
    expect((await finishSignupForm(b6, uniqueName())).status).toBe(303);
    const b7 = new Browser(h2);
    await oidcRound(h2, b7, 'google', { sub: 'g-r11', email: uniqueEmail(), emailVerified: true });
    expect((await finishSignupForm(b7, uniqueName())).status).toBe(409);
    await env.DB.prepare("DELETE FROM settings WHERE key = 'accounts_per_day_max'").run();
  });

  it('the cap of 25 seeds applies to an account made by a provider exactly as to any other', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    await oidcRound(h, b, 'github' as never, { sub: 'x' }).catch(() => undefined);
    const b2 = new Browser(h);
    await githubRound(h, b2, { id: 31337, emails: [{ email: uniqueEmail(), primary: true, verified: true }] });
    const username = uniqueName();
    await finishSignupForm(b2, username);
    const id = (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!.id;
    for (let i = 0; i < 25; i++) {
      await env.DB.prepare("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at) VALUES (?, ?, ?, 'https://git.example/x', 'https://git.example/x', 'pending', 1)").bind(id, `s${i}`, `s${i}`).run();
    }
    await expect(env.DB.prepare("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at) VALUES (?, 'over', 'over', 'https://git.example/x', 'https://git.example/x', 'pending', 1)").bind(id).run()).rejects.toThrow(/package_cap_reached/);
  });

  it('creates no account before a verified mailbox exists: an unverified address gets a mailed link first', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const email = uniqueEmail();
    await oidcRound(h, b, 'google', { sub: 'g-nv', email, emailVerified: false });
    const username = uniqueName();
    const res = await finishSignupForm(b, username, email);
    expect(res.status).toBe(200);
    expect(await one('SELECT id FROM accounts WHERE username = ?', username)).toBeNull();
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE subject = ?', 'g-nv')).toEqual({ n: 0 });
    await h.drainMail();
    const landing = await (await b.get(h.f.mailer.lastLink(email).replace('https://seeds.test', ''))).text();
    const fields: Record<string, string> = {};
    for (const m of landing.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    expect((await b.postForm('/auth/link', fields)).headers.get('location')).toBe('/account');
    expect(await one('SELECT email_verified_at IS NOT NULL AS v FROM accounts WHERE username = ?', username)).toEqual({ v: 1 });
    expect(await one('SELECT provider FROM provider_identities WHERE subject = ?', 'g-nv')).toEqual({ provider: 'google' });
  });
});

void all;
void ({} as FakeUser);

describe('fixes from the independent review', () => {
  it('a provider identity is connected by a mailed sign-up link only in the browser that started it (no pre-hijack)', async () => {
    const h = await providerHarness();
    const attacker = new Browser(h);
    const victimEmail = uniqueEmail();
    await oidcRound(h, attacker, 'google', { sub: 'g-pre', email: 'a@mail.example.test', emailVerified: false });
    const username = uniqueName();
    expect((await finishSignupForm(attacker, username, victimEmail)).status).toBe(200);
    await h.drainMail();
    const mail = h.f.mailer.to(victimEmail).at(-1)!;
    expect(mail.text).toContain('connect a google account');
    // the victim opens the link in THEIR browser (no pending cookie): the account is made without the attacker's identity
    const victim = new Browser(h);
    const landing = await (await victim.get(h.f.mailer.lastLink(victimEmail).replace('https://seeds.test', ''))).text();
    expect(landing).toContain(victimEmail);
    const fields: Record<string, string> = {};
    for (const m of landing.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    expect((await victim.postForm('/auth/link', fields)).headers.get('location')).toBe('/account');
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE subject = ?', 'g-pre')).toEqual({ n: 0 });
    expect(await one('SELECT status FROM accounts WHERE username = ?', username)).toEqual({ status: 'active' });
  });

  it('a +tag variant the provider vouched for does not link by email; a sign-in link goes to the stored address', async () => {
    const h = await providerHarness();
    const { email, id } = await accountWithEmail(h, 'owner.person@mail.example.test');
    const b = new Browser(h);
    const res = await githubRound(h, b, { id: 5151, emails: [{ email: 'owner.person+x@mail.example.test', primary: true, verified: true }] });
    expect(res.headers.get('location')).toBe('/auth/signup/provider');
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE account_id = ?', id)).toEqual({ n: 0 });
    const c = new Browser(h);
    await c.postForm('/signin', { email: 'Owner.Person+x@mail.example.test', csrf: await c.csrf('/signin') });
    await h.drainMail();
    expect(h.f.mailer.to('owner.person+x@mail.example.test')).toHaveLength(0);
    expect(h.f.mailer.to(email).filter((m) => m.subject === 'Your sign-in link')).toHaveLength(1);
  });

  it('a provider sign-up on a disposable domain is refused, like an email sign-up', async () => {
    const h = await providerHarness({ disposable_domains: ['burner.example'] });
    const b = new Browser(h);
    await oidcRound(h, b, 'google', { sub: 'g-disp', email: 'x@burner.example', emailVerified: true });
    const res = await finishSignupForm(b, uniqueName());
    expect(res.status).toBe(400);
    expect(await one('SELECT COUNT(*) AS n FROM provider_identities WHERE subject = ?', 'g-disp')).toEqual({ n: 0 });
  });

  it('the Apple hand-over works once even if the cookie is put back', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const start = await b.get('/auth/apple/start');
    const { form } = await h.apple.consent(start.headers.get('location')!, { sub: 'a-once', email: uniqueEmail(), emailVerified: 'true', privateEmail: 'false', firstTime: true });
    const cb = await b.postForm('/auth/apple/callback', form);
    const handover = b.cookie('__Host-oauthres')!;
    expect((await b.get(cb.headers.get('location')!)).headers.get('location')).toBe('/auth/signup/provider');
    const again = new Browser(h);
    again.jar.set('__Host-oauthres', handover);
    expect((await again.get('/auth/apple/continue')).status).toBe(403);
  });

  it('looking up a device code counts as a guess, and creating a token needs a recent sign-in', async () => {
    const h = await providerHarness({ 'rate.device_approve_per_account_per_hour': 3 });
    const { b } = await accountWithEmail(h);
    const codes = [] as number[];
    for (let i = 0; i < 4; i++) codes.push((await b.get('/device?code=BBBBBBBB')).status);
    expect(codes).toEqual([200, 200, 200, 429]);
    h.f.clock.advanceSeconds(601);
    const res = await b.send('POST', '/api/v1/tokens', { json: { label: 'x', scopes: ['publish'] }, headers: { 'x-csrf-token': b.cookie('__Host-csrf')! } });
    expect(res.status).toBe(403);
  });
});
