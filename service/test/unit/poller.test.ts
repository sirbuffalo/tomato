// The poller end to end, against the simulated D1 and an in-memory git host read by the REAL tag reader and the REAL verifier (stage 3 acceptance
// 1 to 10, 12, 13 and 18). The jobs go through the fake queue and the real consumer (`runJob`). Real git: test/node/integration/poller.test.ts.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleQueue, runJob } from '../../src/jobs/consumer';
import { pollSeed } from '../../src/poll/poll';
import { housekeeping } from '../../src/poll/tick';
import { ask, requestPoll } from '../../src/poll/triggers';
import { utf8 } from '../../src/git/bytes';
import { response } from '../fakes/fake-git-host';
import { Repo, addSeed, all, countingDb, drain, gitDeps, one, pollAndDrain, pollMsg, run } from './poll-helpers';

const tagRow = (seedId: number, tag: string) => one<Record<string, unknown>>('SELECT * FROM tags WHERE seed_id = ? AND tag = ?', seedId, tag);
const versionRow = (seedId: number, version: string) => one<Record<string, unknown>>('SELECT * FROM versions WHERE seed_id = ? AND version = ?', seedId, version);

async function listed() {
  const f = gitDeps();
  const s = await addSeed();
  const repo = new Repo(f, s);
  return { f, s, repo };
}

describe('(1) a new tag is recorded once, verified, becomes a version, and the seed active', () => {
  it('records the tag, queues one verification, records the version with its leaf, makes the seed active and the index dirty', async () => {
    const { f, s, repo } = await listed();
    const r1 = await repo.release('1.0.0', { annotated: true });
    const ran = await pollAndDrain(f, s.seedId, { reason: 'publish' });
    expect(ran.map((r) => r.job.kind)).toEqual(['poll', 'verify', 'generate']);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'recorded', version: '1.0.0', tag_oid: r1.oid, commit_oid: r1.commit, gone_at: null });
    const v = await versionRow(s.seedId, '1.0.0');
    expect(v).toMatchObject({ commit_oid: r1.commit, is_pre: 0 });
    expect(v?.content_hash).toMatch(/^sha256:/);
    expect(await one('SELECT status, first_listed_at IS NOT NULL AS listed, health, poll_failures FROM seeds WHERE id = ?', s.seedId)).toEqual({ status: 'active', listed: 1, health: 'ok', poll_failures: 0 });
    expect(await one('SELECT COUNT(*) AS n FROM log_entries WHERE seed_id = ?', s.seedId)).toEqual({ n: 1 });
    expect((await one<{ dirty: number }>('SELECT dirty FROM index_state WHERE id = 1'))?.dirty).toBe(1);
    expect(f.jobs.history.find((q) => q.body.kind === 'generate')?.delaySeconds).toBeGreaterThanOrEqual(20);

    // ... and recorded ONCE: reading the same repository again (a day later) records nothing and queues nothing
    f.clock.advanceSeconds(86_400);
    const again = await pollAndDrain(f, s.seedId);
    expect(again.map((r) => r.job.kind)).toEqual(['poll']);
    expect(await all('SELECT tag FROM tags WHERE seed_id = ?', s.seedId)).toHaveLength(1);
    expect(await all('SELECT id FROM versions WHERE seed_id = ?', s.seedId)).toHaveLength(1);
  }, 120_000);
});

describe('(2) the same tag again: no write beyond last_seen_at', () => {
  it('a read that applies the rules (another tag appeared) touches only last_seen_at of the known tag', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId);
    const before = await tagRow(s.seedId, 'v1.0.0');
    const vBefore = await versionRow(s.seedId, '1.0.0');
    f.clock.advanceSeconds(3600);
    await repo.release('1.1.0');
    await pollAndDrain(f, s.seedId);
    const after = await tagRow(s.seedId, 'v1.0.0');
    expect({ ...after, last_seen_at: 0 }).toEqual({ ...before, last_seen_at: 0 });
    expect(after?.last_seen_at).toBe(f.clock.nowSeconds());
    expect(await versionRow(s.seedId, '1.0.0')).toEqual(vBefore);
  }, 120_000);
});

