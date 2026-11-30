// Stage 6: passkeys through the real routes with a software authenticator (acceptance 1's server-side cases: a replayed and an expired challenge; and
// acceptance 6's second half: a passkey added or removed sends its safety notice). The verifier's own refusals with recorded fixtures: passkey-verify.test.ts.
import { describe, expect, it } from 'vitest';
import { passkeyPublicId } from '../../src/auth/passkeys';
import { housekeepAccounts } from '../../src/auth/housekeeping';
import { SoftwareAuthenticator, type Wrong } from '../fakes/software-authenticator';
import { Browser, all, harness, one, signUp } from './auth-helpers';
import { addPasskey, beginRegister, beginSignIn, csrfOf, passkeySignIn, sendAssertion, sendRegistration } from './passkey-helpers';

const REFUSED = 'That sign-in could not be completed. Start again from the sign-in page.';
const accountId = async (username: string): Promise<number> => (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!.id;
const passkeys = (id: number) => all<Record<string, unknown>>('SELECT * FROM passkeys WHERE account_id = ?', id);
const sessionsOf = async (id: number): Promise<number> => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE account_id = ?', id))!.n;
const refusals = (h: ReturnType<typeof harness>, event: string): unknown[] => h.f.log.lines.map((l) => JSON.parse(l) as { event: string; reason?: string }).filter((r) => r.event === event).map((r) => r.reason);

describe('registration', () => {
  it('asks for a discoverable credential with user verification, ES256 or EdDSA, no attestation, and a random user handle that names nobody', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const options = await beginRegister(b);
    expect(options).toMatchObject({
      rp: { id: 'seeds.test', name: 'Tomato seeds' },
      user: { name: username, displayName: username },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }],
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
      excludeCredentials: [],
      timeout: 300_000,
    });
    const handle = options.user.id;
    expect(handle).toMatch(/^[A-Za-z0-9_-]{86}$/); // 64 random bytes
    expect(atob(handle.replaceAll('-', '+').replaceAll('_', '/') + '==')).not.toContain(username);
    // the same handle next time; the challenge is new, stored only as a hash
    const again = await beginRegister(b);
    expect(again.user.id).toBe(handle);
    expect(again.challenge).not.toBe(options.challenge);
    const rows = await all('SELECT * FROM webauthn_challenges WHERE account_id = ?', await accountId(username));
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(options.challenge);
  });

  it.each([[-7, 'ES256'], [-8, 'EdDSA']] as const)('stores only the public key, the credential id, the counter and the transports (S3), and sends the safety notice [%s %s]', async (alg, _name) => {
    const h = harness();
    const { b, username, email } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth, { alg, label: 'My <phone>' });
    const [row] = await passkeys(await accountId(username));
    expect(Object.keys(row!).sort()).toEqual(['account_id', 'created_at', 'credential_id', 'id', 'label', 'last_used_at', 'public_key', 'sign_count', 'transports']);
    expect(row).toMatchObject({ label: 'My <phone>', sign_count: 0, transports: 'hybrid,internal', last_used_at: null });
    await h.drainMail();
    const mail = h.f.mailer.to(email).at(-1)!;
    expect(mail.subject).toBe('A passkey was added to your account');
    expect(mail.text).toContain('My <phone>');
    expect(mail.html).toContain('My &lt;phone&gt;');
    const audit = await all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action IN ('passkey.added', 'notice.sent') AND target = ?", `account:${await accountId(username)}`);
    expect(audit.map((a) => a.action)).toContain('passkey.added');
    const page = await (await b.get('/account')).text();
    expect(page).toContain('My &lt;phone&gt;');
    expect(page).not.toContain('My <phone>');
  });

  it('a registration challenge works once, expires, and belongs to the account AND the session that asked', async () => {
    const h = harness();
    const owner = await signUp(h);
    const other = await signUp(h);
    const auth = new SoftwareAuthenticator();
    // once
    let options = await beginRegister(owner.b);
    const response = await auth.create(options);
    expect((await sendRegistration(owner.b, response)).status).toBe(303);
    const replay = await sendRegistration(owner.b, response);
    expect(replay.status).toBe(400);
    expect(await replay.text()).toContain('could not be added');
    // another account's session cannot answer it, and the attempt uses it up
    options = await beginRegister(owner.b);
    const stolen = await auth.create(options);
    expect((await sendRegistration(other.b, stolen)).status).toBe(400);
    expect((await sendRegistration(owner.b, stolen)).status).toBe(400);
    // another session of the same account cannot either
    const second = new Browser(h);
    const csrf = await second.csrf('/signin/recovery');
    expect((await second.postForm('/signin/recovery', { csrf, code: owner.codes[0]! })).status).toBe(303);
    options = await beginRegister(owner.b);
    expect((await sendRegistration(second, await auth.create(options))).status).toBe(400);
    // expired
    options = await beginRegister(owner.b);
    const late = await auth.create(options);
    h.f.clock.advanceSeconds(301);
    expect((await sendRegistration(owner.b, late)).status).toBe(400);
    expect(await passkeys(await accountId(owner.username))).toHaveLength(1);
    expect(await passkeys(await accountId(other.username))).toHaveLength(0);
    expect(refusals(h, 'passkey.register_refused')).toEqual(['challenge', 'challenge', 'challenge', 'challenge', 'challenge']);
  });

  it.each<[string, Wrong, string]>([
    ['wrong origin', { origin: 'https://seeds.test.evil.example' }, 'origin'],
    ['wrong RP ID', { rpId: 'evil.example' }, 'rp_id'],
    ['no user verification', { flags: 0x01 }, 'user_verification'],
    ['an attestation', { fmt: 'packed' }, 'attestation'],
    ['a made-up challenge', { challenge: 'A'.repeat(43) }, 'challenge'],
  ])('refuses a registration with %s and writes nothing', async (_name, wrong, reason) => {
    const h = harness();
    const { b, username, email } = await signUp(h);
    await h.drainMail();
    const mails = h.f.mailer.to(email).length;
    const options = await beginRegister(b);
    const res = await sendRegistration(b, await new SoftwareAuthenticator().create(options, -7, wrong));
    expect(res.status).toBe(400);
    expect(refusals(h, 'passkey.register_refused')).toEqual([reason]);
    expect(await passkeys(await accountId(username))).toHaveLength(0);
    await h.drainMail();
    expect(h.f.mailer.to(email)).toHaveLength(mails);
  });

  it('refuses a credential id that is registered already, to this account or another (7.1 step 22)', async () => {
    const h = harness();
    const a = await signUp(h);
    const b = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(a.b, auth);
    for (const who of [a, b]) {
      const options = await beginRegister(who.b);
      expect((await sendRegistration(who.b, await auth.create(options, -7, { reuse: auth.credentials[0]! }))).status).toBe(400);
    }
    expect(refusals(h, 'passkey.register_refused')).toEqual(['duplicate', 'duplicate']);
    expect(await passkeys(await accountId(b.username))).toHaveLength(0);
  });

  it('needs a recent sign-in to start (a stolen old session cannot add the thief\'s passkey)', async () => {
    const h = harness();
    const { b } = await signUp(h);
    h.f.clock.advanceSeconds(601);
    const res = await b.postForm('/account/passkeys/new', { csrf: csrfOf(b) });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('recent sign-in');
  });

  it('refuses a name with a control character or too long, and gives an unnamed passkey the default name', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    for (const label of ['a\r\nBcc: x', 'x'.repeat(65)]) {
      const options = await beginRegister(b);
      expect((await sendRegistration(b, await auth.create(options), label)).status).toBe(400);
    }
    await addPasskey(b, auth, { label: '   ' });
    expect((await passkeys(await accountId(username))).map((p) => p.label)).toEqual(['Passkey']);
  });

  it('is bounded: passkeys of an account, open challenges of an account, open challenges in all', async () => {
    const h = harness({ settings: { passkeys_per_account: 2 } });
    const { b, username } = await signUp(h);
    await h.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('passkeys_per_account', '2', 1)").run();
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth);
    await addPasskey(b, auth);
    const full = await b.postForm('/account/passkeys/new', { csrf: csrfOf(b) });
    expect(full.status).toBe(409);
    expect(await full.text()).toContain('as many passkeys as it may');
    expect(await passkeys(await accountId(username))).toHaveLength(2);
    // the trigger holds the count even if the check in code were passed
    await expect(h.env.DB.prepare("INSERT INTO passkeys (account_id, credential_id, public_key, created_at) VALUES (?, 'zz', 'zz', 1)").bind(await accountId(username)).run()).rejects.toThrow(/limit:passkey_limit_reached/);
    await h.env.DB.prepare("DELETE FROM settings WHERE key = 'passkeys_per_account'").run();

    const other = await signUp(harness());
    const h2 = other.b.h;
    for (let i = 0; i < 5; i++) await beginRegister(other.b);
    const sixth = await other.b.postForm('/account/passkeys/new', { csrf: csrfOf(other.b) });
    expect(sixth.status).toBe(429);
    h2.f.clock.advanceSeconds(301);
    // expired challenges no longer count (the session is no longer fresh, so sign in again)
    const again = new Browser(h2);
    const csrf = await again.csrf('/signin/recovery');
    await again.postForm('/signin/recovery', { csrf, code: other.codes[0]! });
    await beginRegister(again);

    await h.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('webauthn_challenges_open_max', '10', 1)").run();
    const now = h.f.clock.nowSeconds();
    for (let i = 0; i < 10; i++) await h.env.DB.prepare("INSERT OR IGNORE INTO webauthn_challenges (challenge_hash, purpose, created_at, expires_at) VALUES (?, 'signin', ?, ?)").bind(`filler${i}`, now, now + 100_000).run().catch(() => undefined);
    const anon = new Browser(h);
    const token = await anon.csrf('/signin');
    const blocked = await anon.postForm('/auth/passkey/options', { csrf: token });
    expect(blocked.status).toBe(503);
    await h.env.DB.prepare("DELETE FROM settings WHERE key = 'webauthn_challenges_open_max'").run();
    await h.env.DB.prepare("DELETE FROM webauthn_challenges WHERE challenge_hash LIKE 'filler%'").run();
  });
});

