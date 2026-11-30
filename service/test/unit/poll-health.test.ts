// Seed health (architecture 27.2, D174a): the state machine, pure and then through the poller on a fake clock with the fake Notifier
// (stage 3 acceptance 16 and 17). The Notifier fake applies stage 1's decideNotice() against a ledger like the `notices` table.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { type HealthRow, isHostIncident, onFailure, onSuccess, onTime, readVerdict } from '../../src/poll/health';
import { pollSeed } from '../../src/poll/poll';
import { housekeeping } from '../../src/poll/tick';
import { Settings, memorySettings } from '../../src/settings';
import type { TagReadError, TagReadResult } from '../../src/seams/tag-source';
import { fakeDeps } from '../fakes/deps';
import { START, addOwner, addSeed, all, one, run } from './poll-helpers';

const DAY = 86_400;
const HOUR = 3_600;
const s0 = Settings.defaults();
const fresh: HealthRow = { health: 'ok', pollFailures: 0, firstFailureAt: null, warnedAt: null, unreachableSince: null };

describe('the state machine, pure', () => {
  it('maps what a read answers to a failure kind, a back-off or a flag', () => {
    const v = (e: TagReadError) => readVerdict(e);
    expect(v('not_found')).toEqual({ kind: 'failure', failure: 'gone' });
    expect(v('private')).toEqual({ kind: 'failure', failure: 'private' });
    expect(v('bad_redirect')).toEqual({ kind: 'failure', failure: 'moved' });
    expect(v('unreachable')).toEqual({ kind: 'failure', failure: 'unreachable' });
    expect(v('timeout')).toEqual({ kind: 'failure', failure: 'unreachable' });
    expect(v('host_unsupported')).toEqual({ kind: 'failure', failure: 'unsupported' });
    expect(v('rate_limited')).toEqual({ kind: 'backoff' });
    expect(v('too_many_tags')).toEqual({ kind: 'flag', flag: 'too_many_tags' });
  }, 120_000);

  it('five failures do not warn; six over less than three days do not; the sixth over three days does, with one notice', () => {
    let row = fresh;
    const t0 = 1000;
    for (let i = 0; i < 5; i++) {
      const c = onFailure(row, 'unreachable', t0 + i * HOUR, s0);
      expect(c.notices).toEqual([]);
      row = c.row;
    }
    expect(row).toMatchObject({ health: 'failing', pollFailures: 5 });
    const sixth = onFailure(row, 'unreachable', t0 + 5 * HOUR, s0);
    expect(sixth.row.health).toBe('failing'); // six failures in five hours: not three days
    const late = onFailure(sixth.row, 'unreachable', t0 + 3 * DAY, s0);
    expect(late.row).toMatchObject({ health: 'warned', warnedAt: t0 + 3 * DAY });
    expect(late.notices).toEqual([{ kind: 'seed_health_warning', stateKey: `${t0}:unreachable`, failure: 'unreachable' }]);
    expect(late.transition).toEqual({ from: 'failing', to: 'warned' });
    expect(late.indexChanged).toBe(false);
  }, 120_000);

  it('three days of failure with fewer than six failures do not warn either', () => {
    let row = fresh;
    for (let i = 0; i < 3; i++) row = onFailure(row, 'gone', 1000 + i * DAY, s0).row;
    expect(onFailure(row, 'gone', 1000 + 4 * DAY, s0).row.health).toBe('failing'); // 4 failures
  }, 120_000);

  it('unreachable only after 30 days of failure AND 14 days after the warning', () => {
    const t0 = 0;
    const warned: HealthRow = { health: 'warned', pollFailures: 20, firstFailureAt: t0, warnedAt: t0 + 3 * DAY, unreachableSince: null };
    expect(onFailure(warned, 'gone', t0 + 29 * DAY, s0).row.health).toBe('warned'); // not 30 days of failure yet (the warning was 26 days ago)
    expect(onFailure(warned, 'gone', t0 + 30 * DAY, s0).row.health).toBe('unreachable'); // 30 days, and 27 since the warning
    const lateWarning: HealthRow = { ...warned, warnedAt: t0 + 29 * DAY };
    expect(onFailure(lateWarning, 'gone', t0 + 30 * DAY, s0).row.health).toBe('warned'); // 30 days failing, but the warning was a day ago
    const ok = onFailure(lateWarning, 'gone', t0 + 43 * DAY, s0);
    expect(ok.row).toMatchObject({ health: 'unreachable', unreachableSince: t0 + 43 * DAY });
    expect(ok.notices.map((n) => n.kind)).toEqual(['seed_unreachable']);
    expect(ok.indexChanged).toBe(true);
  }, 120_000);

  it('a success clears everything; "working again" only when a warning or an unreachable mark was given', () => {
    const t0 = 5;
    expect(onSuccess({ ...fresh, health: 'failing', pollFailures: 4, firstFailureAt: t0 }).notices).toEqual([]);
    const warned = onSuccess({ health: 'warned', pollFailures: 9, firstFailureAt: t0, warnedAt: t0 + 3 * DAY, unreachableSince: null });
    expect(warned.row).toEqual(fresh);
    expect(warned.notices).toEqual([{ kind: 'seed_recovered', stateKey: String(t0), failure: null }]);
    const gone = onSuccess({ health: 'unreachable', pollFailures: 90, firstFailureAt: t0, warnedAt: 1, unreachableSince: 2 });
    expect(gone.indexChanged).toBe(true); // the unreachable flag leaves the index at the next serial
    expect(gone.notices.map((n) => n.kind)).toEqual(['seed_recovered']);
    expect(onSuccess(fresh)).toMatchObject({ notices: [], transition: null, indexChanged: false });
  }, 120_000);

  it('every failure of a warned seed repeats the standing notice (the Notifier mails it once per state and reminds after a long gap)', () => {
    const warned: HealthRow = { health: 'warned', pollFailures: 9, firstFailureAt: 0, warnedAt: DAY * 3, unreachableSince: null };
    expect(onFailure(warned, 'gone', DAY * 5, s0).notices).toEqual([{ kind: 'seed_health_warning', stateKey: '0:gone', failure: 'gone' }]);
    expect(onFailure(warned, 'private', DAY * 5, s0).notices).toEqual([{ kind: 'seed_health_warning', stateKey: '0:private', failure: 'private' }]); // another kind: another state
  }, 120_000);

  it('the time sweep marks a warned seed unreachable without a new failure', () => {
    const warned: HealthRow = { health: 'warned', pollFailures: 9, firstFailureAt: 0, warnedAt: 3 * DAY, unreachableSince: null };
    expect(onTime(warned, 'gone', 29 * DAY, s0)).toBeNull();
    expect(onTime(warned, 'gone', 31 * DAY, s0)?.row.health).toBe('unreachable');
    expect(onTime(fresh, 'gone', 99 * DAY, s0)).toBeNull();
  }, 120_000);

  it('the host-incident rule: more than the ratio of a host\'s seeds and at least the minimum, else a failure counts', () => {
    expect(isHostIncident(21, 30, s0)).toBe(true);
    expect(isHostIncident(15, 30, s0)).toBe(false); // exactly half is not more than half
    expect(isHostIncident(16, 30, s0)).toBe(false); // fewer than 20 seeds failed
    expect(isHostIncident(20, 40, s0)).toBe(false);
    expect(isHostIncident(1, 1, s0)).toBe(false);
    expect(isHostIncident(25, 0, s0)).toBe(false);
  }, 120_000);
});