describe('(3) a moved tag', () => {
  it('leaves the version (commit and hash) as first recorded, flags the tag, opens a moved event and tells the owner once per move', async () => {
    // The fake queue and clock start fresh, while the D1 fixture is shared by this file.
    await run('UPDATE index_state SET last_generate_queued_at = NULL');
    const { f, s, repo } = await listed();
    const first = await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId);
    const v = await versionRow(s.seedId, '1.0.0');

    f.clock.advanceSeconds(3600);
    const other = await repo.commit('1.0.0', { files: [{ path: 'src/thing_extra.tom', content: 'y = 2\n' }] });
    await repo.tag('v1.0.0', other); // git tag -f v1.0.0 OTHER && git push -f --tags
    const ran = await pollAndDrain(f, s.seedId);
    expect(ran.map((r) => r.job.kind)).toEqual(['poll', 'generate']); // only the moved flag changes publicly
    expect(await versionRow(s.seedId, '1.0.0')).toEqual(v);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'recorded', commit_oid: first.commit, moved_commit_oid: other, moved_seen_at: f.clock.nowSeconds() });
    expect(await all('SELECT kind, old_commit, new_commit, review FROM tag_events WHERE seed_id = ?', s.seedId)).toEqual([{ kind: 'moved', old_commit: first.commit, new_commit: other, review: 'open' }]);
    expect(f.notifier.mailsOf('tag_moved')).toHaveLength(1);
    expect(f.notifier.mailsOf('tag_moved')[0]?.mail.subject).toContain(s.full);
    expect(await one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'tag.moved' AND target = ?", `${s.full}@v1.0.0`)).toEqual({ n: 1 });

    // read again, still moved: no new event, no second mail
    f.clock.advanceSeconds(3600);
    await run('UPDATE seeds SET tag_set_hash = NULL WHERE id = ?', s.seedId); // force the rules to run again
    await pollAndDrain(f, s.seedId);
    expect(await all('SELECT id FROM tag_events WHERE seed_id = ?', s.seedId)).toHaveLength(1);
    expect(f.notifier.mailsOf('tag_moved')).toHaveLength(1);

    // moved again, to a third commit: a new event and a new mail
    const third = await repo.commit('1.0.0', { files: [{ path: 'src/thing_more.tom', content: 'z = 3\n' }] });
    await repo.tag('v1.0.0', third);
    await pollAndDrain(f, s.seedId);
    expect(await all('SELECT new_commit FROM tag_events WHERE seed_id = ? ORDER BY id', s.seedId)).toEqual([{ new_commit: other }, { new_commit: third }]);
    expect(f.notifier.mailsOf('tag_moved')).toHaveLength(2);
    expect(await versionRow(s.seedId, '1.0.0')).toEqual(v);
  }, 120_000);

  it('a notice lost to a failure is sent by the next read (the hash is kept only after the notice)', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId);
    await repo.tag('v1.0.0', await repo.commit('1.0.0', { files: [{ path: 'b.md', content: 'b' }] }));
    f.notifier.failNext();
    await expect(pollSeed(f.deps, env.DB, { seedId: s.seedId, lease: 0, reason: 'schedule' })).rejects.toThrow(/fake notifier/);
    expect(f.notifier.mailsOf('tag_moved')).toHaveLength(0);
    expect(await one('SELECT lease_until FROM seeds WHERE id = ?', s.seedId)).toEqual({ lease_until: 0 }); // handed back to the message
    await pollAndDrain(f, s.seedId);
    expect(f.notifier.mailsOf('tag_moved')).toHaveLength(1);
    expect(await all('SELECT id FROM tag_events WHERE seed_id = ?', s.seedId)).toHaveLength(1);
  }, 120_000);
});

