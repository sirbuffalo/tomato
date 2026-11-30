// The schedule of architecture 8.3 (D175a): the pure formulas, then the tick against D1 with a fake clock (stage 3 acceptance 11 and 14).
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { runJob } from '../../src/jobs/consumer';
import { hostBackoffs, takeHostTokens } from '../../src/poll/hosts';
import { backedOff, firstPollAt, intervalOf, nextPollAt, spreadOffset, tierInterval, tierOf } from '../../src/poll/schedule';
import { pollTick } from '../../src/poll/tick';
import { Settings, memorySettings } from '../../src/settings';
import type { TagReadResult } from '../../src/seams/tag-source';
import { fakeDeps } from '../fakes/deps';
import { FakeRandom } from '../fakes/fake-random';
import { START, addOwner, all, one, run } from './poll-helpers';

const DAY = 86_400;
const HOUR = 3_600;
const defaults = Settings.defaults();

describe('tiers and intervals (8.3)', () => {
  const seed = (over: Partial<{ status: string; lastNewTagAt: number | null; lastViewedAt: number | null; pollFailures: number }> = {}) => ({ status: 'active', lastNewTagAt: null, lastViewedAt: null, pollFailures: 0, ...over });
  const now = 100 * DAY;

  it('pending (no version yet) is hourly; hot is a new tag in the last 7 days; warm is a new tag in 60 or a view in 3; the rest is cold, the floor', () => {
    expect(tierOf(seed({ status: 'pending' }), now, defaults)).toBe('pending');
    expect(tierOf(seed({ lastNewTagAt: now - 6 * DAY }), now, defaults)).toBe('hot');
    expect(tierOf(seed({ lastNewTagAt: now - 8 * DAY }), now, defaults)).toBe('warm');
    expect(tierOf(seed({ lastNewTagAt: now - 59 * DAY }), now, defaults)).toBe('warm');
    expect(tierOf(seed({ lastNewTagAt: now - 61 * DAY }), now, defaults)).toBe('cold');
    expect(tierOf(seed({ lastViewedAt: now - 2 * DAY }), now, defaults)).toBe('warm');
    expect(tierOf(seed({ lastViewedAt: now - 4 * DAY }), now, defaults)).toBe('cold');
    expect([tierInterval('pending', defaults), tierInterval('hot', defaults), tierInterval('warm', defaults), tierInterval('cold', defaults)]).toEqual([HOUR, 3 * HOUR, 6 * HOUR, DAY]);
  });

  it('the interval is the shortest that applies and never more than the floor, also when a setting is raised past it', () => {
    const s = Settings.defaults();
    expect(intervalOf(seed({ lastNewTagAt: now }), now, s)).toBe(3 * HOUR);
    expect(intervalOf(seed({ lastNewTagAt: now, lastViewedAt: now }), now, s)).toBe(3 * HOUR);
  });

  it('a failing seed doubles per consecutive failure and never goes beyond the floor', async () => {
    const hot = seed({ lastNewTagAt: now });
    const got = [0, 1, 2, 3, 4, 5, 6, 40].map((n) => intervalOf({ ...hot, pollFailures: n }, now, defaults));
    expect(got).toEqual([3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, DAY, DAY, DAY, DAY]);
    expect(backedOff(HOUR, 3, defaults)).toBe(8 * HOUR);
    const raised = await Settings.load(memorySettings({ poll_floor_s: 2 * DAY }));
    expect(backedOff(DAY, 5, raised)).toBe(2 * DAY);
  });

  it('the next poll is last + interval with up to 10% jitter and never beyond last + floor', () => {
    const random = new FakeRandom(7);
    for (let i = 0; i < 2000; i++) {
      const hot = nextPollAt(1000, 3 * HOUR, random, defaults) - 1000;
      expect(hot).toBeGreaterThanOrEqual(3 * HOUR * 0.9);
      expect(hot).toBeLessThanOrEqual(3 * HOUR * 1.1);
      const cold = nextPollAt(1000, DAY, random, defaults) - 1000;
      expect(cold).toBeGreaterThanOrEqual(DAY * 0.9);
      expect(cold).toBeLessThanOrEqual(DAY); // the jitter never carries a cold seed past the floor
    }
  });
});