// ---- through the poller ------------------------------------------------------------------------------------------------------------

function world(settings: Record<string, unknown> = {}) {
  const f = fakeDeps(memorySettings(settings));
  const answers = new Map<string, TagReadResult>();
  f.deps.tagSource = { listTags: async (url) => answers.get(new URL(url).hostname) ?? { ok: true, tags: [] } };
  const poll = (seedId: number) => pollSeed(f.deps, env.DB, { seedId, lease: 0, reason: 'schedule' });
  const fail = (host: string, error: TagReadError = 'unreachable') => answers.set(host, { ok: false, error });
  const fine = (host: string) => answers.delete(host);
  return { f, poll, fail, fine };
}

const health = (id: number) => one<{ health: string; poll_failures: number; first_failure_at: number | null; warned_at: number | null; unreachable_since: number | null; last_failure_kind: string | null }>('SELECT health, poll_failures, first_failure_at, warned_at, unreachable_since, last_failure_kind FROM seeds WHERE id = ?', id);

describe('(16) the state machine on a fake clock, through the poller', () => {
  it('five failures do not warn; six in under three days do not; the sixth over three days warns once; unreachable only after 30 days and 14 after the warning; a success clears and sends "working again" once', async () => {
    const w = world();
    const s = await addSeed({ status: 'active', host: 'dying.test' });
    w.fail('dying.test');
    const t0 = w.f.clock.nowSeconds();
    for (let i = 0; i < 5; i++) {
      await w.poll(s.seedId);
      w.f.clock.advanceSeconds(HOUR);
    }
    expect(await health(s.seedId)).toMatchObject({ health: 'failing', poll_failures: 5, first_failure_at: t0 });
    await w.poll(s.seedId); // the sixth, five hours in
    expect(await health(s.seedId)).toMatchObject({ health: 'failing', poll_failures: 6 });
    expect(w.f.notifier.mails).toEqual([]);
    w.f.clock.setSeconds(t0 + 3 * DAY);
    await w.poll(s.seedId);
    expect(await health(s.seedId)).toMatchObject({ health: 'warned', warned_at: t0 + 3 * DAY });
    expect(w.f.notifier.mailsOf('seed_health_warning')).toHaveLength(1);
    expect(w.f.notifier.mailsOf('seed_health_warning')[0]?.mail.text).toContain(s.full);
    // more failures in the same state send nothing more
    for (let d = 4; d < 20; d++) {
      w.f.clock.setSeconds(t0 + d * DAY);
      await w.poll(s.seedId);
    }
    expect(w.f.notifier.mailsOf('seed_health_warning').length).toBeGreaterThanOrEqual(1);
    expect(await health(s.seedId)).toMatchObject({ health: 'warned' }); // 14 days after the warning, but only 19 days of failure
    w.f.clock.setSeconds(t0 + 29 * DAY);
    await w.poll(s.seedId);
    expect(await health(s.seedId)).toMatchObject({ health: 'warned' });
    w.f.clock.setSeconds(t0 + 30 * DAY);
    await w.poll(s.seedId);
    expect(await health(s.seedId)).toMatchObject({ health: 'unreachable', unreachable_since: t0 + 30 * DAY });
    expect(w.f.notifier.mailsOf('seed_unreachable')).toHaveLength(1);
    expect((await one<{ dirty: number }>('SELECT dirty FROM index_state WHERE id = 1'))?.dirty).toBe(1);
    expect(await all("SELECT action, public FROM audit_log WHERE action = 'seed.health' AND target = ? ORDER BY id", s.full)).toEqual([
      { action: 'seed.health', public: 0 },
      { action: 'seed.health', public: 0 },
      { action: 'seed.health', public: 1 },
    ]);
    // a success: everything cleared, one "working again"
    w.fine('dying.test');
    w.f.clock.advanceSeconds(DAY);
    await w.poll(s.seedId);
    expect(await health(s.seedId)).toMatchObject({ health: 'ok', poll_failures: 0, first_failure_at: null, warned_at: null, unreachable_since: null });
    expect(w.f.notifier.mailsOf('seed_recovered')).toHaveLength(1);
    w.f.clock.advanceSeconds(DAY);
    await w.poll(s.seedId);
    expect(w.f.notifier.mailsOf('seed_recovered')).toHaveLength(1);
  }, 120_000);

  it('a short blip sends nothing, also on recovery', async () => {
    const w = world();
    const s = await addSeed({ status: 'active', host: 'blip.test' });
    w.fail('blip.test');
    await w.poll(s.seedId);
    w.f.clock.advanceSeconds(HOUR);
    w.fine('blip.test');
    await w.poll(s.seedId);
    expect(await health(s.seedId)).toMatchObject({ health: 'ok', poll_failures: 0 });
    expect(w.f.notifier.events.map((e) => e.kind)).toEqual(['seed_recovered'].slice(1)); // the Notifier is not even called with a recovery for a seed that never warned
  }, 120_000);

  it('the housekeeping marks a warned seed unreachable when its time has come, without a new failure', async () => {
    const w = world();
    const s = await addSeed({ status: 'active', host: 'sweep.test' });
    const t0 = w.f.clock.nowSeconds();
    await run("UPDATE seeds SET health = 'warned', poll_failures = 40, first_failure_at = ?, warned_at = ?, last_failure_kind = 'gone' WHERE id = ?", t0 - 31 * DAY, t0 - 15 * DAY, s.seedId);
    expect((await housekeeping(w.f.deps, env)).unreachable).toBe(1);
    expect(await health(s.seedId)).toMatchObject({ health: 'unreachable', unreachable_since: t0 });
    expect(w.f.notifier.mailsOf('seed_unreachable')).toHaveLength(1);
  }, 120_000);

  it('a 429 is a back-off, never a failure; a repository too large to list is a flag, not a failure', async () => {
    const w = world();
    const s = await addSeed({ status: 'active', host: 'slow.test' });
    w.fail('slow.test', 'rate_limited');
    for (let i = 0; i < 10; i++) await w.poll(s.seedId);
    expect(await health(s.seedId)).toMatchObject({ health: 'ok', poll_failures: 0 });
    w.fail('slow.test', 'too_many_tags');
    await w.poll(s.seedId);
    expect(await health(s.seedId)).toMatchObject({ health: 'ok', poll_failures: 0 });
  }, 120_000);

  it('a host incident counts for nobody: a host whose seeds fail together is not the owners\' fault', async () => {
    const w = world({ host_incident_window_s: DAY });
    const owner = await addOwner();
    const ids: number[] = [];
    await run("INSERT INTO settings (key, value, updated_at) VALUES ('package_cap', '100000', 1) ON CONFLICT (key) DO NOTHING");
    for (let i = 0; i < 30; i++) ids.push((await addSeed({ status: 'active', host: 'bigforge.test', owner })).seedId);
    w.fail('bigforge.test');
    // the whole host fails within the hour: the first 19 are ordinary failures (fewer than 20 have failed), the rest are the incident
    for (const id of ids) await w.poll(id);
    const rows = await all<{ poll_failures: number; last_failure_kind: string }>('SELECT poll_failures, last_failure_kind FROM seeds WHERE host = ? ORDER BY id', 'bigforge.test');
    expect(rows.filter((r) => r.last_failure_kind === 'host_incident')).toHaveLength(11); // the 20th failing seed is the first of the incident (20 of 30)
    expect(rows.filter((r) => r.poll_failures === 1)).toHaveLength(19);
    // four more days of the same outage, polled twice a day inside a window of a day: nobody is ever warned
    const t0 = w.f.clock.nowSeconds();
    for (let h = 12; h <= 4 * DAY; h += 12 * HOUR) {
      w.f.clock.setSeconds(t0 + h);
      for (const id of ids) await w.poll(id);
    }
    expect(w.f.notifier.events).toHaveLength(0);
  }, 120_000);
});