describe('(4) a deleted tag', () => {
  it('sets gone_at and keeps the version listed; re-created at the same commit clears gone_at', async () => {
    const { f, s, repo } = await listed();
    const r = await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId);
    const v = await versionRow(s.seedId, '1.0.0');
    f.clock.advanceSeconds(60);
    repo.untag('v1.0.0');
    await pollAndDrain(f, s.seedId);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'recorded', gone_at: f.clock.nowSeconds() });
    expect(await versionRow(s.seedId, '1.0.0')).toEqual(v);
    expect(await one('SELECT status FROM seeds WHERE id = ?', s.seedId)).toEqual({ status: 'active' });
    f.clock.advanceSeconds(60);
    await repo.tag('v1.0.0', r.commit);
    await pollAndDrain(f, s.seedId);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'recorded', gone_at: null, moved_commit_oid: null });
    expect(await all('SELECT id FROM tag_events WHERE seed_id = ?', s.seedId)).toEqual([]);
  }, 120_000);

  it('a 404 of the whole repository is a failure, never a deletion', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId);
    f.gitFetcher.host.hosted.delete(s.url);
    f.clock.advanceSeconds(86_400);
    const ran = await pollAndDrain(f, s.seedId);
    expect(ran[0]?.out).toMatchObject({ status: 'failed', failure: 'gone' });
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ gone_at: null, state: 'recorded' });
    expect(await one('SELECT health, poll_failures FROM seeds WHERE id = ?', s.seedId)).toEqual({ health: 'failing', poll_failures: 1 });
  }, 120_000);
});

describe('(5) an annotated tag re-created on the same commit', () => {
  it('is nothing: no verification, the tag keeps its first tag object, the version is unchanged', async () => {
    const { f, s, repo } = await listed();
    const r = await repo.release('1.0.0', { annotated: true });
    await pollAndDrain(f, s.seedId);
    const before = await tagRow(s.seedId, 'v1.0.0');
    const v = await versionRow(s.seedId, '1.0.0');
    f.clock.advanceSeconds(60);
    const again = await repo.tag('v1.0.0', r.commit, true, 'Other words\n');
    expect(again).not.toBe(r.oid);
    const ran = await pollAndDrain(f, s.seedId);
    expect(ran.map((x) => x.job.kind)).toEqual(['poll']);
    expect({ ...(await tagRow(s.seedId, 'v1.0.0')), last_seen_at: 0 }).toEqual({ ...before, last_seen_at: 0 });
    expect(await versionRow(s.seedId, '1.0.0')).toEqual(v);
    expect(await all('SELECT id FROM tag_events WHERE seed_id = ?', s.seedId)).toEqual([]);
    expect(f.notifier.events).toEqual([]);
  }, 120_000);
});

describe('(6) two tags of one version', () => {
  it('at one commit: one version, the second tag recorded as an alias', async () => {
    const { f, s, repo } = await listed();
    const r = await repo.release('1.2.0');
    await repo.tag('1.2.0', r.commit);
    await pollAndDrain(f, s.seedId);
    expect(await all('SELECT id FROM versions WHERE seed_id = ?', s.seedId)).toHaveLength(1);
    const tags = await all<{ tag: string; state: string; alias_of: number | null }>('SELECT tag, state, alias_of FROM tags WHERE seed_id = ? ORDER BY tag', s.seedId);
    expect(tags.map((t) => t.state)).toEqual(['recorded', 'recorded']);
    expect(tags.filter((t) => t.alias_of !== null)).toHaveLength(1);
  }, 120_000);

  it('at two commits: the first recorded wins, the second is conflict and flagged', async () => {
    const { f, s, repo } = await listed();
    const a = await repo.release('1.2.0');
    await pollAndDrain(f, s.seedId);
    f.clock.advanceSeconds(60);
    const b = await repo.commit('1.2.0', { files: [{ path: 'c.md', content: 'c' }] });
    await repo.tag('1.2.0', b);
    await pollAndDrain(f, s.seedId);
    expect(await versionRow(s.seedId, '1.2.0')).toMatchObject({ commit_oid: a.commit });
    expect(await tagRow(s.seedId, '1.2.0')).toMatchObject({ state: 'conflict', reason: 'conflict' });
    expect(await all('SELECT kind, old_commit, new_commit FROM tag_events WHERE seed_id = ?', s.seedId)).toEqual([{ kind: 'conflict', old_commit: a.commit, new_commit: b }]);
  }, 120_000);
});

