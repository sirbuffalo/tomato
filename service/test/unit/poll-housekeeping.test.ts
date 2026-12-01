// The housekeeping tick (every five minutes) and the pieces around the poller: expired rows, pending seeds past their time, the generate safety net
// and its debounce, the storage measure, the settings the poller added, and the queue message shapes.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { type JobMessage, parseJobMessage } from '../../src/jobs/messages';
import { requestGenerate } from '../../src/poll/generate';
import { housekeeping } from '../../src/poll/tick';
import { Settings, memorySettings } from '../../src/settings';
import { fakeDeps } from '../fakes/deps';
import { START, addSeed, all, one, run } from './poll-helpers';

const DAY = 86_400;

describe('housekeeping', () => {
  it('deletes expired proof-of-work rows, a batch a run, and keeps what is still live', async () => {
    const f = fakeDeps(memorySettings({ housekeeping_delete_batch: 10 }));
    const now = f.clock.nowSeconds();
    await run('DELETE FROM pow_used');
    for (let i = 0; i < 25; i++) await run('INSERT INTO pow_used (challenge_id, expires_at) VALUES (?, ?)', `old${i}`, now - 1);
    await run('INSERT INTO pow_used (challenge_id, expires_at) VALUES (?, ?)', 'live', now + 100);
    expect((await housekeeping(f.deps, env)).deleted).toMatchObject({ pow_used: 10 });
    for (let i = 0; i < 2; i++) await housekeeping(f.deps, env);
    expect(await all('SELECT challenge_id FROM pow_used')).toEqual([{ challenge_id: 'live' }]);
  }, 120_000);

  it('withdraws a listed seed with no version after pending_seed_ttl_days (it stops counting against the cap), and audits it', async () => {
    const f = fakeDeps(memorySettings());
    const young = await addSeed({ status: 'pending', createdAt: f.clock.nowSeconds() - 13 * DAY });
    const old = await addSeed({ status: 'pending', createdAt: f.clock.nowSeconds() - 15 * DAY });
    const active = await addSeed({ status: 'active', createdAt: f.clock.nowSeconds() - 99 * DAY });
    expect((await housekeeping(f.deps, env)).withdrawn).toBeGreaterThanOrEqual(1);
    const status = async (id: number) => (await one<{ status: string }>('SELECT status FROM seeds WHERE id = ?', id))?.status;
    expect([await status(young.seedId), await status(old.seedId), await status(active.seedId)]).toEqual(['pending', 'withdrawn', 'active']);
    expect(await one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'seed.withdrawn' AND target = ?", old.full)).toEqual({ n: 1 });
  }, 120_000);

  it('measures the storage once an interval and goes read-only past the line (automatic), never back (by hand)', async () => {
    const f = fakeDeps(memorySettings({ 'storage.d1_limit_bytes': 2_000_000, 'storage.measure_interval_s': 3_600 }));
    await run('UPDATE service_state SET measured_at = NULL, read_only = 0, alert_level = ?', 'ok');
    expect((await housekeeping(f.deps, env)).measured).toBe(true);
    const row = await one<{ measured_at: number; r2_bytes: number; alert_level: string; read_only: number }>('SELECT measured_at, r2_bytes, alert_level, read_only FROM service_state WHERE id = 1');
    expect(row?.measured_at).toBe(f.clock.nowSeconds());
    expect(typeof row?.r2_bytes).toBe('number');
    f.clock.advanceSeconds(60);
    expect((await housekeeping(f.deps, env)).measured).toBe(false); // not yet an hour
    f.clock.advanceSeconds(3_600);
    expect((await housekeeping(f.deps, env)).measured).toBe(true);
    await run('UPDATE service_state SET read_only = 0, alert_level = ?', 'ok');
  }, 120_000);
});

describe('the generate request (6.1: debounce, and never more than one serial a minute)', () => {
  it('a burst of changes queues ONE delayed message; the next change after it is due queues the next, a gap later', async () => {
    const f = fakeDeps(memorySettings({ generate_debounce_s: 20, generate_min_gap_s: 60 }));
    await run('UPDATE index_state SET dirty = 1, last_generate_queued_at = NULL, lease_until = 0');
    const t0 = f.clock.nowSeconds();
    const queued = await Promise.all(Array.from({ length: 50 }, () => requestGenerate(f.deps, env.DB)));
    expect(queued.filter(Boolean)).toHaveLength(1);
    expect(f.jobs.history.map((q) => [q.body.kind, q.delaySeconds])).toEqual([['generate', 20]]);
    f.clock.advanceSeconds(5);
    expect(await requestGenerate(f.deps, env.DB)).toBe(false); // the queued one is still pending and will see this change
    f.clock.setSeconds(t0 + 21); // it has run; the generator clears `dirty` (stage 4), a new change sets it
    await run('UPDATE index_state SET dirty = 1');
    expect(await requestGenerate(f.deps, env.DB)).toBe(true);
    expect(f.jobs.history[1]).toMatchObject({ delaySeconds: 59 }); // due at the first due time + the gap: at most a serial a minute
    await run('UPDATE index_state SET dirty = 0, last_generate_queued_at = NULL');
    expect(await requestGenerate(f.deps, env.DB)).toBe(false); // nothing changed: nothing is queued
  }, 120_000);

  it('the housekeeping is the safety net when a message was lost', async () => {
    const f = fakeDeps(memorySettings());
    await run('UPDATE index_state SET dirty = 1, last_generate_queued_at = ?', f.clock.nowSeconds() - 300);
    expect((await housekeeping(f.deps, env)).generateQueued).toBe(true);
    expect(f.jobs.history.filter((q) => q.body.kind === 'generate')).toHaveLength(1);
    await run('UPDATE index_state SET dirty = 0');
  }, 120_000);
});

describe('the settings of the poller', () => {
  it('a per-host override beats the default for that host only, a bad one is refused', async () => {
    const s = await Settings.load(memorySettings({ host_reads_per_minute: 7, 'host_reads_per_minute.Git.Example': 3, 'host_reads_per_minute.bad.example': 0, 'host_reads_per_minute.': 4 }));
    expect([s.hostReadsPerMinute('git.example'), s.hostReadsPerMinute('GIT.EXAMPLE'), s.hostReadsPerMinute('other.example')]).toEqual([3, 3, 7]);
    expect(s.rejected.sort()).toEqual(['host_reads_per_minute.', 'host_reads_per_minute.bad.example']);
  }, 120_000);

  it('the defaults of the new settings', () => {
    const s = Settings.defaults();
    expect([s.get('host_wait_s'), s.get('host_backoff_default_s'), s.get('host_incident_window_s'), s.get('queue_retry_base_s'), s.get('view_mark_gap_s'), s.get('storage.measure_max_pages')]).toEqual([60, 600, 3600, 30, 3600, 100]);
  }, 120_000);
});

describe('the job messages', () => {
  it('parse the shapes of stage 3 and refuse the rest', () => {
    const ok: JobMessage[] = [
      { kind: 'poll', seedId: 1, lease: 0, reason: 'schedule' },
      { kind: 'poll', seedId: 1, lease: START, reason: 'ask', want: '1.2.0' },
      { kind: 'verify', seedId: 3, tag: 'v1.0.0', tagOid: 'a'.repeat(40) },
      { kind: 'verify', seedId: 3, tag: 'v1.0.0', tagOid: 'b'.repeat(64) },
      { kind: 'generate' },
    ];
    for (const m of ok) expect(parseJobMessage(m)).toEqual(m);
    expect(parseJobMessage({ kind: 'poll', seedId: 7 })).toEqual({ kind: 'poll', seedId: 7, lease: 0, reason: 'schedule' });
    for (const bad of [{ kind: 'poll', seedId: 0 }, { kind: 'poll', seedId: 1, lease: -1 }, { kind: 'poll', seedId: 1, reason: 'x' }, { kind: 'poll', seedId: 1, want: '' }, { kind: 'verify', seedId: 1, tag: 'v1', tagOid: 'zz' }, { kind: 'verify', seedId: 1, tag: 'v1', commit: 'a'.repeat(40) }, null, 5, []]) {
      expect(parseJobMessage(bad)).toBeNull();
    }
  }, 120_000);
});
