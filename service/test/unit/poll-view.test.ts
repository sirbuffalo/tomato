// Refresh on view (architecture 8.4, D175a) and the other triggers that bypass the schedule (`refresh`, `publish`, `ask`): stage 3 acceptance 15.
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { runJob } from '../../src/jobs/consumer';
import { pollSeed } from '../../src/poll/poll';
import { requestPoll, viewRefresh, viewTrigger } from '../../src/poll/triggers';
import { memorySettings } from '../../src/settings';
import type { TagReadResult } from '../../src/seams/tag-source';
import { fakeDeps } from '../fakes/deps';
import { START, addOwner, all, one, run } from './poll-helpers';

const HOUR = 3_600;
const DAY = 86_400;

function setup(settings: Record<string, unknown> = {}) {
  const f = fakeDeps(memorySettings(settings));
  const answer: { value: TagReadResult } = { value: { ok: true, tags: [] } };
  f.deps.tagSource = { listTags: async () => answer.value };
  return { f, answer };
}

async function stale(count: number, o: { host?: string; status?: string; lastOk?: number | null; nextViewOk?: number; failures?: number } = {}): Promise<number[]> {
  await run("INSERT INTO settings (key, value, updated_at) VALUES ('package_cap', '100000', 1) ON CONFLICT (key) DO NOTHING");
  const owner = await addOwner();
  const ids: number[] = [];
  const statements = Array.from({ length: count }, (_, i) => {
    const name = `v${i}x${Math.random().toString(36).slice(2, 8)}`;
    const host = o.host ?? `h${i % 7}.test`;
    return env.DB.prepare(
      `INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at, host, last_ok_poll_at, next_view_refresh_ok_at, view_refresh_failures, poll_interval_s, next_poll_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 86400, ?) RETURNING id`,
    ).bind(owner.id, name, name, `https://${host}/${name}`, `https://${host}/${name}`, o.status ?? 'active', START, host, o.lastOk === undefined ? START - HOUR : o.lastOk, o.nextViewOk ?? 0, o.failures ?? 0, START + 10 * DAY);
  }, 120_000);
  for (let i = 0; i < statements.length; i += 50) for (const r of await env.DB.batch(statements.slice(i, i + 50))) ids.push((r.results[0] as { id: number }).id);
  return ids;
}

// the tests of this file share one database: each starts with no rate counters (the per-minute and per-hour windows)
beforeEach(async () => {
  await run('DELETE FROM rate_counters');
});

const view = (f: ReturnType<typeof fakeDeps>, seedId: number, ip = 'ip-a', method = 'GET') => viewRefresh(f.deps, env.DB, { seedId, method, ipKey: ip });