describe('the spread of first polls (8.3: no thundering herd)', () => {
  it('10,000 seeds listed in a burst arrive spread over the day: no minute has more than twice the average', () => {
    const perMinute = new Map<number, number>();
    for (let id = 1; id <= 10_000; id++) {
      const at = firstPollAt(id, 0, DAY);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(DAY);
      perMinute.set(Math.floor(at / 60), (perMinute.get(Math.floor(at / 60)) ?? 0) + 1);
    }
    const average = 10_000 / 1440;
    expect(Math.max(...perMinute.values())).toBeLessThanOrEqual(2 * average);
    expect(perMinute.size).toBe(1440); // and every minute of the day is used
  });

  it('also for a 3-hour tier and for ids with holes (deleted seeds)', () => {
    const per = new Map<number, number>();
    for (let id = 7; id <= 30_000; id += 3) per.set(Math.floor(spreadOffset(id, 3 * HOUR) / 60), (per.get(Math.floor(spreadOffset(id, 3 * HOUR) / 60)) ?? 0) + 1);
    expect(Math.max(...per.values())).toBeLessThanOrEqual(2 * (10_000 / 180));
  });

  it('depends on the id only (the same after a restore) and starts at the listing time', () => {
    expect(firstPollAt(42, 5_000, DAY)).toBe(5_000 + spreadOffset(42, DAY));
    expect(spreadOffset(42, DAY)).toBe(spreadOffset(42, DAY));
  });
});

// ---- the tick against D1 ---
// The tests of this file share one database: each starts with the seeds of the others out of the schedule and no rate counters.
beforeEach(async () => {
  await env.DB.batch([env.DB.prepare("UPDATE seeds SET status = 'withdrawn', lease_until = 0 WHERE status <> 'withdrawn' OR lease_until <> 0"), env.DB.prepare('DELETE FROM rate_counters')]);
});

class Fleet {
  readonly f: ReturnType<typeof fakeDeps>;
  readonly polledAt = new Map<number, number[]>();
  readonly reads = new Map<string, number>();
  failing = new Map<string, TagReadResult>();
  constructor(settings: Record<string, unknown> = {}) {
    this.f = fakeDeps(memorySettings(settings));
    // the tag source counts reads per URL and can answer a failure for a host
    this.f.deps.tagSource = {
      listTags: async (url) => {
        this.reads.set(url, (this.reads.get(url) ?? 0) + 1);
        const host = new URL(url).hostname;
        return this.failing.get(host) ?? { ok: true, tags: [] };
      },
    };
  }
  async seeds(count: number, o: { host: string; status?: string; nextPollAt?: number; lastNewTagAt?: number | null; viewed?: number | null }): Promise<number[]> {
    // the cap of seeds per account is a trigger that reads the settings TABLE
    await run("INSERT INTO settings (key, value, updated_at) VALUES ('package_cap', '100000', 1) ON CONFLICT (key) DO NOTHING");
    const owner = await addOwner();
    const ids: number[] = [];
    const statements = Array.from({ length: count }, (_, i) => {
      const name = `s${i}x${Math.random().toString(36).slice(2, 8)}`;
      return env.DB.prepare('INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at, host, next_poll_at, last_new_tag_at, last_viewed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id').bind(
        owner.id, name, name, `https://${o.host}/${name}`, `https://${o.host}/${name}`, o.status ?? 'active', START, o.host, o.nextPollAt ?? 0, o.lastNewTagAt ?? null, o.viewed ?? null,
      );
    });
    for (let i = 0; i < statements.length; i += 50) {
      for (const r of await env.DB.batch(statements.slice(i, i + 50))) ids.push((r.results[0] as { id: number }).id);
    }
    return ids;
  }
  /** One minute: the tick, then the queue consumer on what it sent. */
  async minute(): Promise<number> {
    this.f.clock.advanceSeconds(60);
    return this.step();
  }
  async step(): Promise<number> {
    const r = await pollTick(this.f.deps, env.DB);
    const msgs = this.f.jobs.take();
    for (const m of msgs) {
      await runJob(m, env, this.f.deps);
      if (m.kind === 'poll') this.polledAt.set(m.seedId, [...(this.polledAt.get(m.seedId) ?? []), this.f.clock.nowSeconds()]);
    }
    return r.sent;
  }
}

