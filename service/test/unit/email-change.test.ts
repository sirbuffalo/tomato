// Stage 6 acceptance 3: an email change is pending, the old address is told, and cancelling works inside the window (design 1.6: seven days).
import { describe, expect, it } from 'vitest';
import { housekeepAccounts } from '../../src/auth/housekeeping';
import { ORIGIN, Browser, all, harness, one, signUp, uniqueEmail, type Harness } from './auth-helpers';
import { csrfOf } from './passkey-helpers';

const DAY = 86_400;
const accountOf = async (username: string) => (await one<{ id: number; email: string; email_hash: string; email_verified_at: number | null }>('SELECT id, email, email_hash, email_verified_at FROM accounts WHERE username = ?', username))!;
const pathOf = (link: string): string => link.replace(ORIGIN, '');
const strip = (text: string): string => text.replace(/nonce="[^"]*"/g, '').replace(/name="csrf" value="[^"]*"/g, '');

async function ask(b: Browser, email: string): Promise<Response> {
  return b.postForm('/account/email', { csrf: csrfOf(b), email });
}

async function confirm(h: Harness, b: Browser, newAddress: string): Promise<Response> {
  await h.drainMail();
  const link = h.f.mailer.lastLink(newAddress);
  const page = await b.get(pathOf(link));
  const text = await page.text();
  const t = /name="t" value="([^"]+)"/.exec(text)?.[1];
  if (t === undefined) throw new Error(`no confirm form (${page.status}): ${text.slice(0, 300)}`);
  return b.postForm('/account/email/confirm', { csrf: csrfOf(b), t });
}

const house = async (h: Harness): Promise<void> => housekeepAccounts(await h.svc());