describe('(7) a manifest that names another seed or version', () => {
  it('is rejected with the code, never retried, and a tag the owner just pushed is told once', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId); // the first listing
    f.clock.advanceSeconds(60);
    await repo.release('1.1.0', { manifestVersion: '1.0.9' });
    await repo.release('1.2.0', { name: 'someone/else' });
    await pollAndDrain(f, s.seedId);
    expect(await tagRow(s.seedId, 'v1.1.0')).toMatchObject({ state: 'rejected', reason: 'manifest_version_mismatch' });
    expect(await tagRow(s.seedId, 'v1.2.0')).toMatchObject({ state: 'rejected', reason: 'manifest_name_mismatch' });
    expect(f.notifier.mailsOf('tag_rejected').map((m) => m.event.stateKey).sort()).toEqual(['manifest_name_mismatch', 'manifest_version_mismatch']);
    expect(f.notifier.mailsOf('tag_rejected')[0]?.mail.text).not.toMatch(/never stored/);
    // never retried: the next reads and the housekeeping queue no verification
    f.clock.advanceSeconds(7 * 86_400);
    await run('UPDATE seeds SET tag_set_hash = NULL WHERE id = ?', s.seedId);
    await housekeeping(f.deps, env);
    const ran = await pollAndDrain(f, s.seedId);
    expect(ran.filter((r) => r.job.kind === 'verify')).toEqual([]);
  }, 120_000);

  it('an old tag of the first listing that is not a seed is rejected quietly (no notice)', async () => {
    const { f, s, repo } = await listed();
    const c = await repo.repo.commit({ tree: await repo.repo.fromFiles([{ path: 'README.md', content: 'before the seed' }]), date: 1 });
    await repo.tag('v0.1.0', c);
    await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId);
    expect(await tagRow(s.seedId, 'v0.1.0')).toMatchObject({ state: 'rejected', reason: 'not_a_seed' });
    expect(f.notifier.mailsOf('tag_rejected')).toEqual([]);
  }, 120_000);
});

describe('(8) a host error during verification', () => {
  it('is retry with growing delays (the housekeeping queues each one when due), then rejected host_unavailable', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    // the tag list works; the fetch of objects answers 503
    f.gitFetcher.host.respond = (req) => (req.method === 'POST' && new TextDecoder().decode(req.body).includes('command=fetch') ? response(503, utf8.encode('busy')) : undefined);
    await pollAndDrain(f, s.seedId);
    const delays: number[] = [];
    for (let i = 0; i < 10; i++) {
      const t = await tagRow(s.seedId, 'v1.0.0');
      if (t?.state !== 'retry') break;
      delays.push((t.next_attempt_at as number) - f.clock.nowSeconds());
      f.clock.setSeconds(t.next_attempt_at as number);
      expect((await housekeeping(f.deps, env)).retried).toBe(1);
      await drain(f);
    }
    expect(delays).toEqual([600, 1200, 2400, 4800, 9600]);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'rejected', reason: 'host_unavailable', attempts: 6 });
    expect(await all('SELECT id FROM versions WHERE seed_id = ?', s.seedId)).toEqual([]);
  }, 120_000);
});

