import { describe, expect, it } from 'vitest';
import { housekeepAccounts } from '../../src/auth/housekeeping';
import { cancelReviewerRecovery, completeReviewerRecovery, startReviewerRecovery } from '../../src/auth/reviewer-recovery';
import { authenticateBearer } from '../../src/auth/tokens';
import { sessionStillThere, guardFailure } from '../../src/db/guard';
import { credentialHash } from '../../src/auth/credentials';
import { readSession } from '../../src/auth/session';
import { Browser, all, harness, one, signUp, uniqueEmail, type Harness } from './auth-helpers';
import { addPasskey, csrfOf } from './passkey-helpers';
import { SoftwareAuthenticator } from '../fakes/software-authenticator';

const DAY = 86_400;
const review = { id: 32, reason: 'repository control verified' };

async function recoverable(h: Harness) {
  const account = await signUp(h);
  const row = (await one<{ id: number; pin: string; email_hash: string }>('SELECT id, pin, email_hash FROM accounts WHERE username = ?', account.username))!;
  return { ...account, ...row };
}

async function confirm(h: Harness, email: string) {
  await h.drainMail();
  const link = new URL(h.f.mailer.lastLink(email));
  const browser = new Browser(h);
  const csrf = await browser.csrf(link.pathname + link.search);
  return { browser, csrf, path: link.pathname, token: link.searchParams.get('t')! };
}

async function signInByEmail(h: Harness, email: string): Promise<Response> {
  const browser = new Browser(h);
  expect((await browser.postForm('/signin', { csrf: await browser.csrf('/signin'), email })).status).toBe(200);
  const link = await confirm(h, email);
  const url = new URL(h.f.mailer.lastLink(email));
  expect((await link.browser.postForm(link.path, { csrf: link.csrf, t: link.token, p: url.searchParams.get('p')! })).status).toBe(303);
  return link.browser.get('/account');
}