describe('a change of address is pending, in three steps, and the old address is told at each', () => {
  it('asked: a link to the NEW address, a notice to the OLD one, and nothing else changes', async () => {
    const h = harness();
    const { b, username, email } = await signUp(h);
    const fresh = uniqueEmail();
    const res = await ask(b, fresh);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('If that address can be used');
    await h.drainMail();
    const toNew = h.f.mailer.to(fresh);
    expect(toNew).toHaveLength(1);
    expect(toNew[0]!.subject).toBe('Confirm the new email address of a seeds account');
    expect(toNew[0]!.text).toContain(username);
    const told = h.f.mailer.to(email).at(-1)!;
    expect(told.subject).toBe('A change of the email address of your account was asked for');
    expect(told.text).toContain('7 days');
    expect(told.text).not.toMatch(/https?:\/\/\S+\/account\/email/); // a notice never carries a one-click link (27.1)
    // the account is unchanged, and the new address is stored sealed, erased from the outbox once sent
    expect((await accountOf(username)).email).toBe(email);
    const row = (await one<Record<string, unknown>>('SELECT * FROM email_changes WHERE account_id = ?', (await accountOf(username)).id))!;
    expect(row).toMatchObject({ status: 'requested', confirmed_at: null, apply_at: null });
    const dump = JSON.stringify(await all('SELECT * FROM email_changes')) + JSON.stringify(await all('SELECT * FROM outbox_mail')) + h.f.log.lines.join('\n');
    expect(dump).not.toContain(fresh);
    expect(await all("SELECT 1 AS x FROM audit_log WHERE action = 'email.change_requested' AND target = ?", `account:${(await accountOf(username)).id}`)).toHaveLength(1);
    expect(await (await b.get('/account')).text()).toContain('waits for you to open the link');
  });

  it('confirmed: the window starts, the old address is told the date; after the window housekeeping changes the address and tells the old one', async () => {
    const h = harness();
    const { b, username, email } = await signUp(h);
    const fresh = uniqueEmail();
    await ask(b, fresh);
    const t0 = h.f.clock.nowSeconds();
    expect((await confirm(h, b, fresh)).status).toBe(303);
    const id = (await accountOf(username)).id;
    expect(await one('SELECT status, apply_at, link_hash FROM email_changes WHERE account_id = ?', id)).toEqual({ status: 'confirmed', apply_at: t0 + 7 * DAY, link_hash: null });
    await h.drainMail();
    expect(h.f.mailer.to(email).at(-1)!.subject).toBe('The new email address of your account was confirmed');
    // before the window is over nothing changes, and the OLD address still signs in
    h.f.clock.advanceSeconds(7 * DAY - 10);
    await house(h);
    expect((await accountOf(username)).email).toBe(email);
    const stillOld = new Browser(h);
    await stillOld.postForm('/signin', { csrf: await stillOld.csrf('/signin'), email });
    await h.drainMail();
    expect((await stillOld.get(pathOf(h.f.mailer.lastLink(email)))).status).toBe(200);
    // after it
    h.f.clock.advanceSeconds(20);
    await house(h);
    const after = await accountOf(username);
    expect(after.email).toBe(fresh);
    expect(after.email_verified_at).toBe(t0);
    expect(await one('SELECT 1 AS x FROM email_changes WHERE account_id = ?', id)).toBeNull();
    await h.drainMail();
    expect(h.f.mailer.to(email).at(-1)!.subject).toBe('The email address of your account was changed');
    expect(h.f.mailer.to(fresh).at(-1)!.subject).toBe('Confirm the new email address of a seeds account'); // the new one gets no notice: it just works
    // the new address signs in; the old one no longer has an account
    const viaNew = new Browser(h);
    await viaNew.postForm('/signin', { csrf: await viaNew.csrf('/signin'), email: fresh });
    await h.drainMail();
    const landing = await (await viaNew.get(pathOf(h.f.mailer.lastLink(fresh)))).text();
    expect(landing).toContain(`Sign in to the existing account <strong>${username}</strong> for ${fresh}.`);
    const viaOld = new Browser(h);
    await viaOld.postForm('/signin', { csrf: await viaOld.csrf('/signin'), email });
    await h.drainMail();
    expect(h.f.mailer.to(email).at(-1)!.subject).toBe('Sign-in attempt with this address');
    expect(await all("SELECT 1 AS x FROM audit_log WHERE action IN ('email.change_requested', 'email.change_confirmed', 'email.changed') AND target = ?", `account:${id}`)).toHaveLength(3);
  });

  it('cancelling works inside the window (from a session reached by the OLD address), and then nothing ever changes', async () => {
    const h = harness();
    const { b, username, email } = await signUp(h);
    const fresh = uniqueEmail();
    await ask(b, fresh);
    await confirm(h, b, fresh);
    // the owner of the old address signs in with a link to it, and cancels
    h.f.clock.advanceSeconds(3 * DAY);
    const owner = new Browser(h);
    await owner.postForm('/signin', { csrf: await owner.csrf('/signin'), email });
    await h.drainMail();
    const landing = await (await owner.get(pathOf(h.f.mailer.lastLink(email)))).text();
    const fields: Record<string, string> = {};
    for (const m of landing.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    expect((await owner.postForm('/auth/link', fields)).status).toBe(303);
    expect(await (await owner.get('/account')).text()).toContain('Cancel the change');
    expect((await owner.postForm('/account/email/cancel', { csrf: csrfOf(owner) })).status).toBe(303);
    expect(await one('SELECT 1 AS x FROM email_changes WHERE account_id = ?', (await accountOf(username)).id)).toBeNull();
    // the confirm link of a cancelled change is dead
    expect((await owner.get(pathOf(h.f.mailer.lastLink(fresh)))).status).toBe(410);
    h.f.clock.advanceSeconds(30 * DAY);
    await house(h);
    expect((await accountOf(username)).email).toBe(email);
    expect(await all("SELECT 1 AS x FROM audit_log WHERE action = 'email.change_cancelled' AND target = ?", `account:${(await accountOf(username)).id}`)).toHaveLength(1);
    void b;
  });
});

describe('the confirm link', () => {
  it('works once, only in a session of the account that asked, and only before it expires', async () => {
    const h = harness();
    const a = await signUp(h);
    const other = await signUp(h);
    const fresh = uniqueEmail();
    await ask(a.b, fresh);
    await h.drainMail();
    const path = pathOf(h.f.mailer.lastLink(fresh));
    expect((await other.b.get(path)).status).toBe(410);
    expect((await new Browser(h).get(path)).status).toBe(303); // not signed in: sent to sign in
    const text = await (await a.b.get(path)).text();
    expect(text).toContain(fresh);
    const t = /name="t" value="([^"]+)"/.exec(text)![1]!;
    expect((await other.b.postForm('/account/email/confirm', { csrf: csrfOf(other.b), t })).status).toBe(410);
    expect((await a.b.postForm('/account/email/confirm', { csrf: csrfOf(a.b), t })).status).toBe(303);
    expect((await a.b.postForm('/account/email/confirm', { csrf: csrfOf(a.b), t })).status).toBe(410);
    // expired
    const b2 = await signUp(h);
    await ask(b2.b, uniqueEmail());
    await h.drainMail();
    const late = pathOf(h.f.mailer.sent.at(-2)!.text.match(/https?:\/\/\S+/)![0]);
    h.f.clock.advanceSeconds(16 * 60);
    expect((await b2.b.get(late)).status).toBe(410);
    await house(h);
    expect(await all("SELECT 1 AS x FROM email_changes WHERE status = 'requested'")).toEqual([]);
  });

  it('a second request replaces the first, whose link is dead', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const first = uniqueEmail();
    const second = uniqueEmail();
    await ask(b, first);
    await h.drainMail();
    const dead = pathOf(h.f.mailer.lastLink(first));
    await ask(b, second);
    expect((await b.get(dead)).status).toBe(410);
    expect((await confirm(h, b, second)).status).toBe(303);
    expect(await all('SELECT 1 AS x FROM email_changes WHERE account_id = ?', (await accountOf(username)).id)).toHaveLength(1);
  });
});