describe('(9) the first listing of a seed with many old tags', () => {
  it('200 tags, backfill_max_versions 50: 50 verified, 150 skipped_backfill; an ask for one of the 150 verifies it', async () => {
    const f = gitDeps({ backfill_max_versions: 50, verify_per_poll: 50 });
    const s = await addSeed();
    const repo = new Repo(f, s);
    for (let i = 0; i < 200; i++) await repo.release(`1.${i}.0`);
    await pollAndDrain(f, s.seedId);
    const states = await all<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM tags WHERE seed_id = ? GROUP BY state ORDER BY state', s.seedId);
    expect(states).toEqual([{ state: 'recorded', n: 50 }, { state: 'skipped_backfill', n: 150 }]);
    expect(await one('SELECT MIN(version) AS lo FROM versions WHERE seed_id = ?', s.seedId)).toEqual({ lo: '1.150.0' });

    const answer = await ask(f.deps, env.DB, s.seedId, '1.7.0');
    expect(answer).toEqual({ state: 'pending', queued: true });
    expect(await ask(f.deps, env.DB, s.seedId, '1.7.0')).toEqual({ state: 'pending', queued: false }); // one verification, however many ask
    await drain(f);
    expect(await tagRow(s.seedId, 'v1.7.0')).toMatchObject({ state: 'recorded' });
    expect(await ask(f.deps, env.DB, s.seedId, '1.7.0')).toEqual({ state: 'listed' });
    expect(await one("SELECT COUNT(*) AS n FROM tags WHERE seed_id = ? AND state = 'skipped_backfill'", s.seedId)).toEqual({ n: 149 });
  }, 120_000);

  it('with the default verify_per_poll (10) the 50 are verified ten a read, the newest first', async () => {
    const f = gitDeps({ backfill_max_versions: 30 });
    const s = await addSeed();
    const repo = new Repo(f, s);
    for (let i = 0; i < 40; i++) await repo.release(`2.${i}.0`);
    await pollAndDrain(f, s.seedId);
    expect(await all('SELECT version FROM versions WHERE seed_id = ?', s.seedId)).toHaveLength(10);
    expect(await one('SELECT MIN(version) AS lo FROM versions WHERE seed_id = ?', s.seedId)).toEqual({ lo: '2.30.0' });
    for (let i = 0; i < 3; i++) {
      f.clock.advanceSeconds(3600);
      await pollAndDrain(f, s.seedId);
    }
    expect(await all('SELECT version FROM versions WHERE seed_id = ?', s.seedId)).toHaveLength(30);
  }, 120_000);

  it('an ask for a version whose tag waits behind verify_per_poll verifies it now, once however many ask', async () => {
    const f = gitDeps();
    const s = await addSeed();
    const repo = new Repo(f, s);
    for (let i = 0; i < 30; i++) await repo.release(`3.${i}.0`);
    await pollAndDrain(f, s.seedId);
    expect(await one("SELECT COUNT(*) AS n FROM tags WHERE seed_id = ? AND state = 'seen'", s.seedId)).toEqual({ n: 20 });
    const answers = await Promise.all(Array.from({ length: 10 }, () => ask(f.deps, env.DB, s.seedId, '3.0.0')));
    expect(answers.filter((a) => a.state === 'pending' && a.queued)).toHaveLength(1);
    expect(answers.every((a) => a.state === 'pending')).toBe(true);
    await drain(f);
    expect(await tagRow(s.seedId, 'v3.0.0')).toMatchObject({ state: 'recorded' });
    expect(await ask(f.deps, env.DB, s.seedId, '3.0.0')).toEqual({ state: 'listed' });
  }, 120_000);

  it('an ask for an unseen version reads the repository at once (one read for many asks) and verifies it even past the backfill cap', async () => {
    const f = gitDeps({ backfill_max_versions: 1 });
    const s = await addSeed();
    const repo = new Repo(f, s);
    await repo.release('1.0.0');
    await repo.release('2.0.0');
    const answers = await Promise.all(Array.from({ length: 20 }, () => ask(f.deps, env.DB, s.seedId, '1.0.0')));
    expect(answers.filter((a) => a.state === 'reading' && a.queued)).toHaveLength(1);
    await drain(f);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'recorded' });
    expect(await ask(f.deps, env.DB, s.seedId, 'v1.0')).toEqual({ state: 'invalid_version' });
    expect(await ask(f.deps, env.DB, 999_999, '1.0.0')).toEqual({ state: 'not_listed' });
  }, 120_000);
});

describe('(10) pre-release tags', () => {
  it('are recorded with is_pre', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.3.0-pre.2');
    await pollAndDrain(f, s.seedId);
    expect(await versionRow(s.seedId, '1.3.0-pre.2')).toMatchObject({ is_pre: 1 });
  }, 120_000);
});

describe('(12) a repeated message is harmless', () => {
  it('two polls of one message at once read once (the lease); a verify delivered twice records one version and one leaf', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    const lease = (await requestPoll(f.deps, env.DB, s.seedId, 'refresh')) as { queued: true; lease: number };
    expect(lease.queued).toBe(true);
    const [msg] = f.jobs.take();
    const outs = await Promise.all([runJob(msg!, env, f.deps), runJob(msg!, env, f.deps)]);
    expect(outs.map((o) => (o as { status: string }).status).sort()).toEqual(['applied', 'dropped']);
    // and a poll delivered again afterwards re-reads an unchanged repository: nothing more is recorded or queued
    const verifies = f.jobs.take();
    expect(verifies).toHaveLength(1);
    expect((await runJob(msg!, env, f.deps)) as { status: string }).toMatchObject({ status: 'unchanged' });
    expect(f.jobs.take()).toEqual([]);
    const verify = verifies[0]!;
    await Promise.all([runJob(verify, env, f.deps), runJob(verify, env, f.deps)]);
    await runJob(verify, env, f.deps);
    expect(await all('SELECT id FROM versions WHERE seed_id = ?', s.seedId)).toHaveLength(1);
    expect(await all('SELECT idx FROM log_entries WHERE seed_id = ?', s.seedId)).toHaveLength(1);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'recorded', alias_of: null });
  }, 120_000);
});