describe('sign-in with a passkey (acceptance 1)', () => {
  it('names no account, asks for user verification, and signs in to the account of the credential', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth, { alg: -8 });
    const fresh = new Browser(h);
    const options = await beginSignIn(fresh);
    expect(options).toMatchObject({ rpId: 'seeds.test', userVerification: 'required', allowCredentials: [] });
    const res = await sendAssertion(fresh, await auth.get(options));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/account');
    const page = await fresh.get('/account');
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(`<strong>${username}</strong>`);
    const [row] = await passkeys(await accountId(username));
    expect(row).toMatchObject({ sign_count: 1, last_used_at: h.f.clock.nowSeconds() });
    expect(await all("SELECT 1 AS x FROM audit_log WHERE action = 'signin.passkey' AND target = ?", `account:${await accountId(username)}`)).toHaveLength(1);
  });

  it('a replayed challenge is refused, also by another browser, and two uses at one moment make one session', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth);
    const id = await accountId(username);
    const first = new Browser(h);
    const response = await auth.get(await beginSignIn(first));
    expect((await sendAssertion(first, response)).status).toBe(303);
    const thief = new Browser(h);
    await thief.csrf('/signin');
    const replayed = await sendAssertion(thief, response);
    expect(replayed.status).toBe(403);
    expect(await replayed.text()).toContain(REFUSED);
    expect(refusals(h, 'passkey.signin_refused')).toEqual(['challenge']);

    const before = await sessionsOf(id);
    const two = [new Browser(h), new Browser(h)];
    const shared = await auth.get(await beginSignIn(two[0]!));
    await two[1]!.csrf('/signin');
    const answers = await Promise.all(two.map((x) => sendAssertion(x, shared)));
    expect(answers.map((a) => a.status).sort()).toEqual([303, 403]);
    expect(await sessionsOf(id)).toBe(before + 1);
  });

  it('an expired challenge is refused', async () => {
    const h = harness();
    const { b } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth);
    const late = new Browser(h);
    const response = await auth.get(await beginSignIn(late));
    h.f.clock.advanceSeconds(300);
    await late.csrf('/signin');
    expect((await sendAssertion(late, response)).status).toBe(403);
    expect(refusals(h, 'passkey.signin_refused')).toEqual(['challenge']);
  });

  it.each<[string, Wrong, string]>([
    ['a wrong origin', { origin: 'https://evil.example' }, 'origin'],
    ['a wrong RP ID', { rpId: 'evil.example' }, 'rp_id'],
    ['a bad signature', { badSignature: true }, 'signature'],
    ['no user verification', { flags: 0x01 }, 'user_verification'],
    ['no user presence', { flags: 0x04 }, 'user_presence'],
    ['a registration answer type', { type: 'webauthn.create' }, 'refused'],
    ['a challenge the server never gave', { challenge: 'B'.repeat(43) }, 'challenge'],
    ['no user handle', { userHandle: null }, 'user_handle'],
    ['another user handle', { userHandle: 'C'.repeat(86) }, 'user_handle'],
  ])('refuses %s with the one answer, and makes no session', async (_name, wrong, reason) => {
    const h = harness();
    const { b, username } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth);
    const id = await accountId(username);
    const before = await sessionsOf(id);
    const { res, b: tried } = await passkeySignIn(h, auth, wrong);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(REFUSED);
    expect(tried.cookie('__Host-session')).toBeUndefined();
    expect(await sessionsOf(id)).toBe(before);
    expect(refusals(h, 'passkey.signin_refused')).toEqual([reason]);
  });

  it('a counter that does not move forward is refused and not stored; a passkey that never counts keeps working', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth);
    const id = await accountId(username);
    expect((await passkeySignIn(h, auth, { counter: 10 })).res.status).toBe(303);
    for (const counter of [9, 10, 0]) expect((await passkeySignIn(h, auth, { counter })).res.status, String(counter)).toBe(403);
    expect((await passkeys(id))[0]!.sign_count).toBe(10);
    expect(refusals(h, 'passkey.signin_refused')).toEqual(['counter', 'counter', 'counter']);
    expect((await passkeySignIn(h, auth, { counter: 11 })).res.status).toBe(303);

    const synced = new SoftwareAuthenticator('https://seeds.test', false);
    const other = await signUp(h);
    await addPasskey(other.b, synced);
    for (let i = 0; i < 3; i++) expect((await passkeySignIn(h, synced)).res.status).toBe(303);
  });

  it('answers the same for an unknown passkey, a removed one and a suspended account', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth);
    // unknown: a passkey made for this site that the registry never saw
    const stranger = new SoftwareAuthenticator();
    await stranger.create({ rp: { id: 'seeds.test' }, user: { id: 'D'.repeat(86) }, challenge: 'E'.repeat(43) });
    const unknown = await passkeySignIn(h, stranger);
    await h.env.DB.prepare("UPDATE accounts SET status = 'suspended' WHERE username = ?").bind(username).run();
    const suspended = await passkeySignIn(h, auth);
    const bodies = [await unknown.res.text(), await suspended.res.text()].map((t) => t.replace(/nonce="[^"]*"/g, ''));
    expect([unknown.res.status, suspended.res.status]).toEqual([403, 403]);
    expect(bodies[0]).toBe(bodies[1]);
    expect(refusals(h, 'passkey.signin_refused')).toEqual(['unknown_credential', 'account_unavailable']);
  });

  it('logs and tables hold no challenge, signature or user handle of a ceremony', async () => {
    const h = harness();
    const { b } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth);
    const fresh = new Browser(h);
    const options = await beginSignIn(fresh);
    const response = await auth.get(options);
    expect((await sendAssertion(fresh, response)).status).toBe(303);
    const r = JSON.parse(response) as { response: { signature: string; userHandle: string } };
    const logged = h.f.log.lines.join('\n');
    for (const secret of [options.challenge, r.response.signature, r.response.userHandle]) expect(logged).not.toContain(secret);
    const audit = JSON.stringify(await all('SELECT * FROM audit_log'));
    expect(audit).not.toContain(options.challenge);
  });
});

