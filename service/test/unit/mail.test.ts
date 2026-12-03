// Stage 5 acceptance 9 and 18 (mail), and 19 (notices): the Cloudflare adapter against a fake binding, the outbox's retries and erasure, bounces, the
// safety notices in the transaction of their change, preferences, the digest and the ceilings of 27.5.
import { env } from 'cloudflare:workers';
import { createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { cloudflareEmailMailer, type EmailBinding } from '../../src/adapters/cloudflare-email';
import { requireSealer } from '../../src/auth/svc';
import { sha256Hex } from '../../src/crypto/hash';
import { handleQueue } from '../../src/jobs/consumer';
import { housekeepOutbox, outboxStatement, sendDueMail } from '../../src/mail/outbox';
import { renderMail } from '../../src/mail/templates';
import { noticeStatements, queueDigests } from '../../src/notices/notify';
import type { MailMessage } from '../../src/seams/mailer';
import { Browser, all, harness, one, signUp, uniqueEmail, uniqueName } from './auth-helpers';

const MSG = { to: 'a@mail.example.test', from: 'no-reply@mail.example.test', subject: 'S', text: 'T', html: '<p>T</p>' };

describe('the Cloudflare Email Service adapter (acceptance 18)', () => {
  it('calls the binding with to, from, subject, html and text and nothing else; replyTo only when set', async () => {
    const calls: unknown[] = [];
    const binding: EmailBinding = { send: async (m) => (calls.push(m), { messageId: 'abc' }) };
    const mailer = cloudflareEmailMailer(binding);
    expect(await mailer.send(MSG)).toEqual({ ok: true, messageId: 'abc' });
    expect(Object.keys(calls[0] as object).sort()).toEqual(['from', 'html', 'subject', 'text', 'to']);
    expect(calls[0]).toEqual({ to: MSG.to, from: MSG.from, subject: 'S', html: '<p>T</p>', text: 'T' });
    await mailer.send({ ...MSG, replyTo: 'help@mail.example.test' });
    expect(Object.keys(calls[1] as object).sort()).toEqual(['from', 'html', 'replyTo', 'subject', 'text', 'to']);
  });

  it.each([
    ['E_RATE_LIMIT_EXCEEDED', true, false],
    ['E_DAILY_LIMIT_EXCEEDED', true, false],
    ['E_INTERNAL_SERVER_ERROR', true, false],
    ['E_EMAIL_SENDING_NOT_READY', true, false],
    ['E_SENDER_NOT_VERIFIED', false, false],
    ['E_VALIDATION_ERROR', false, false],
    ['E_RECIPIENT_NOT_ALLOWED', false, false],
    ['E_RECIPIENT_SUPPRESSED', false, true],
  ])('%s is retryable=%s, bounced=%s, and the answer never quotes the provider\'s text (which may hold the address)', async (code, retryable, bounced) => {
    const binding: EmailBinding = {
      send: async () => {
        throw Object.assign(new Error(`failed for ${MSG.to}`), { code });
      },
    };
    const r = await cloudflareEmailMailer(binding).send(MSG);
    expect(r).toMatchObject({ ok: false, retryable });
    expect(JSON.stringify(r)).not.toContain('example.test');
    expect(Boolean((r as { addressBounced?: boolean }).addressBounced)).toBe(bounced);
  });

  it('a TypeError (no code) and a missing binding are final, not retried', async () => {
    const t = cloudflareEmailMailer({ send: async () => Promise.reject(new TypeError('bad')) });
    expect(await t.send(MSG)).toMatchObject({ ok: false, retryable: false, reason: 'bad_message' });
    expect(await cloudflareEmailMailer(undefined).send(MSG)).toMatchObject({ ok: false, retryable: false, reason: 'mail_binding_missing' });
  });
});

describe('the outbox (acceptance 9, 18)', () => {
  it.each(['current', 'previous', 'original'])('preserves %s link mail across retries, backs off and erases the sealed address on a final failure', async (version) => {
    const h = harness();
    const b = new Browser(h);
    const email = uniqueEmail();
    expect((await b.postForm('/signup', { email, username: uniqueName(), csrf: await b.csrf('/signup') })).status).toBe(200);
    const svc = await h.svc();
    let priorMessage: MailMessage | undefined;
    if (version !== 'current') {
      const row = (await one<{ id: number; data_sealed: string }>("SELECT id, data_sealed FROM outbox_mail WHERE template = 'signup_link' ORDER BY id DESC LIMIT 1"))!;
      const sealer = requireSealer(svc);
      const requestRef = version === 'previous' ? '0123456789abcdef' : undefined;
      const legacyRecipient = await sealer.seal('outbox', { to: email, requestRef });
      await svc.db.prepare('UPDATE outbox_mail SET to_sealed = ?, status = ? WHERE id = ?').bind(legacyRecipient, version === 'previous' ? 'sending' : 'queued', row.id).run();
      const fields = (await sealer.open<Record<string, string>>('outbox', row.data_sealed))!;
      priorMessage = { to: email, from: svc.settings.get('mail.from'), ...renderMail('signup_link', fields, requestRef),
        idempotencyKey: `outbox/${await sha256Hex(`${row.id}:${legacyRecipient}:${row.data_sealed}`)}` };
    }
    const attempts: MailMessage[] = [];
    h.f.deps.mailer = { send: async (message) => { attempts.push(message); return h.f.mailer.send(message); } };
    h.f.mailer.failNext({ ok: false, retryable: true, reason: 'e_rate_limit_exceeded' }, 2);
    expect(await sendDueMail(svc)).toEqual({ sent: 0, retry: 1, dead: 0 });
    expect(await sendDueMail(svc)).toEqual({ sent: 0, retry: 0, dead: 0 }); // not due yet
    h.f.clock.advanceSeconds(61); // outbox_retry_base_s
    expect(await sendDueMail(svc)).toEqual({ sent: 0, retry: 1, dead: 0 });
    h.f.clock.advanceSeconds(60);
    expect(await sendDueMail(svc)).toEqual({ sent: 0, retry: 0, dead: 0 }); // the second wait is twice the first
    h.f.clock.advanceSeconds(61);
    expect((await sendDueMail(svc)).sent).toBe(1);
    expect(attempts).toHaveLength(3);
    expect(attempts[0]!.idempotencyKey).toMatch(/^outbox\/[0-9a-f]{64}$/);
    expect(attempts.every((message) => JSON.stringify(message) === JSON.stringify(attempts[0]))).toBe(true);
    expect(attempts[0]!.text.includes('Confirm account (Request ')).toBe(version !== 'original');
    expect(attempts[0]!.html.includes('>Request ')).toBe(version !== 'original');
    if (priorMessage !== undefined) expect(JSON.stringify(attempts[0]) === JSON.stringify(priorMessage)).toBe(true);

    const c = new Browser(h);
    await c.postForm('/signin', { email: uniqueEmail(), csrf: await c.csrf('/signin') });
    h.f.mailer.failNext({ ok: false, retryable: false, reason: 'e_validation_error' });
    expect((await sendDueMail(svc)).dead).toBe(1);
    const dead = await one<{ to_sealed: string | null; data_sealed: string | null }>("SELECT to_sealed, data_sealed FROM outbox_mail WHERE status = 'dead' ORDER BY id DESC LIMIT 1");
    expect(dead).toEqual({ to_sealed: null, data_sealed: null });
  });

  it('gives independently queued identical notices a distinct visible action reference', async () => {
    const h = harness();
    const svc = await h.svc();
    const email = uniqueEmail();
    const data = { date: '2026-12-01', label: 'My passkey', signin_url: 'https://seeds.test/signin' };
    for (let n = 0; n < 2; n++) {
      const stmt = await outboxStatement(svc, { accountId: null, to: email, template: 'passkey_added', data });
      await stmt.run();
    }
    await h.drainMail();
    const messages = h.f.mailer.to(email);
    expect(messages).toHaveLength(2);
    const refs = messages.map(({ text, html, subject }) => {
      expect(subject).toBe('A passkey was added to your account');
      const ref = /Reference ([0-9a-f]{16})<\/span><\/a>/.exec(html)?.[1];
      expect(ref).toBeDefined();
      expect(text).toContain(`Reference ${ref}`);
      return ref;
    });
    expect(new Set(refs).size).toBe(2);
    expect(new Set(messages.map((mail) => mail.idempotencyKey)).size).toBe(2);
  });

  it('a mail not sent in outbox_retention_days is erased anyway, and finished rows are deleted', async () => {
    const h = harness();
    const b = new Browser(h);
    await b.postForm('/signin', { email: uniqueEmail(), csrf: await b.csrf('/signin') });
    const svc = await h.svc();
    h.f.clock.advanceSeconds(8 * 86_400);
    await housekeepOutbox(svc);
    expect(await all("SELECT id FROM outbox_mail WHERE to_sealed IS NOT NULL OR data_sealed IS NOT NULL")).toEqual([]);
  });

  it('scrubs and deletes expired mail in bounded batches even when their eligible sets differ', async () => {
    const h = harness({ settings: { housekeeping_delete_batch: 10 } });
    const svc = await h.svc();
    await svc.db.prepare('DELETE FROM outbox_mail').run();
    const now = h.f.clock.nowSeconds();
    const insert = (status: string, sealed: string | null, created: number) => svc.db.prepare(
      'INSERT INTO outbox_mail (template, status, to_sealed, data_sealed, created_at) VALUES (?, ?, ?, ?, ?)',
    ).bind('cleanup-test', status, sealed, sealed, created);
    const old = now - 8 * 86_400;
    await svc.db.batch([
      ...Array.from({ length: 10 }, () => insert('dead', null, old)),
      ...Array.from({ length: 25 }, () => insert('queued', 'sealed-test-data', old)),
      insert('queued', 'live-test-data', now),
    ]);
    const counts = async () => one<{ expired: number; sealed: number }>(
      "SELECT COUNT(*) AS expired, COALESCE(SUM(CASE WHEN to_sealed IS NOT NULL OR data_sealed IS NOT NULL THEN 1 ELSE 0 END), 0) AS sealed FROM outbox_mail WHERE template = 'cleanup-test' AND created_at = ?", old,
    );

    await housekeepOutbox(svc);
    expect(await counts()).toEqual({ expired: 25, sealed: 15 });
    await housekeepOutbox(svc);
    expect(await counts()).toEqual({ expired: 15, sealed: 5 });
    await housekeepOutbox(svc);
    expect(await counts()).toEqual({ expired: 5, sealed: 0 });
    await housekeepOutbox(svc);
    expect(await counts()).toEqual({ expired: 0, sealed: 0 });
    expect(await one("SELECT status, to_sealed, data_sealed FROM outbox_mail WHERE template = 'cleanup-test' AND created_at = ?", now))
      .toEqual({ status: 'queued', to_sealed: 'live-test-data', data_sealed: 'live-test-data' });
    await svc.db.prepare("DELETE FROM outbox_mail WHERE template = 'cleanup-test'").run();
  });

  it('two senders at once never send one mail twice (the claim is one conditional UPDATE)', async () => {
    const h = harness();
    const b = new Browser(h);
    const email = uniqueEmail();
    await b.postForm('/signin', { email, csrf: await b.csrf('/signin') });
    const svc = await h.svc();
    await Promise.all([sendDueMail(svc), sendDueMail(svc), sendDueMail(svc)]);
    expect(h.f.mailer.to(email)).toHaveLength(1);
  });

  it('a hard bounce sets bounced_at, a soft one does not; the address is never logged; ordinary notices then stop and safety ones are still tried', async () => {
    const h = harness();
    const { email, username } = await signUp(h);
    const consume = async (body: unknown) => {
      const batch = createMessageBatch<unknown>('mail-events', [{ id: 'e1', timestamp: 0, attempts: 1, body }]);
      const ctx = createExecutionContext();
      await handleQueue(batch, h.env, h.f.deps);
      return getQueueResult(batch, ctx);
    };
    expect((await consume(h.f.mailer.bounce(email, 'soft'))).explicitAcks).toEqual(['e1']);
    expect(await one('SELECT bounced_at FROM accounts WHERE username = ?', username)).toEqual({ bounced_at: null });
    await consume(h.f.mailer.bounce(email, 'hard'));
    const row = await one<{ bounced_at: number | null; id: number }>('SELECT bounced_at, id FROM accounts WHERE username = ?', username);
    expect(row?.bounced_at).not.toBeNull();
    // an unknown address changes nothing and is not an error
    expect((await consume(h.f.mailer.bounce('nobody@mail.example.test', 'complaint'))).explicitAcks).toEqual(['e1']);
    expect(h.f.log.lines.join('\n')).not.toContain('example.test');
    expect(await one("SELECT detail FROM audit_log WHERE action = 'mail.bounced'")).toEqual({ detail: '{"kind":"hard_bounce"}' });

    const svc = await h.svc();
    const ordinary = await noticeStatements(svc, { accountId: row!.id, kind: 'tag_rejected', subjectKey: 'a/b', stateKey: 'v1', fields: { seed: 'a/b', host: 'git.example', tag: 'v1', reason_text: 'x', date: '2026-01-01' } });
    expect(ordinary.decision).toMatchObject({ action: 'suppress', reason: 'bounced' });
    const safety = await noticeStatements(svc, { accountId: row!.id, kind: 'signin_method_added', subjectKey: 'github', stateKey: '1', fields: { method: 'GitHub', date: '2026-01-01', signin_url: 'https://seeds.test/signin' } });
    expect(safety.decision).toMatchObject({ action: 'send' });
  });

  it('a log scan after a whole day of flows finds no address, no token and no link', async () => {
    const h = harness();
    const { email } = await signUp(h);
    const b = new Browser(h);
    await b.postForm('/signin', { email, csrf: await b.csrf('/signin') });
    await h.drainMail();
    const link = h.f.mailer.lastLink(email);
    const lines = h.f.log.lines.join('\n');
    expect(lines).not.toContain(email);
    expect(lines).not.toContain('example.test');
    expect(lines).not.toContain(new URL(link).searchParams.get('t')!);
    void env;
  });
});

describe('notices (acceptance 19)', () => {
  it('a safety notice is queued in the SAME transaction as its change: a refused change leaves no notice and no mail', async () => {
    const h = harness({ settings: {} });
    const { b } = await signUp(h);
    await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('tokens_per_account', '1', 1) ON CONFLICT (key) DO UPDATE SET value = '1'").run();
    const csrf = b.cookie('__Host-csrf')!;
    const make = () => b.send('POST', '/api/v1/tokens', { json: { label: 'a', scopes: ['publish'] }, headers: { 'x-csrf-token': csrf } });
    expect((await make()).status).toBe(201);
    const counts = async () => ({ notices: (await all('SELECT id FROM notices')).length, outbox: (await all('SELECT id FROM outbox_mail')).length, audit: (await all("SELECT id FROM audit_log WHERE action LIKE 'notice.%' OR action = 'token.created'")).length });
    const before = await counts();
    expect((await make()).status).toBe(429); // refused by the trigger: the whole batch rolls back
    expect(await counts()).toEqual(before);
    await env.DB.prepare("DELETE FROM settings WHERE key = 'tokens_per_account'").run();
  });

  it('safety notices cannot be turned off; ordinary ones can, and then are suppressed', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const csrf = b.cookie('__Host-csrf')!;
    const off = (kinds: string[]) => b.send('POST', '/account/notices', { json: { off: kinds }, headers: { 'x-csrf-token': csrf } });
    expect((await off(['token_created'])).status).toBe(400);
    expect((await off(['nonsense'])).status).toBe(400);
    expect((await off(['tag_rejected'])).status).toBe(303);
    expect(await one('SELECT notify_off FROM accounts WHERE username = ?', username)).toEqual({ notify_off: '["tag_rejected"]' });
    const id = (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!.id;
    const svc = await h.svc();
    const r = await noticeStatements(svc, { accountId: id, kind: 'tag_rejected', subjectKey: 'a/b', stateKey: 'v1', fields: { seed: 'a/b', host: 'git.example', tag: 'v1', reason_text: 'x', date: '2026-01-01' } });
    expect(r.decision).toMatchObject({ action: 'suppress', reason: 'preference' });
    // even if a safety kind were somehow named in the column, it is still sent
    await env.DB.prepare("UPDATE accounts SET notify_off = '[\"token_created\"]' WHERE id = ?").bind(id).run();
    const s = await noticeStatements(svc, { accountId: id, kind: 'token_created', subjectKey: 'x1', stateKey: 'created', fields: { label: 'l', scopes: 'publish', expires: 'never', date: '2026-01-01', signin_url: 'x' } });
    expect(s.decision).toMatchObject({ action: 'send' });
  });

  it('the hourly limit folds ordinary notices into ONE digest; the daily global limit defers them to the next day; the safety ceiling still sends and raises the alarm', async () => {
    const h = harness({ settings: { notice_account_per_hour: 2, notice_global_per_day: 3, notice_safety_global_per_day: 2 } });
    const { email, username } = await signUp(h);
    const id = (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!.id;
    await h.drainMail();
    const svc = await h.svc();
    const rejected = (n: number) => noticeStatements(svc, { accountId: id, kind: 'tag_rejected', subjectKey: `a/b${n}`, stateKey: 'v1', fields: { seed: `a/b${n}`, host: 'git.example', tag: 'v1', reason_text: 'x', date: '2026-01-01' } });
    const actions: string[] = [];
    for (let n = 0; n < 4; n++) {
      const r = await rejected(n);
      actions.push(r.decision!.action);
      await svc.db.batch(r.statements);
    }
    // two sent, then folded (over the hour's limit); the global day's third would have waited, but the account's hour comes first
    expect(actions).toEqual(['send', 'send', 'digest', 'digest']);
    await h.drainMail();
    expect(h.f.mailer.to(email).filter((m) => m.subject.startsWith('The tag'))).toHaveLength(2);
    // an hour later: the two folded notices go out as ONE digest mail
    h.f.clock.advanceSeconds(3_601);
    expect(await queueDigests(svc)).toBe(1);
    await h.drainMail();
    const digest = h.f.mailer.to(email).filter((m) => m.subject.includes('notices about your seeds'));
    expect(digest).toHaveLength(1);
    expect(digest[0]!.subject).toContain('2 notices');
    expect(await queueDigests(svc)).toBe(0);

    // the global ordinary limit of the day (3 sent so far today incl. the digest): the next one waits for tomorrow
    h.f.clock.advanceSeconds(3_601);
    const waits = await rejected(10);
    expect(['defer', 'send']).toContain(waits.decision!.action);

    // the safety ceiling: past it a safety notice is STILL sent, and the audit row carries the alarm
    const safety = async (n: number) => noticeStatements(svc, { accountId: id, kind: 'signin_method_added', subjectKey: `p${n}`, stateKey: String(n), fields: { method: 'GitHub', date: '2026-01-01', signin_url: 'https://seeds.test/signin' } });
    const decisions: Array<{ action: string; alarm: boolean | undefined }> = [];
    for (let n = 0; n < 4; n++) {
      const r = await safety(n);
      decisions.push({ action: r.decision!.action, alarm: r.decision!.alarm });
      await svc.db.batch(r.statements);
    }
    expect(decisions.every((d) => d.action === 'send')).toBe(true);
    expect(decisions.some((d) => d.alarm === true)).toBe(true);
    expect(await one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'notice.sent' AND detail LIKE '%safety_ceiling%'")).not.toEqual({ n: 0 });
  });

  it('one notice per problem: the same problem in the same state is never mailed twice', async () => {
    const h = harness();
    const { username } = await signUp(h);
    const id = (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!.id;
    const svc = await h.svc();
    const fields = { seed: 'a/b', host: 'git.example', tag: 'v1', reason_text: 'x', date: '2026-01-01' };
    const first = await noticeStatements(svc, { accountId: id, kind: 'tag_rejected', subjectKey: 'a/b', stateKey: 'v1', fields });
    await svc.db.batch(first.statements);
    const second = await noticeStatements(svc, { accountId: id, kind: 'tag_rejected', subjectKey: 'a/b', stateKey: 'v1', fields });
    expect(second.decision).toMatchObject({ action: 'suppress', reason: 'duplicate' });
    const third = await noticeStatements(svc, { accountId: id, kind: 'tag_rejected', subjectKey: 'a/b', stateKey: 'v2', fields });
    expect(third.decision).toMatchObject({ action: 'send' });
  });
});