describe('(13) an unchanged tag set costs one write', () => {
  it('one UPDATE of the seed (the next poll time), nothing else', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId);
    f.clock.advanceSeconds(86_400);
    const counted = countingDb(env.DB);
    const out = await pollSeed(f.deps, counted.db, { seedId: s.seedId, lease: 0, reason: 'schedule' });
    expect(out).toEqual({ status: 'unchanged', queued: 0 });
    // the lease is the one conditional UPDATE every job takes; the read's own result is ONE write
    expect(counted.writes).toEqual(['UPDATE seeds SET', 'UPDATE seeds SET']);
    expect(await one('SELECT lease_until, last_ok_poll_at FROM seeds WHERE id = ?', s.seedId)).toEqual({ lease_until: 0, last_ok_poll_at: f.clock.nowSeconds() });
  }, 120_000);
});

describe('(18) the version leaf is in the same transaction as the version row', () => {
  it('a recording refused by the leaf limit leaves neither the version nor the leaf, and is recorded later with both', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    await run("INSERT INTO settings (key, value, updated_at) VALUES ('log_leaves_per_day_max', '0', 1) ON CONFLICT (key) DO UPDATE SET value = '0'");
    try {
      await pollAndDrain(f, s.seedId);
      expect(await all('SELECT id FROM versions WHERE seed_id = ?', s.seedId)).toEqual([]);
      expect(await all('SELECT idx FROM log_entries WHERE seed_id = ?', s.seedId)).toEqual([]);
      expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'retry', reason: 'log_leaves_per_day' });
    } finally {
      await run("DELETE FROM settings WHERE key = 'log_leaves_per_day_max'");
    }
    f.clock.advanceSeconds(3600);
    await housekeeping(f.deps, env);
    await drain(f);
    const v = await versionRow(s.seedId, '1.0.0');
    expect(v).not.toBeNull();
    expect(await one('SELECT COUNT(*) AS n FROM log_entries WHERE seed_id = ?', s.seedId)).toEqual({ n: 1 });
  }, 120_000);
});