describe('removing a passkey (10.4)', () => {
  it('sends the safety notice, writes the audit row, and the passkey stops working', async () => {
    const h = harness();
    const { b, username, email } = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(b, auth, { label: 'Old key' });
    const publicId = await passkeyPublicId((await passkeys(await accountId(username)))[0]!.credential_id as string);
    const res = await b.postForm('/account/passkeys/remove', { csrf: csrfOf(b), id: publicId });
    expect(res.status).toBe(303);
    expect(await passkeys(await accountId(username))).toHaveLength(0);
    await h.drainMail();
    const mail = h.f.mailer.to(email).at(-1)!;
    expect(mail.subject).toBe('A passkey was removed from your account');
    expect(mail.text).toContain('Old key');
    expect(await all("SELECT 1 AS x FROM audit_log WHERE action = 'passkey.removed' AND target = ?", `account:${await accountId(username)}`)).toHaveLength(1);
    expect((await passkeySignIn(h, auth)).res.status).toBe(403);
  });

  it('is refused for the last way in, without a recent sign-in, and for a passkey of somebody else', async () => {
    const h = harness();
    const owner = await signUp(h);
    const other = await signUp(h);
    const auth = new SoftwareAuthenticator();
    await addPasskey(owner.b, auth);
    const id = await accountId(owner.username);
    const publicId = await passkeyPublicId((await passkeys(id))[0]!.credential_id as string);
    expect((await other.b.postForm('/account/passkeys/remove', { csrf: csrfOf(other.b), id: publicId })).status).toBe(404);
    // no verified address: the passkey is the only method left
    await h.env.DB.prepare('UPDATE accounts SET email_verified_at = NULL WHERE id = ?').bind(id).run();
    const last = await owner.b.postForm('/account/passkeys/remove', { csrf: csrfOf(owner.b), id: publicId });
    expect(last.status).toBe(409);
    expect(await last.text()).toContain('last way to sign in');
    await h.env.DB.prepare('UPDATE accounts SET email_verified_at = 1 WHERE id = ?').bind(id).run();
    h.f.clock.advanceSeconds(601);
    expect((await owner.b.postForm('/account/passkeys/remove', { csrf: csrfOf(owner.b), id: publicId })).status).toBe(403);
    expect(await passkeys(id)).toHaveLength(1);
  });

  it('deleting the account removes passkeys, codes, challenges and the user handle; housekeeping removes expired challenges', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const id = await accountId(username);
    await addPasskey(b, new SoftwareAuthenticator());
    await beginRegister(b);
    expect((await b.postForm('/account/delete', { csrf: csrfOf(b), confirm: username })).status).toBe(200);
    for (const table of ['passkeys', 'recovery_codes', 'webauthn_challenges']) expect(await all(`SELECT 1 AS x FROM ${table} WHERE account_id = ?`, id), table).toEqual([]);
    expect(await one('SELECT webauthn_handle FROM accounts WHERE id = ?', id)).toEqual({ webauthn_handle: null });

    const anon = new Browser(h);
    await beginSignIn(anon);
    h.f.clock.advanceSeconds(301);
    await housekeepAccounts(await h.svc());
    expect(await all('SELECT 1 AS x FROM webauthn_challenges WHERE expires_at <= ?', h.f.clock.nowSeconds())).toEqual([]);
  });
});