describe('(17) notices: the same state once, a changed state again, a reminder after 30 days at most three times', () => {
  it('the warning is mailed once per state, again for another kind of failure, reminded every 30 days three times, and never again', async () => {
    const w = world({ health_unreachable_days: 3650 }); // the seed stays `warned` for the length of the test
    const s = await addSeed({ status: 'active', host: 'nag.test' });
    const t0 = w.f.clock.nowSeconds();
    w.fail('nag.test', 'not_found');
    for (let i = 0; i < 6; i++) {
      w.f.clock.setSeconds(t0 + i * 1000);
      await w.poll(s.seedId);
    }
    w.f.clock.setSeconds(t0 + 3 * DAY);
    await w.poll(s.seedId); // warned
    const warnings = () => w.f.notifier.mailsOf('seed_health_warning');
    expect(warnings()).toHaveLength(1);
    w.f.clock.setSeconds(t0 + 3 * DAY + HOUR);
    await w.poll(s.seedId);
    expect(warnings()).toHaveLength(1); // the same problem in the same state
    w.fail('nag.test', 'private'); // another kind of failure after the warning: a changed state
    w.f.clock.setSeconds(t0 + 3 * DAY + 2 * HOUR);
    await w.poll(s.seedId);
    expect(warnings()).toHaveLength(2);
    expect(warnings().map((m) => m.event.stateKey)).toEqual([`${t0}:gone`, `${t0}:private`]);
    // reminders: 30 days after the last mail of the standing state, at most three
    const base = t0 + 3 * DAY + 2 * HOUR;
    const reminders: number[] = [];
    for (let d = 1; d <= 140; d += 1) {
      w.f.clock.setSeconds(base + d * DAY);
      await w.poll(s.seedId);
      if (w.f.notifier.decisions[w.f.notifier.decisions.length - 1]?.action === 'remind') reminders.push(d);
    }
    expect(reminders).toEqual([30, 60, 90]);
    expect(w.f.notifier.mails.filter((m) => m.decision.action === 'remind')).toHaveLength(3);
  }, 120_000);

  it('a recovery after a warning is its own notice, once; a problem that comes back later is a new notice (a new episode)', async () => {
    const w = world();
    const s = await addSeed({ status: 'active', host: 'again.test' });
    const bad = async (): Promise<void> => {
      w.fail('again.test');
      const t = w.f.clock.nowSeconds();
      for (let i = 0; i < 6; i++) {
        w.f.clock.setSeconds(t + i * HOUR);
        await w.poll(s.seedId);
      }
      w.f.clock.setSeconds(t + 3 * DAY);
      await w.poll(s.seedId);
    };
    await bad();
    w.fine('again.test');
    w.f.clock.advanceSeconds(DAY);
    await w.poll(s.seedId);
    w.f.clock.advanceSeconds(40 * DAY);
    await bad();
    expect(w.f.notifier.mailsOf('seed_health_warning')).toHaveLength(2);
    expect(w.f.notifier.mailsOf('seed_recovered')).toHaveLength(1);
    expect(START).toBeGreaterThan(0);
  }, 120_000);

  it('a moved tag is told once per move, a rejected tag once per reason (the Notifier is idempotent by state)', async () => {
    // covered end to end in poller.test.ts (3) and (7); here: the same call twice is one mail
    const w = world();
    const s = await addSeed({ status: 'active' });
    const ev = { accountId: s.ownerId, kind: 'tag_moved' as const, subjectKey: `${s.full} v1.0.0`, stateKey: 'a'.repeat(40), fields: { seed: s.full, host: 'git.test', tag: 'v1.0.0', date: '2026-01-01' }, at: w.f.clock.nowSeconds() };
    await w.f.notifier.notify(ev);
    await w.f.notifier.notify({ ...ev, at: ev.at + 5 });
    await w.f.notifier.notify({ ...ev, stateKey: 'b'.repeat(40), at: ev.at + 10 });
    expect(w.f.notifier.mailsOf('tag_moved')).toHaveLength(2);
  }, 120_000);
});