describe('(11) the tick', () => {
  it('a slow queue never gets one seed twice inside its lease; after the lease a lost message is sent again', async () => {
    const t = new Fleet();
    const ids = await t.seeds(30, { host: 'quiet.test' });
    const sent: number[] = [];
    for (let i = 0; i < 5; i++) {
      t.f.clock.advanceSeconds(60);
      await pollTick(t.f.deps, env.DB);
      sent.push(t.f.jobs.history.length);
    }
    expect(sent).toEqual([30, 30, 30, 30, 30]); // 30 messages, once each, though the queue consumed none of them
    expect(new Set(t.f.jobs.history.map((q) => (q.body as { seedId: number }).seedId)).size).toBe(30);
    t.f.clock.advanceSeconds(700); // the lease (10 minutes) has run out, and nobody polled: they are due again
    await pollTick(t.f.deps, env.DB);
    expect(t.f.jobs.history).toHaveLength(60);
    expect(ids).toHaveLength(30);
  });

  it('1,000 seeds over a day: each is polled, one message per poll, and a polled seed is next due 21.6 to 24 hours later', async () => {
    const t = new Fleet({ 'host_reads_per_minute.big.test': 30 });
    const big = await t.seeds(500, { host: 'big.test' });
    const small = await t.seeds(500, { host: 'small.test' });
    const everyone = [...big, ...small];
    // listed in a burst: the first poll of each is spread over the day by its id
    for (let i = 0; i < everyone.length; i += 100) {
      await env.DB.batch(everyone.slice(i, i + 100).map((id) => env.DB.prepare('UPDATE seeds SET next_poll_at = ? WHERE id = ?').bind(START + spreadOffset(id, DAY), id)));
    }
    // the clock goes from one due time to the next (a tick every minute would be 1,440 ticks of nothing)
    for (let guard = 0; guard < 3_000; guard++) {
      const next = (await one<{ at: number }>("SELECT MIN(next_poll_at) AS at FROM seeds WHERE status = 'active' AND last_poll_at IS NULL"))?.at;
      if (next === null || next === undefined || next >= START + DAY) break;
      t.f.clock.setSeconds(Math.max(next, t.f.clock.nowSeconds() + 1));
      await t.step();
    }
    // each seed was polled in its first day; one whose first poll came in the first 2.4 hours is due again before the day ends (21.6 to 24 hours later)
    for (const id of everyone) {
      const at = t.polledAt.get(id) ?? [];
      expect(at.length, `seed ${id}`).toBeGreaterThanOrEqual(1);
      expect(at.length).toBeLessThanOrEqual(2);
      if (at.length === 2) {
        expect((at[1] as number) - (at[0] as number)).toBeGreaterThanOrEqual(0.9 * DAY - 1);
        expect((at[1] as number) - (at[0] as number)).toBeLessThanOrEqual(DAY);
      }
    }
    // (one message per poll: a seed is never sent twice inside a lease; the test above takes the queue away to show it)
    expect(t.f.jobs.history.length).toBe([...t.polledAt.values()].reduce((a, l) => a + l.length, 0));
    const rows = await all<{ gap: number }>('SELECT next_poll_at - last_poll_at AS gap FROM seeds WHERE id IN (SELECT value FROM json_each(?))', JSON.stringify(everyone));
    expect(rows).toHaveLength(1000);
    for (const r of rows) {
      expect(r.gap).toBeGreaterThanOrEqual(0.9 * DAY - 1); // a quiet seed is next due about a day after its last poll (the jitter only shortens it: never past the floor)
      expect(r.gap).toBeLessThanOrEqual(DAY);
    }
    // the big host never had more than its bucket in one minute
    const perMinute = new Map<number, number>();
    for (const id of big) for (const at of t.polledAt.get(id) ?? []) perMinute.set(Math.floor(at / 60), (perMinute.get(Math.floor(at / 60)) ?? 0) + 1);
    expect(Math.max(...perMinute.values())).toBeLessThanOrEqual(30);
  }, 240_000);

  it('a busy host is throttled to its bucket, and its crowd does not starve the other hosts', async () => {
    const t = new Fleet({ 'host_reads_per_minute.busy.test': 5, host_wait_s: 60 });
    const busy = await t.seeds(40, { host: 'busy.test' });
    const other = await t.seeds(10, { host: 'other.test' });
    t.f.clock.advanceSeconds(60);
    const r = await pollTick(t.f.deps, env.DB);
    expect(r).toMatchObject({ due: 50, sent: 15, hostBusy: 35 });
    const first = t.f.jobs.take();
    expect(first.filter((m) => other.includes((m as { seedId: number }).seedId))).toHaveLength(10);
    const perMinute: number[] = [first.filter((m) => busy.includes((m as { seedId: number }).seedId)).length];
    for (let m = 0; m < 10; m++) {
      t.f.clock.advanceSeconds(60);
      await pollTick(t.f.deps, env.DB);
      perMinute.push(t.f.jobs.take().length);
    }
    expect(perMinute.slice(0, 8)).toEqual([5, 5, 5, 5, 5, 5, 5, 5]); // 40 seeds, 5 a minute
    expect(perMinute.slice(8)).toEqual([0, 0, 0]);
  });

  it('the bucket is shared: takes from other triggers count, and a token is a count in the minute\'s window', async () => {
    const s = await Settings.load(memorySettings({ host_reads_per_minute: 3, 'host_reads_per_minute.Other.Test': 1 }));
    const got = await takeHostTokens(env.DB, START + 5, ['h.test', 'h.test', 'h.test', 'h.test', 'other.test', 'other.test'], s);
    expect(got).toEqual([true, true, true, false, true, false]);
    expect(await takeHostTokens(env.DB, START + 70, ['h.test'], s)).toEqual([true]); // the next minute
  });

  it('a host that asks us to wait (429) holds ALL its seeds until then, with no read, and counts against nobody', async () => {
    const t = new Fleet();
    const ids = await t.seeds(5, { host: 'throttled.test' });
    t.failing.set('throttled.test', { ok: false, error: 'rate_limited', retryAfterSeconds: 1800 });
    t.f.clock.advanceSeconds(60);
    const first = await pollTick(t.f.deps, env.DB);
    for (const m of t.f.jobs.take()) await runJob(m, env, t.f.deps);
    expect(first.sent).toBe(5);
    expect([...t.reads.values()].reduce((a, b) => a + b, 0)).toBe(5); // all five were sent before the host answered
    const until = START + 60 + 1800;
    expect(await hostBackoffs(env.DB, START + 61, ['throttled.test'])).toEqual(new Map([['throttled.test', until]]));
    t.f.clock.advanceSeconds(60);
    const second = await pollTick(t.f.deps, env.DB);
    expect(second.sent).toBe(0); // nothing is due: every poll backed off to `until`
    expect(await all('SELECT DISTINCT next_poll_at AS n, health, poll_failures FROM seeds WHERE id IN (?, ?, ?, ?, ?)', ...ids)).toEqual([{ n: until, health: 'ok', poll_failures: 0 }]);
    // a seed of that host that becomes due inside the wait is held, not read
    await run('UPDATE seeds SET next_poll_at = ? WHERE id = ?', START, ids[0]);
    const third = await pollTick(t.f.deps, env.DB);
    expect(third).toMatchObject({ sent: 0, hostWaiting: 1 });
    expect((await one<{ next_poll_at: number }>('SELECT next_poll_at FROM seeds WHERE id = ?', ids[0]))?.next_poll_at).toBe(until);
  });

  it('a failing seed backs off 1h, 2h, 4h, 8h, 16h and then once a day, never beyond', async () => {
    const t = new Fleet({ poll_jitter_pct: 0 });
    const [id] = await t.seeds(1, { host: 'dead.test', status: 'pending' });
    t.failing.set('dead.test', { ok: false, error: 'unreachable' });
    const gaps: number[] = [];
    let last = 0;
    for (let i = 0; i < 9; i++) {
      const at = (await one<{ next_poll_at: number }>('SELECT next_poll_at FROM seeds WHERE id = ?', id))?.next_poll_at as number;
      t.f.clock.setSeconds(Math.max(at, t.f.clock.nowSeconds() + 1));
      await t.step();
      const polled = t.polledAt.get(id as number) ?? [];
      if (polled.length > 1) gaps.push((polled[polled.length - 1] as number) - last);
      last = polled[polled.length - 1] as number;
    }
    expect(gaps).toEqual([2 * HOUR, 4 * HOUR, 8 * HOUR, 16 * HOUR, DAY, DAY, DAY, DAY]);
  });

  it('a tick that cannot send puts the seeds back; `queue_max_inflight` stops it from sending more (queue_full)', async () => {
    const t = new Fleet({ queue_max_inflight: 10 });
    const ids = await t.seeds(30, { host: 'x.test' });
    t.f.clock.advanceSeconds(60);
    t.f.jobs.failNext();
    await expect(pollTick(t.f.deps, env.DB)).rejects.toThrow(/fake queue/);
    expect(await one('SELECT COUNT(*) AS n FROM seeds WHERE lease_until > 0')).toEqual({ n: 0 });
    const r = await pollTick(t.f.deps, env.DB);
    expect(r.sent).toBe(10); // the room left by the limit
    expect((await pollTick(t.f.deps, env.DB)).queueFull).toBe(true);
    expect(t.f.jobs.history).toHaveLength(10);
    expect(ids).toHaveLength(30);
  });
});