describe('(15) refresh on view', () => {
  it('a view of a fresh seed queues nothing; of a stale one, one poll, which moves the seed\'s clock', async () => {
    const { f } = setup();
    const [fresh] = await stale(1, { lastOk: START - 60 });
    const [old] = await stale(1);
    expect(await view(f, fresh as number)).toEqual({ queued: false, why: 'fresh' });
    expect(f.jobs.history).toEqual([]);
    const r = await view(f, old as number);
    expect(r).toMatchObject({ queued: true });
    expect(f.jobs.history.map((q) => q.body)).toEqual([{ kind: 'poll', seedId: old, lease: START + 600, reason: 'view' }]);
    const row = await one<{ lease_until: number; next_poll_at: number; next_view_refresh_ok_at: number; last_viewed_at: number }>('SELECT lease_until, next_poll_at, next_view_refresh_ok_at, last_viewed_at FROM seeds WHERE id = ?', old);
    expect(row).toEqual({ lease_until: START + 600, next_poll_at: START + DAY, next_view_refresh_ok_at: START + 300, last_viewed_at: START });
  }, 120_000);

  it('100 concurrent views of one seed cause ONE poll', async () => {
    const { f } = setup();
    const [id] = await stale(1);
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => view(f, id as number, `ip-${i % 10}`)));
    expect(results.filter((r) => r.queued)).toHaveLength(1);
    expect(f.jobs.history).toHaveLength(1);
    // and the counts are for polls queued, not views: one per-IP count and one global count were taken
    expect(await all("SELECT key, count FROM rate_counters WHERE key LIKE 'view_poll%' ORDER BY key")).toEqual([
      { key: expect.stringContaining('view_poll_all'), count: 1 },
      { key: expect.stringContaining('view_poll_ip'), count: 1 },
    ]);
  }, 120_000);

  it('a pending, suspended, withdrawn or taken-down seed is never refreshed by a view, nor is a HEAD', async () => {
    const { f } = setup();
    for (const status of ['pending', 'suspended', 'withdrawn', 'taken_down']) {
      const [id] = await stale(1, { status });
      expect(await view(f, id as number)).toEqual({ queued: false, why: 'not_listed' });
    }
    const [id] = await stale(1);
    expect(await view(f, id as number, 'ip', 'HEAD')).toEqual({ queued: false, why: 'not_get' });
    expect(await view(f, 987_654_321)).toEqual({ queued: false, why: 'not_listed' });
    expect(f.jobs.history).toEqual([]);
  }, 120_000);

  it('the per-seed gap holds, and grows with consecutive failures (doubling up to the floor)', async () => {
    const { f } = setup();
    const [id] = await stale(1);
    expect(await view(f, id as number)).toMatchObject({ queued: true });
    f.clock.advanceSeconds(200);
    expect(await view(f, id as number)).toEqual({ queued: false, why: 'gap' });
    // release the lease as a finished poll would, and wait the gap
    await run('UPDATE seeds SET lease_until = 0 WHERE id = ?', id);
    f.clock.advanceSeconds(101);
    expect(await view(f, id as number)).toMatchObject({ queued: true });

    const gaps: number[] = [];
    for (const failures of [0, 1, 2, 3, 6, 40]) {
      const [x] = await stale(1, { failures });
      const t = f.clock.nowSeconds();
      await view(f, x as number, `ip-gap-${failures}`);
      gaps.push(((await one<{ n: number }>('SELECT next_view_refresh_ok_at AS n FROM seeds WHERE id = ?', x))?.n as number) - t);
    }
    expect(gaps).toEqual([300, 600, 1200, 2400, 19_200, DAY]);
  }, 120_000);

  it('a failed poll counts like any poll, so its failures lengthen the gap', async () => {
    const { f, answer } = setup();
    const [id] = await stale(1);
    answer.value = { ok: false, error: 'unreachable' };
    await view(f, id as number);
    const msg = f.jobs.take()[0]!;
    await runJob(msg, env, f.deps);
    expect(await one('SELECT view_refresh_failures AS n, poll_failures AS p, health FROM seeds WHERE id = ?', id)).toEqual({ n: 1, p: 1, health: 'failing' });
    answer.value = { ok: true, tags: [] };
    await pollSeed(f.deps, env.DB, { seedId: id as number, lease: 0, reason: 'schedule' });
    expect(await one('SELECT view_refresh_failures AS n FROM seeds WHERE id = ?', id)).toEqual({ n: 0 });
  }, 120_000);

  it('the per-IP and global limits stop a flood: 1,000 views from 10 addresses', async () => {
    const { f } = setup({ view_poll_per_minute: 100_000, view_poll_per_ip_per_hour: 20, host_reads_per_minute: 100_000 });
    const ids = await stale(1000);
    const results = await Promise.all(Array.from({ length: 10 }, async (_, ip) => {
      const out = [];
      for (let k = 0; k < 100; k++) out.push(await view(f, ids[ip * 100 + k] as number, `ip-${ip}`));
      return out;
    }));
    const flat = results.flat();
    expect(flat.filter((r) => r.queued)).toHaveLength(200); // 20 an hour per address
    expect(flat.filter((r) => !r.queued && r.why === 'ip_limit')).toHaveLength(800);
    expect(await one('SELECT COUNT(*) AS n FROM seeds WHERE lease_until > 0 AND id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))).toEqual({ n: 200 }); // a refused view gave its lease back

    const g = setup({ view_poll_per_minute: 30, view_poll_per_ip_per_hour: 100_000, host_reads_per_minute: 100_000 });
    g.f.clock.advanceSeconds(DAY); // a new window for every counter
    const fresh = await stale(300);
    const r2 = [];
    for (let i = 0; i < 300; i++) r2.push(await view(g.f, fresh[i] as number, `ip-${i % 10}`));
    expect(r2.filter((r) => r.queued)).toHaveLength(30);
    expect(r2.filter((r) => !r.queued && r.why === 'global_limit').length).toBeGreaterThan(200);
  }, 120_000);

  it('an empty host bucket queues nothing (and gives the lease and the counts back)', async () => {
    const { f } = setup({ 'host_reads_per_minute.crowded.test': 1 });
    const [a, b] = await stale(2, { host: 'crowded.test' });
    expect(await view(f, a as number)).toMatchObject({ queued: true });
    expect(await view(f, b as number)).toEqual({ queued: false, why: 'host_busy' });
    expect(await one('SELECT lease_until FROM seeds WHERE id = ?', b)).toEqual({ lease_until: 0 });
    expect(f.jobs.history).toHaveLength(1);
    f.clock.advanceSeconds(60); // the next minute's bucket
    expect(await view(f, b as number)).toMatchObject({ queued: true });
  }, 120_000);

  it('the page\'s answer never awaits the poll: the trigger returns at once and the work goes to waitUntil', async () => {
    const { f } = setup();
    const [id] = await stale(1);
    let release: () => void = () => undefined;
    f.jobs.send = () => new Promise<void>((resolve) => (release = resolve)); // a queue that never answers
    const pending: Promise<unknown>[] = [];
    const t0 = performance.now();
    viewTrigger(f.deps, env.DB, { waitUntil: (p) => pending.push(p) }, { seedId: id as number, method: 'GET', ipKey: 'ip' });
    expect(pending).toHaveLength(1);
    expect(performance.now() - t0).toBeLessThan(50);
    release(); // the queue answers later; the request has long been answered
    await Promise.race([pending[0], new Promise((r) => setTimeout(r, 2000))]);
    // a failure inside the background work is logged, not thrown at anyone
    const bad = setup();
    bad.f.jobs.send = async () => Promise.reject(new Error('queue down'));
    const [id2] = await stale(1);
    const p2: Promise<unknown>[] = [];
    viewTrigger(bad.f.deps, env.DB, { waitUntil: (p) => p2.push(p) }, { seedId: id2 as number, method: 'GET', ipKey: 'ip2' });
    await expect(p2[0]).resolves.toBeUndefined();
    expect(bad.f.log.lines.join('\n')).toContain('view.refresh_failed');
    expect(await one('SELECT lease_until FROM seeds WHERE id = ?', id2)).toEqual({ lease_until: 0 }); // the lease went back
  }, 120_000);

  it('a view is remembered (a time only) for the warm tier, at most once an hour', async () => {
    const { f } = setup();
    const [id] = await stale(1, { lastOk: START });
    await view(f, id as number);
    expect((await one<{ t: number }>('SELECT last_viewed_at AS t FROM seeds WHERE id = ?', id))?.t).toBe(START);
    f.clock.advanceSeconds(600);
    await view(f, id as number);
    expect((await one<{ t: number }>('SELECT last_viewed_at AS t FROM seeds WHERE id = ?', id))?.t).toBe(START);
    f.clock.advanceSeconds(3600);
    await view(f, id as number);
    expect((await one<{ t: number }>('SELECT last_viewed_at AS t FROM seeds WHERE id = ?', id))?.t).toBe(START + 4200);
  }, 120_000);
});