describe('limits and odd answers', () => {
  it('too many tags: a flag the owner sees, what is held stays, not a failure of health', async () => {
    const f = gitDeps({ tags_max: 3 });
    const s = await addSeed();
    const repo = new Repo(f, s);
    await repo.release('1.0.0');
    await pollAndDrain(f, s.seedId);
    for (let i = 1; i < 5; i++) await repo.release(`1.${i}.0`);
    f.clock.advanceSeconds(3600);
    const ran = await pollAndDrain(f, s.seedId);
    expect(ran[0]?.out).toMatchObject({ status: 'flagged', flag: 'too_many_tags' });
    expect(await one('SELECT flags, health FROM seeds WHERE id = ?', s.seedId)).toEqual({ flags: '["too_many_tags"]', health: 'ok' });
    expect(await all('SELECT tag FROM tags WHERE seed_id = ?', s.seedId)).toHaveLength(1);
  }, 120_000);

  it('read-only (29.3): new tags are not inserted and the next read sees them as new', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    await run('UPDATE service_state SET read_only = 1 WHERE id = 1');
    try {
      const ran = await pollAndDrain(f, s.seedId);
      expect(ran[0]?.out).toMatchObject({ status: 'applied', recorded: 0, deferred: 1 });
      expect(await one('SELECT tag_set_hash, first_read_at FROM seeds WHERE id = ?', s.seedId)).toEqual({ tag_set_hash: null, first_read_at: null }); // not the seed's first read
    } finally {
      await run('UPDATE service_state SET read_only = 0 WHERE id = 1');
    }
    f.clock.advanceSeconds(3600);
    await pollAndDrain(f, s.seedId);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'recorded' });
  }, 120_000);

  it('a first read refused for too many tags is not the first listing: the next read still applies the backfill cap and tells nothing', async () => {
    const f = gitDeps({ tags_max: 5, backfill_max_versions: 2 });
    const s = await addSeed();
    const repo = new Repo(f, s);
    for (let i = 0; i < 6; i++) await repo.release(`1.${i}.0`);
    const first = await pollAndDrain(f, s.seedId);
    expect(first[0]?.out).toMatchObject({ status: 'flagged' });
    expect(await one('SELECT first_read_at, last_new_tag_at FROM seeds WHERE id = ?', s.seedId)).toEqual({ first_read_at: null, last_new_tag_at: null });
    repo.untag('v1.0.0'); // the owner trims the list under the limit
    f.clock.advanceSeconds(3600);
    await pollAndDrain(f, s.seedId);
    expect(await all<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM tags WHERE seed_id = ? GROUP BY state ORDER BY state', s.seedId)).toEqual([{ state: 'recorded', n: 2 }, { state: 'skipped_backfill', n: 3 }]);
    expect(await one('SELECT first_read_at, last_new_tag_at FROM seeds WHERE id = ?', s.seedId)).toEqual({ first_read_at: f.clock.nowSeconds(), last_new_tag_at: null });
  }, 120_000);

  it('a 429 backs the whole host off and counts against no one', async () => {
    const { f, s, repo } = await listed();
    await repo.release('1.0.0');
    f.gitFetcher.host.respond = () => response(429, utf8.encode('slow down'), { 'retry-after': '1800' });
    const ran = await pollAndDrain(f, s.seedId);
    expect(ran[0]?.out).toEqual({ status: 'backoff', until: f.clock.nowSeconds() + 1800 });
    expect(await one('SELECT health, poll_failures, next_poll_at FROM seeds WHERE id = ?', s.seedId)).toEqual({ health: 'ok', poll_failures: 0, next_poll_at: f.clock.nowSeconds() + 1800 });
    expect(await one("SELECT window_start FROM rate_counters WHERE key = 'host_wait:git.test'")).toEqual({ window_start: f.clock.nowSeconds() + 1800 });
  }, 120_000);

  it('a gone tag waiting for its verification is not verified until it comes back', async () => {
    const { f, s, repo } = await listed();
    const r = await repo.release('1.0.0');
    await f.jobs.send([pollMsg(s.seedId)]);
    const polls = f.jobs.take();
    for (const p of polls) await runJob(p, env, f.deps);
    const verify = f.jobs.take();
    repo.untag('v1.0.0');
    f.clock.advanceSeconds(60);
    await pollAndDrain(f, s.seedId);
    for (const v of verify) expect(await runJob(v, env, f.deps)).toEqual({ status: 'skipped', why: 'gone' });
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'seen' });
    await repo.tag('v1.0.0', r.commit);
    f.clock.advanceSeconds(3600);
    await pollAndDrain(f, s.seedId);
    expect(await tagRow(s.seedId, 'v1.0.0')).toMatchObject({ state: 'recorded', gone_at: null });
  }, 120_000);
});

describe('the consumer: retries with backoff, then the dead-letter queue', () => {
  it('a job that throws is retried with a doubling delay and dead-lettered after queue_max_retries', async () => {
    const { f, s } = await listed();
    f.deps.tagSource = { listTags: async () => Promise.reject(new TypeError('adapter bug')) };
    const calls: string[] = [];
    for (const attempts of [1, 2, 6]) {
      const message = {
        id: `m${attempts}`,
        timestamp: new Date(0),
        attempts,
        body: pollMsg(s.seedId),
        ack: () => calls.push(`ack${attempts}`),
        retry: (o?: { delaySeconds?: number }) => calls.push(`retry${attempts}:${o?.delaySeconds}`),
      };
      await handleQueue({ queue: 'q', messages: [message], ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>, env, f.deps);
    }
    expect(calls).toEqual(['retry1:30', 'retry2:60', 'ack6']);
    expect(f.deadLetters.sent).toEqual([{ message: pollMsg(s.seedId), why: 'TypeError' }]);
    expect(await one('SELECT lease_until FROM seeds WHERE id = ?', s.seedId)).toEqual({ lease_until: 0 });
  }, 120_000);
});