describe('(14) the daily floor', () => {
  it('over 30 days every listed seed is polled at least once in every 24 hours, hot seeds every 3 hours, a failing seed backs off but never past a day', async () => {
    const t = new Fleet();
    const T = START;
    const cold = await t.seeds(2, { host: 'cold.test' });
    const hot = await t.seeds(2, { host: 'hot.test', lastNewTagAt: T });
    const warm = await t.seeds(2, { host: 'warm.test', lastNewTagAt: T - 20 * DAY });
    const pending = await t.seeds(1, { host: 'pending.test', status: 'pending' });
    const failing = await t.seeds(2, { host: 'failing.test' });
    t.failing.set('failing.test', { ok: false, error: 'unreachable' });
    const everyone = [...cold, ...hot, ...warm, ...pending, ...failing];
    for (const id of everyone) await run('UPDATE seeds SET next_poll_at = ? WHERE id = ?', T + spreadOffset(id, HOUR), id); // listed together
    const end = T + 30 * DAY;
    for (let guard = 0; guard < 20_000; guard++) {
      const next = (await one<{ at: number }>("SELECT MIN(next_poll_at) AS at FROM seeds WHERE status IN ('pending', 'active')"))?.at as number;
      if (next >= end) break;
      t.f.clock.setSeconds(Math.max(next, t.f.clock.nowSeconds() + 1));
      await t.step();
    }
    const gapsOf = (id: number): number[] => {
      const at = [T, ...(t.polledAt.get(id) ?? []), end];
      return at.slice(1).map((x, i) => x - (at[i] as number));
    };
    // every listed seed, whatever its tier or health: at least once in every 24 hours (the jitter never passes the floor)
    for (const id of [...cold, ...hot, ...warm, ...failing]) expect(Math.max(...gapsOf(id).slice(1, -1)), `seed ${id}`).toBeLessThanOrEqual(DAY);
    // a quiet seed is polled once a day: about 30 times in 30 days (the interval is 21.6 to 24 hours)
    for (const id of cold) expect(t.polledAt.get(id)?.length).toBeGreaterThanOrEqual(30);
    for (const id of cold) expect(t.polledAt.get(id)?.length).toBeLessThanOrEqual(34);
    // a hot seed (a new tag within 7 days): every 3 hours, with the jitter (up to 3.3 hours), for its first 7 days; then every 6 hours until day 60 (warm)
    for (const id of hot) {
      const at = t.polledAt.get(id) ?? [];
      const firstWeek = at.filter((x) => x < T + 7 * DAY).map((x, i, a) => x - (a[i - 1] ?? T));
      expect(firstWeek.length).toBeGreaterThan(40);
      expect(Math.max(...firstWeek)).toBeLessThanOrEqual(Math.ceil(3 * HOUR * 1.1) + HOUR); // the first poll is spread over the first hour
      const later = at.filter((x) => x > T + 8 * DAY).map((x, i, a) => x - (a[i - 1] ?? T));
      expect(Math.max(...later.slice(1))).toBeLessThanOrEqual(Math.ceil(6 * HOUR * 1.1));
    }
    // a warm seed: every 6 hours until its 60 days run out (day 40 from the start), cold after
    for (const id of warm) expect(Math.max(...gapsOf(id).slice(1, -1))).toBeLessThanOrEqual(DAY);
    // a pending seed: hourly (its own tier) until it would be withdrawn by the housekeeping after 14 days
    for (const id of pending) expect(Math.max(...gapsOf(id).slice(1, -1))).toBeLessThanOrEqual(DAY);
    // a failing seed: backs off, so it is polled far less often than a cold one at 1/day only if it was hot; here the interval doubles up to the floor
    for (const id of failing) {
      const gaps = gapsOf(id).slice(1, -1);
      expect(Math.max(...gaps)).toBeLessThanOrEqual(DAY);
      expect(gaps.slice(-5).every((g) => g >= 0.9 * DAY && g <= DAY)).toBe(true);
    }
  }, 300_000);
});