describe('reviewer-started recovery', () => {
  it('requires mailbox proof and 14 days, then changes the pin, revokes credentials and tells the old address', async () => {
    const h = harness();
    const { b, id, username, email, pin, email_hash, codes } = await recoverable(h);
    await addPasskey(b, new SoftwareAuthenticator());
    const tokenResponse = await b.send('POST', '/api/v1/tokens', { json: { label: 'test', scopes: ['read-account'] }, headers: { 'x-csrf-token': csrfOf(b) } });
    expect(tokenResponse.status).toBe(201);
    const { token: apiToken } = await tokenResponse.json<{ token: string }>();
    const db = h.env.DB;
    const now = h.f.clock.nowSeconds();
    await db.batch([
      db.prepare("INSERT INTO provider_identities (account_id, provider, subject, linked_at, linked_how) VALUES (?, 'github', 'recovery-fixture', ?, 'signed_in')").bind(id, now),
      db.prepare("INSERT INTO device_codes (device_hash, user_code_hash, scopes, account_id, status, expires_at, interval_s, created_at) VALUES ('device-fixture', 'user-fixture', '[]', ?, 'approved', ?, 5, ?)").bind(id, now + 15 * DAY, now),
    ]);
    const oldSession = await readSession(await h.svc(), new Request('https://seeds.test/account', { headers: { cookie: `__Host-session=${b.cookie('__Host-session')}` } }));
    expect(oldSession).not.toBeNull();
    const replacement = uniqueEmail();
    expect(await startReviewerRecovery(await h.svc(), review, id, { kind: 'transfer', newAddress: replacement })).toBe(now + 14 * DAY);
    const proof = await confirm(h, replacement);
    expect(h.f.mailer.to(email).at(-1)?.text).toContain('cancel the recovery');
    expect(h.f.mailer.to(email).at(-1)?.text).toContain(new Date((now + 14 * DAY) * 1000).toISOString().slice(0, 10));
    const pending = (await one<{ link_hash: string }>('SELECT link_hash FROM recoveries WHERE account_id = ?', id))!;
    expect(pending.link_hash).toBe(await credentialHash(proof.token));
    expect(JSON.stringify(await all('SELECT * FROM recoveries'))).not.toContain(replacement);
    expect(JSON.stringify(await all('SELECT * FROM outbox_mail'))).not.toContain(proof.token);
    expect(await completeReviewerRecovery(await h.svc(), review, id)).toBe('not_due');
    expect((await proof.browser.postForm(proof.path, { t: proof.token })).status).toBe(403);
    expect((await proof.browser.postForm(proof.path, { csrf: proof.csrf, t: proof.token })).status).toBe(200);
    expect(proof.browser.cookie('__Host-session')).toBeUndefined();
    expect((await proof.browser.postForm(proof.path, { csrf: proof.csrf, t: proof.token })).status).toBe(410);

    h.f.clock.advanceSeconds(14 * DAY - 1);
    expect(await completeReviewerRecovery(await h.svc(), review, id)).toBe('not_due');
    await b.postForm('/signin', { csrf: csrfOf(b), email });
    expect((await one('SELECT id FROM login_links WHERE email_hash = ? AND used_at IS NULL', email_hash))?.id).toBeDefined();
    const oldLinkMailer = h.f.mailer.to(email).length;
    // Use a fresh session acquired from a recovery code to request a pending address change.
    const changing = new Browser(h);
    expect((await changing.postForm('/signin/recovery', { csrf: await changing.csrf('/signin/recovery'), code: codes[0]! })).status).toBe(303);
    expect((await changing.postForm('/account/email', { csrf: csrfOf(changing), email: uniqueEmail() })).status).toBe(200);
    expect(await one('SELECT id FROM email_changes WHERE account_id = ?', id)).not.toBeNull();

    h.f.clock.advanceSeconds(1);
    const services = await Promise.all([h.svc(), h.svc()]);
    const results = await Promise.all(services.map((svc) => completeReviewerRecovery(svc, review, id)));
    expect(results.sort()).toEqual(['completed', 'not_due']);
    const updated = await one<{ email: string; pin: string; recovered_at: number; webauthn_handle: string | null }>('SELECT email, pin, recovered_at, webauthn_handle FROM accounts WHERE id = ?', id);
    expect(updated).toMatchObject({ email: replacement, recovered_at: now + 14 * DAY, webauthn_handle: null });
    expect(updated?.pin).not.toBe(pin);
    expect(await one('SELECT dirty FROM index_state WHERE id = 1')).toEqual({ dirty: 1 });
    for (const table of ['passkeys', 'provider_identities', 'sessions', 'api_tokens', 'recovery_codes', 'device_codes', 'email_changes', 'recoveries'] as const) {
      expect(await all(`SELECT id FROM ${table} WHERE account_id = ?`, id), table).toEqual([]);
    }
    expect(await all('SELECT id FROM login_links WHERE email_hash = ?', email_hash)).toEqual([]);
    expect(await all("SELECT id FROM outbox_mail WHERE account_id = ? AND template IN ('login_link', 'email_change_link', 'reviewer_recovery_link')", id)).toEqual([]);
    expect((await b.get('/account')).headers.get('location')).toBe('/signin');
    expect(await authenticateBearer(await h.svc(), new Request('https://seeds.test/api/v1/x', { headers: { authorization: `Bearer ${apiToken}` } })).catch(() => null)).toBeNull();
    await h.drainMail();
    expect(h.f.mailer.to(email).length).toBeGreaterThan(oldLinkMailer);
    expect(h.f.mailer.to(email).at(-1)?.text).toContain('sign-in methods were reset');
    expect(JSON.stringify(await all("SELECT action, detail FROM audit_log WHERE action LIKE 'recovery.%'"))).not.toContain(replacement);
    expect(await all("SELECT actor_id, detail FROM audit_log WHERE action = 'recovery.completed' AND target = ?", `account:${id}`))
      .toEqual([{ actor_id: review.id, detail: JSON.stringify({ pin_changed: true, mailbox_changed: true, reason: review.reason }) }]);

    expect(await (await signInByEmail(h, replacement)).text()).toContain(username);

    // A revoked session must also fail a batch guard if SQLite reuses its numeric row id.
    const old = oldSession!;
    await db.prepare('UPDATE sessions SET id = ? WHERE account_id = ?').bind(old.sessionId, id).run();
    expect(await db.batch([sessionStillThere(db, old)]).then(() => null, guardFailure)).toBe('session');
  });

  it('keeps the same holder’s pin and credentials, and still records and notifies completion', async () => {
    const h = harness({ settings: { reviewer_recovery_delay_days: 2 } });
    const { b, id, email, pin } = await recoverable(h);
    await startReviewerRecovery(await h.svc(), review, id, { kind: 'same_holder' });
    h.f.clock.advanceSeconds(2 * DAY);
    expect(await completeReviewerRecovery(await h.svc(), review, id)).toBe('completed');
    expect(await one('SELECT pin, recovered_at FROM accounts WHERE id = ?', id)).toEqual({ pin, recovered_at: h.f.clock.nowSeconds() });
    expect((await b.get('/account')).status).toBe(200);
    expect(await all('SELECT id FROM recovery_codes WHERE account_id = ?', id)).toHaveLength(10);
    await h.drainMail();
    expect(h.f.mailer.to(email).at(-1)?.text).toContain('sign-in methods still work');
  });

  it('restores access to the same holder at a proved replacement mailbox and preserves the pin', async () => {
    const h = harness();
    const { b, id, pin, username } = await recoverable(h);
    const newAddress = uniqueEmail();
    await startReviewerRecovery(await h.svc(), review, id, { kind: 'same_holder', newAddress });
    const proof = await confirm(h, newAddress);
    expect((await proof.browser.postForm(proof.path, { csrf: proof.csrf, t: proof.token })).status).toBe(200);
    h.f.clock.advanceSeconds(14 * DAY);
    expect(await completeReviewerRecovery(await h.svc(), review, id)).toBe('completed');
    expect(await one('SELECT pin, email FROM accounts WHERE id = ?', id)).toEqual({ pin, email: newAddress });
    expect(await all('SELECT id FROM recovery_codes WHERE account_id = ?', id)).toEqual([]);
    expect((await b.get('/account')).headers.get('location')).toBe('/signin');
    expect(await (await signInByEmail(h, newAddress)).text()).toContain(username);
  });

  it('keeps a suspension until the separate reviewer reinstatement, after which the new mailbox can sign in', async () => {
    const h = harness();
    const { b, id, pin, username } = await recoverable(h);
    await h.env.DB.prepare("UPDATE accounts SET status = 'suspended' WHERE id = ?").bind(id).run();
    const newAddress = uniqueEmail();
    await startReviewerRecovery(await h.svc(), review, id, { kind: 'transfer', newAddress });
    const proof = await confirm(h, newAddress);
    expect((await proof.browser.postForm(proof.path, { csrf: proof.csrf, t: proof.token })).status).toBe(200);
    expect((await b.postForm('/account/recovery/cancel', { csrf: csrfOf(b) })).headers.get('location')).toBe('/signin');
    h.f.clock.advanceSeconds(14 * DAY);
    expect(await completeReviewerRecovery(await h.svc(), review, id)).toBe('completed');
    expect(await one('SELECT email, status FROM accounts WHERE id = ?', id)).toEqual({ email: newAddress, status: 'suspended' });
    expect((await one<{ pin: string }>('SELECT pin FROM accounts WHERE id = ?', id))?.pin).not.toBe(pin);
    const waiting = new Browser(h);
    expect((await waiting.postForm('/signin', { csrf: await waiting.csrf('/signin'), email: newAddress })).status).toBe(200);
    await h.drainMail();
    expect(h.f.mailer.to(newAddress).at(-1)?.subject).toBe('Sign-in attempt with this address');
    // Stage 8 owns reinstate. Exercise the account status change that its reviewer action will make.
    await h.env.DB.prepare("UPDATE accounts SET status = 'active' WHERE id = ?").bind(id).run();
    expect(await (await signInByEmail(h, newAddress)).text()).toContain(username);
  });

  it('rejects empty and oversized reviewer notes before starting recovery', async () => {
    const h = harness();
    const { id } = await recoverable(h);
    const svc = await h.svc();
    for (const reason of [' ', 'x'.repeat(501)]) {
      await expect(startReviewerRecovery(svc, { ...review, reason }, id, { kind: 'same_holder' })).rejects.toMatchObject({ code: 'recovery_note_invalid' });
    }
    expect(await one('SELECT id FROM recoveries WHERE account_id = ?', id)).toBeNull();
  });

  it('lets an existing signed-in owner veto inside the window with CSRF, and lets a reviewer cancel afterward', async () => {
    const h = harness();
    const { b, id } = await recoverable(h);
    const other = await recoverable(h);
    await startReviewerRecovery(await h.svc(), review, id, { kind: 'same_holder' });
    h.f.clock.advanceSeconds(DAY); // the existing session is no longer recent
    expect(await (await b.get('/account')).text()).toContain('Cancel the recovery');
    expect((await other.b.postForm('/account/recovery/cancel', { csrf: csrfOf(other.b) })).status).toBe(409);
    expect((await b.postForm('/account/recovery/cancel', {})).status).toBe(403);
    expect((await b.postForm('/account/recovery/cancel', { csrf: csrfOf(b) })).status).toBe(303);
    expect(await one('SELECT id FROM recoveries WHERE account_id = ?', id)).toBeNull();
    expect(await (await b.get('/account')).text()).not.toContain('Cancel the recovery');

    await startReviewerRecovery(await h.svc(), review, id, { kind: 'same_holder' });
    h.f.clock.advanceSeconds(14 * DAY);
    expect((await b.postForm('/account/recovery/cancel', { csrf: csrfOf(b) })).status).toBe(409);
    expect(await cancelReviewerRecovery(await h.svc(), id, { reviewer: review })).toBe(true);
    expect(await completeReviewerRecovery(await h.svc(), review, id)).toBe('not_due');
  });

  it('limits confirmation attempts and drops expired unconfirmed claims', async () => {
    const h = harness({ settings: { 'rate.recovery_confirm_per_ip_per_hour': 1 } });
    const { id } = await recoverable(h);
    const replacement = uniqueEmail();
    await startReviewerRecovery(await h.svc(), review, id, { kind: 'transfer', newAddress: replacement });
    const proof = await confirm(h, replacement);
    h.f.clock.advanceSeconds(901);
    expect((await proof.browser.postForm(proof.path, { csrf: proof.csrf, t: proof.token })).status).toBe(410);
    expect((await proof.browser.postForm(proof.path, { csrf: proof.csrf, t: proof.token })).status).toBe(429);
    await housekeepAccounts(await h.svc());
    expect(await one('SELECT id FROM recoveries WHERE account_id = ?', id)).toBeNull();
  });

  it('refuses a transfer if the proved mailbox is claimed before completion', async () => {
    const h = harness();
    const { id, email, pin } = await recoverable(h);
    const replacement = uniqueEmail();
    await startReviewerRecovery(await h.svc(), review, id, { kind: 'transfer', newAddress: replacement });
    const proof = await confirm(h, replacement);
    expect((await proof.browser.postForm(proof.path, { csrf: proof.csrf, t: proof.token })).status).toBe(200);
    await signUp(h, { email: replacement });
    h.f.clock.advanceSeconds(14 * DAY);
    expect(await completeReviewerRecovery(await h.svc(), review, id)).toBe('mailbox_unavailable');
    expect(await one('SELECT email, pin, recovered_at FROM accounts WHERE id = ?', id)).toEqual({ email, pin, recovered_at: null });
  });
});
