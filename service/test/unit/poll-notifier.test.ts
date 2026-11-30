// The poller's notices through stage 5's real Notifier (src/poll/notifier.ts over `noticeStatements`): the `notices` row, the sealed outbox row,
// the audit row, the mail job; once per state; and a missing sealing key never stops the poller.
import { describe, expect, it } from 'vitest';
import type { Env } from '../../src/env';
import { outboxNotifier } from '../../src/poll/notifier';
import type { NoticeEvent } from '../../src/seams/notifier';
import { harness, uniqueEmail } from './auth-helpers';
import { Repo, addSeed, drain, one, all, pollMsg, run } from './poll-helpers';
import { httpTagSource } from '../../src/git/lsrefs';
import { TEST_GIT_CONFIG } from '../fakes/fake-git-fetcher';

async function ownerWithMail(): Promise<{ id: number; username: string }> {
  const k = Math.floor(Math.random() * 1e9);
  const username = `mailowner${k}`;
  const r = await run(
    'INSERT INTO accounts (username, skeleton, email, email_hash, email_verified_at, created_at) VALUES (?, ?, ?, ?, 1, 1)',
    username,
    `sk${username}`,
    uniqueEmail(),
    `m${k}`.padStart(64, '0'),
  );
  return { id: r.meta.last_row_id, username };
}

describe('the production Notifier of the poller', () => {
  it('writes the notice, the sealed mail and the audit row once per state, and asks for the mail to be sent; the mail names the seed and the sign-in page', async () => {
    const h = harness();
    const owner = await ownerWithMail();
    const notifier = outboxNotifier(h.env, () => h.f.deps);
    const ev: NoticeEvent = { accountId: owner.id, kind: 'tag_moved', subjectKey: `${owner.username}/thing v1.0.0`, stateKey: 'c'.repeat(40), fields: { seed: `${owner.username}/thing`, host: 'git.example', tag: 'v1.0.0', date: '2026-01-01' }, at: h.f.clock.nowSeconds() };
    await notifier.notify(ev);
    await notifier.notify(ev);
    expect(await all('SELECT kind, status FROM notices WHERE account_id = ?', owner.id)).toEqual([{ kind: 'tag_moved', status: 'sent' }]);
    expect(await one('SELECT COUNT(*) AS n FROM outbox_mail WHERE account_id = ?', owner.id)).toEqual({ n: 1 });
    expect(h.f.jobs.sent.filter((m) => m.kind === 'mail').length).toBeGreaterThanOrEqual(1);
    await h.drainMail();
    const mail = h.f.mailer.sent.find((m) => m.subject.includes(`${owner.username}/thing`));
    expect(mail?.text).toContain('https://seeds.test/signin');
    expect(mail?.text).toContain('v1.0.0');
    // a new state (the tag moved again) is a new notice
    await notifier.notify({ ...ev, stateKey: 'd'.repeat(40) });
    expect(await one("SELECT COUNT(*) AS n FROM notices WHERE account_id = ? AND kind = 'tag_moved'", owner.id)).toEqual({ n: 2 });
  }, 120_000);

  it('without the sealing key the notice is dropped and logged, and the caller is not stopped (the poller keeps polling)', async () => {
    const h = harness({ secrets: { SEAL_KEY: undefined } as unknown as Partial<Env> }); // no sealing key: the outbox cannot be written
    const owner = await ownerWithMail();
    const notifier = outboxNotifier(h.env, () => h.f.deps);
    await expect(notifier.notify({ accountId: owner.id, kind: 'seed_health_warning', subjectKey: `${owner.username}/x`, stateKey: '1:gone', fields: { seed: `${owner.username}/x`, host: 'h', failure: 'gone', since: '2026-01-01', date: '2026-01-04' }, at: 1 })).resolves.toBeUndefined();
    expect(h.f.log.lines.join('\n')).toContain('notice.unavailable');
    expect(await one('SELECT COUNT(*) AS n FROM notices WHERE account_id = ?', owner.id)).toEqual({ n: 0 });
  }, 120_000);

  it('end to end: a moved tag found by the poller becomes one mail, sent through the outbox', async () => {
    const h = harness();
    h.f.deps.tagSource = httpTagSource(h.f.gitFetcher.host, async () => TEST_GIT_CONFIG);
    h.f.deps.notifier = outboxNotifier(h.env, () => h.f.deps);
    const owner = await ownerWithMail();
    const s = await addSeed({ owner });
    const repo = new Repo(h.f, s);
    await repo.release('1.0.0');
    await h.f.jobs.send([pollMsg(s.seedId)]);
    await drain(h.f, 100, h.env);
    await repo.tag('v1.0.0', await repo.commit('1.0.0', { files: [{ path: 'x.md', content: 'x' }] }));
    h.f.clock.advanceSeconds(3_600);
    await h.f.jobs.send([pollMsg(s.seedId)]);
    await drain(h.f, 100, h.env);
    expect(await all('SELECT kind, status FROM notices WHERE account_id = ?', owner.id)).toEqual([{ kind: 'tag_moved', status: 'sent' }]);
    // the mail job the Notifier queued has run (the drain delivers it): sent, and the address erased from the row (10.5)
    const row = await one<{ to_sealed: string | null; template: string; status: string }>('SELECT to_sealed, template, status FROM outbox_mail WHERE account_id = ?', owner.id);
    expect(row).toEqual({ to_sealed: null, template: 'tag_moved', status: 'sent' });
    expect(h.f.mailer.sent.filter((m) => m.subject.includes(s.full))).toHaveLength(1);
  }, 120_000);
});