describe('what it refuses', () => {
  it('an address that has an account answers the same, mails that address a note with no link, and no change can follow', async () => {
    const h = harness();
    const a = await signUp(h);
    const holder = await signUp(h);
    const free = uniqueEmail();
    const ofFree = await ask(a.b, free);
    h.f.clock.advanceSeconds(2);
    const ofTaken = await ask(a.b, holder.email);
    expect([ofTaken.status, strip(await ofTaken.text())]).toEqual([ofFree.status, strip(await ofFree.text())]);
    await h.drainMail();
    const note = h.f.mailer.to(holder.email).at(-1)!;
    expect(note.subject).toBe('This address is already used by an account');
    expect(note.text).not.toMatch(/https?:\/\//);
    // the same work each time: one row (the latest), the old address told each time; the link of the taken one was never mailed
    expect(await all('SELECT 1 AS x FROM email_changes WHERE account_id = ?', (await accountOf(a.username)).id)).toHaveLength(1);
    expect(h.f.mailer.to(a.email).filter((m) => m.subject.startsWith('A change of the email'))).toHaveLength(2);
    expect(h.f.mailer.to(holder.email).filter((m) => m.subject.includes('already used') && m.text.includes('http'))).toHaveLength(0);
  });

  it('refuses the current address, a disposable one, a bad one, and a stale sign-in', async () => {
    const h = harness({ settings: { disposable_domains: ['trashmail.example.test'] } });
    const { b, email } = await signUp(h);
    expect((await ask(b, email)).status).toBe(400);
    expect((await ask(b, email.toUpperCase())).status).toBe(400);
    expect((await ask(b, 'someone@trashmail.example.test')).status).toBe(400);
    expect((await ask(b, 'not an address')).status).toBe(400);
    h.f.clock.advanceSeconds(601);
    expect((await ask(b, uniqueEmail())).status).toBe(403);
  });

  it('is limited per account a day and per mailbox an hour', async () => {
    const h = harness({ settings: { 'rate.email_change_per_account_per_day': 4, 'rate.link_per_mailbox_per_hour': 2 } });
    const { b } = await signUp(h);
    const target = uniqueEmail();
    expect((await ask(b, target)).status).toBe(200);
    expect((await ask(b, target)).status).toBe(200);
    expect((await ask(b, target)).status).toBe(429); // the mailbox's hour
    expect((await ask(b, uniqueEmail())).status).toBe(200);
    expect((await ask(b, uniqueEmail())).status).toBe(429); // the account's day
  });

  it('drops a change whose new address was taken by another account while it waited', async () => {
    const h = harness();
    const { b, username, email } = await signUp(h);
    const fresh = uniqueEmail();
    await ask(b, fresh);
    await confirm(h, b, fresh);
    await signUp(h, { email: fresh });
    h.f.clock.advanceSeconds(8 * DAY);
    await house(h);
    expect((await accountOf(username)).email).toBe(email);
    expect(await one('SELECT 1 AS x FROM email_changes WHERE account_id = ?', (await accountOf(username)).id)).toBeNull();
    expect(await all("SELECT detail FROM audit_log WHERE action = 'email.change_failed' AND target = ?", `account:${(await accountOf(username)).id}`)).toEqual([{ detail: '{"why":"taken"}' }]);
  });

  it('is removed with the account', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    await ask(b, uniqueEmail());
    const id = (await accountOf(username)).id;
    expect((await b.postForm('/account/delete', { csrf: csrfOf(b), confirm: username })).status).toBe(200);
    expect(await one('SELECT 1 AS x FROM email_changes WHERE account_id = ?', id)).toBeNull();
  });
});