describe('refresh and publish: now, once a minute per seed, under the lease and the host bucket', () => {
  it('queue one poll; a second within refresh_cooldown_s of the last read, or while one runs, is refused', async () => {
    const { f } = setup();
    const [id] = await stale(1);
    expect(await requestPoll(f.deps, env.DB, id as number, 'refresh')).toMatchObject({ queued: true });
    expect(await requestPoll(f.deps, env.DB, id as number, 'publish')).toEqual({ queued: false, why: 'cooldown_or_busy' }); // its lease is held
    await runJob(f.jobs.take()[0]!, env, f.deps); // the poll runs and sets last_poll_at
    f.clock.advanceSeconds(30);
    expect(await requestPoll(f.deps, env.DB, id as number, 'refresh')).toEqual({ queued: false, why: 'cooldown_or_busy' });
    f.clock.advanceSeconds(31);
    expect(await requestPoll(f.deps, env.DB, id as number, 'refresh')).toMatchObject({ queued: true });
    expect(await requestPoll(f.deps, env.DB, 777_777, 'refresh')).toEqual({ queued: false, why: 'not_listed' });
  }, 120_000);

  it('a hundred at once make one read; a failing queue gives the lease back', async () => {
    const { f } = setup();
    const [id] = await stale(1);
    const rs = await Promise.all(Array.from({ length: 100 }, () => requestPoll(f.deps, env.DB, id as number, 'refresh')));
    expect(rs.filter((r) => r.queued)).toHaveLength(1);
    const [id2] = await stale(1);
    f.jobs.failNext();
    await expect(requestPoll(f.deps, env.DB, id2 as number, 'refresh')).rejects.toThrow(/fake queue/);
    expect(await one('SELECT lease_until FROM seeds WHERE id = ?', id2)).toEqual({ lease_until: 0 });
  }, 120_000);
});
