// The two Cron jobs of the poller (architecture 8.1, 8.3, 27.2, 29.2, 29.3):
//
//   the poll tick (every minute)   take up to `poll_batch` DUE seeds (oldest `next_poll_at` first) and send one `poll` message each, after
//                                  (a) a host that asked us to wait (429, Retry-After) keeps its seeds waiting, (b) one token of the host's bucket
//                                  per seed (a seed whose host has none left waits `host_wait_s`), (c) the seed's LEASE, taken by one conditional
//                                  UPDATE that also pushes `next_poll_at` forward, so a slow queue never sends one seed twice. Nothing is sent
//                                  while `queue_max_inflight` jobs are leased and unfinished (`queue_full`; the next tick tries again).
//   housekeeping (every 5 minutes) retries of verifications that are due, a lost verification (its lease ran out), the health sweep (a warned
//                                  seed whose time has come is marked `unreachable`), pending seeds past `pending_seed_ttl_days` withdrawn,
//                                  expired `pow_used` rows deleted (`housekeeping_delete_batch` a run; stage 5 deletes the account side's and
//                                  `rate_counters`), the generate safety net, and the storage measure (29.3).
import { auditStatement } from '../db/audit';
import { evaluateStorage, recordStorageStatement } from '../db/storage';
import type { Deps } from '../deps';
import type { Settings } from '../settings';
import { requestGenerate, dirtyStatement } from './generate';
import { type FailureKind, onTime } from './health';
import { hostBackoffs, hostOf, takeHostTokens } from './hosts';
import { dateOf } from './poll';

const DAY = 86_400;

/** Jobs sent and not finished: polls whose seed lease runs, verifications whose tag lease runs (both expire on their own, so the count cannot drift). */
export async function inFlight(db: D1Database, now: number): Promise<number> {
  const [seeds, tags] = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM seeds WHERE lease_until > ?').bind(now),
    db.prepare("SELECT COUNT(*) AS n FROM tags WHERE state IN ('seen', 'verifying', 'skipped_backfill') AND next_attempt_at > ?").bind(now),
  ]);
  const n = (r: D1Result | undefined): number => ((r?.results[0] as { n: number } | undefined)?.n ?? 0);
  return n(seeds) + n(tags);
}

export interface TickReport {
  due: number;
  sent: number;
  /** Seeds of a host that asked us to wait. */
  hostWaiting: number;
  /** Seeds whose host's bucket was empty this minute. */
  hostBusy: number;
  queueFull: boolean;
}

export async function pollTick(deps: Deps, db: D1Database): Promise<TickReport> {
  const settings = await deps.loadSettings();
  const now = deps.clock.nowSeconds();
  const room = settings.get('queue_max_inflight') - (await inFlight(db, now));
  if (room <= 0) {
    deps.log.log('warn', 'tick.queue_full', {});
    return { due: 0, sent: 0, hostWaiting: 0, hostBusy: 0, queueFull: true };
  }
  const due = (
    await db
      .prepare(
        `SELECT id, host, read_url FROM seeds
         WHERE next_poll_at <= ?1 AND status IN ('pending', 'active') AND lease_until < ?1
         ORDER BY next_poll_at, id LIMIT ?2`,
      )
      .bind(now, Math.min(settings.get('poll_batch'), room))
      .all<{ id: number; host: string; read_url: string }>()
  ).results.map((r) => ({ id: r.id, host: r.host !== '' ? r.host : (hostOf(r.read_url) ?? '') }));
  if (due.length === 0) return { due: 0, sent: 0, hostWaiting: 0, hostBusy: 0, queueFull: false };

  const waits = await hostBackoffs(db, now, due.map((d) => d.host));
  const waiting = due.filter((d) => waits.has(d.host));
  const asking = due.filter((d) => !waits.has(d.host));
  const tokens = await takeHostTokens(db, now, asking.map((d) => d.host), settings);
  const granted = asking.filter((_, i) => tokens[i] === true);
  const busy = asking.filter((_, i) => tokens[i] !== true);

  const lease = now + settings.get('poll_lease_s');
  const statements: D1PreparedStatement[] = [];
  // a host that asked us to wait: its seeds wait until then (they are not "due" again before)
  for (const [host, until] of waits) {
    const ids = waiting.filter((d) => d.host === host).map((d) => d.id);
    statements.push(db.prepare('UPDATE seeds SET next_poll_at = ? WHERE id IN (SELECT value FROM json_each(?))').bind(until, JSON.stringify(ids)));
  }
  if (busy.length > 0) {
    statements.push(db.prepare('UPDATE seeds SET next_poll_at = ? WHERE id IN (SELECT value FROM json_each(?))').bind(now + settings.get('host_wait_s'), JSON.stringify(busy.map((d) => d.id))));
  }
  let leasedIds: number[] = [];
  if (granted.length > 0) {
    const leaseAt = statements.length;
    statements.push(
      db
        .prepare('UPDATE seeds SET lease_until = ?1, next_poll_at = ?1 WHERE lease_until < ?2 AND id IN (SELECT value FROM json_each(?3)) RETURNING id')
        .bind(lease, now, JSON.stringify(granted.map((d) => d.id))),
    );
    const results = await db.batch(statements);
    leasedIds = ((results[leaseAt]?.results ?? []) as { id: number }[]).map((r) => r.id);
  } else if (statements.length > 0) {
    await db.batch(statements);
  }
  if (leasedIds.length > 0) {
    try {
      await deps.jobs.send(leasedIds.map((seedId) => ({ kind: 'poll' as const, seedId, lease, reason: 'schedule' as const })));
    } catch (e) {
      // nothing went out: the seeds are due again at once
      await db.prepare('UPDATE seeds SET lease_until = 0, next_poll_at = ?1 WHERE lease_until = ?2 AND id IN (SELECT value FROM json_each(?3))').bind(now, lease, JSON.stringify(leasedIds)).run();
      throw e;
    }
  }
  if (busy.length > 0 || waiting.length > 0) deps.log.log('info', 'tick.hosts', { busy: busy.length, waiting: waiting.length });
  return { due: due.length, sent: leasedIds.length, hostWaiting: waiting.length, hostBusy: busy.length, queueFull: false };
}

export interface HousekeepingReport {
  retried: number;
  unreachable: number;
  withdrawn: number;
  deleted: Record<string, number>;
  generateQueued: boolean;
  measured: boolean;
}

/**
 * The expired rows of a run that no other stage deletes: `pow_used` (29.2: the proof-of-work challenges of stage 7). Stage 5's housekeeping
 * (src/auth/housekeeping.ts) deletes the links, sign-in states, device codes, sessions, old tokens and `rate_counters` (the poller's host buckets,
 * back-offs and view counts are rows there too, and are kept for `rate_counter_keep_s`). Literal statements (S10).
 */
function expiredDeletes(db: D1Database, now: number, batch: number, settings: Settings): [string, D1PreparedStatement][] {
  return [
    ['pow_used', db.prepare('DELETE FROM pow_used WHERE id IN (SELECT id FROM pow_used WHERE expires_at <= ? LIMIT ?)').bind(now, batch)],
    ['registry_idempotency', db.prepare('DELETE FROM registry_idempotency WHERE key_hash IN (SELECT key_hash FROM registry_idempotency WHERE expires_at <= ? LIMIT ?)').bind(now, batch)],
    ['verification_evidence', db.prepare(`UPDATE verification_requests SET evidence_text = NULL, links = NULL, domain_challenge = NULL
      WHERE id IN (SELECT id FROM verification_requests WHERE decided_at <= ?
        AND (evidence_text IS NOT NULL OR links IS NOT NULL OR domain_challenge IS NOT NULL) LIMIT ?)`).bind(now - settings.get('evidence_retention_days') * DAY, batch)],
    ['report_ip', db.prepare(`UPDATE reports SET ip_hmac = NULL WHERE id IN (
      SELECT id FROM reports WHERE created_at <= ? AND ip_hmac IS NOT NULL LIMIT ?)`)
      .bind(now - settings.get('ip_retention_days') * DAY, batch)],
    ['reports', db.prepare('DELETE FROM reports WHERE id IN (SELECT id FROM reports WHERE closed_at <= ? LIMIT ?)').bind(now - settings.get('report_retention_days') * DAY, batch)],
    ['short_name_requests', db.prepare(`DELETE FROM short_name_requests WHERE id IN (
      SELECT n.id FROM short_name_requests n WHERE n.status IN ('withdrawn', 'refused', 'approved') AND n.decided_at <= ?
      AND NOT EXISTS (SELECT 1 FROM short_names g WHERE g.seed_id = n.seed_id AND g.name_key = replace(n.name, '-', '_') AND g.status = 'active') LIMIT ?)`)
      .bind(now - settings.get('short_name_requests_keep_days') * DAY, batch)],
  ];
}

export async function housekeeping(deps: Deps, env: { DB: D1Database; INDEX: R2Bucket; BACKUPS: R2Bucket }): Promise<HousekeepingReport> {
  const db = env.DB;
  const settings = await deps.loadSettings();
  const now = deps.clock.nowSeconds();
  const report: HousekeepingReport = { retried: 0, unreachable: 0, withdrawn: 0, deleted: {}, generateQueued: false, measured: false };

  report.retried = await retryVerifications(deps, db, settings, now);
  report.unreachable = await healthSweep(deps, db, settings, now);
  report.withdrawn = await withdrawPending(db, settings, now);

  const deletes = expiredDeletes(db, now, settings.get('housekeeping_delete_batch'), settings);
  const results = await db.batch(deletes.map(([, st]) => st));
  deletes.forEach(([table], i) => (report.deleted[table] = results[i]?.meta.changes ?? 0));

  report.generateQueued = await requestGenerate(deps, db);
  report.measured = await measureStorage(deps, env, settings, now);
  return report;
}

/** Verifications whose retry is due (`retry`), or whose job was lost (`verifying` or `seen` with a lease that ran out are re-leased here or by the next read). */
async function retryVerifications(deps: Deps, db: D1Database, settings: Settings, now: number): Promise<number> {
  const room = settings.get('queue_max_inflight') - (await inFlight(db, now));
  if (room <= 0) return 0;
  const rows = (
    await db
      .prepare(
        `SELECT seed_id, tag, tag_oid FROM tags
         WHERE state IN ('retry', 'verifying') AND next_attempt_at <= ? AND gone_at IS NULL
         ORDER BY next_attempt_at LIMIT ?`,
      )
      .bind(now, Math.min(room, settings.get('poll_batch')))
      .all<{ seed_id: number; tag: string; tag_oid: string }>()
  ).results;
  if (rows.length === 0) return 0;
  const lease = now + settings.get('poll_lease_s');
  const leased = await db.batch(
    rows.map((r) =>
      db
        .prepare("UPDATE tags SET next_attempt_at = ? WHERE seed_id = ? AND tag = ? AND state IN ('retry', 'verifying') AND next_attempt_at <= ? RETURNING seed_id, tag, tag_oid")
        .bind(lease, r.seed_id, r.tag, now),
    ),
  );
  const jobs = leased.flatMap((res) => (res.results as { seed_id: number; tag: string; tag_oid: string }[]).map((r) => ({ kind: 'verify' as const, seedId: r.seed_id, tag: r.tag, tagOid: r.tag_oid })));
  if (jobs.length > 0) await deps.jobs.send(jobs);
  return jobs.length;
}

/** 27.2 step 3 without a new failure: a warned seed past both waits is marked unreachable (the poller does the same on each failure). */
async function healthSweep(deps: Deps, db: D1Database, settings: Settings, now: number): Promise<number> {
  const rows = (
    await db
      .prepare(
        `SELECT s.id, s.owner_id, a.username AS owner, s.name, s.host, s.read_url, s.poll_failures, s.first_failure_at, s.warned_at, s.last_failure_kind
         FROM seeds s JOIN accounts a ON a.id = s.owner_id
         WHERE s.health = 'warned' AND s.first_failure_at <= ?1 AND s.warned_at <= ?2 AND s.status IN ('pending', 'active')
         LIMIT ?3`,
      )
      .bind(now - settings.get('health_unreachable_days') * DAY, now - settings.get('health_unreachable_grace_days') * DAY, settings.get('poll_batch'))
      .all<{ id: number; owner_id: number; owner: string; name: string; host: string; read_url: string; poll_failures: number; first_failure_at: number; warned_at: number; last_failure_kind: string | null }>()
  ).results;
  let marked = 0;
  for (const r of rows) {
    const kind = (['gone', 'private', 'moved', 'unreachable', 'unsupported'].includes(r.last_failure_kind ?? '') ? r.last_failure_kind : 'unreachable') as FailureKind;
    const change = onTime({ health: 'warned', pollFailures: r.poll_failures, firstFailureAt: r.first_failure_at, warnedAt: r.warned_at, unreachableSince: null }, kind, now, settings);
    if (change === null) continue;
    const seed = `${r.owner}/${r.name}`;
    const host = r.host !== '' ? r.host : (hostOf(r.read_url) ?? '');
    for (const n of change.notices) {
      await deps.notifier.notify({ accountId: r.owner_id, kind: n.kind, subjectKey: seed, stateKey: n.stateKey, fields: { seed, host, since: dateOf(r.first_failure_at), date: dateOf(now) }, at: now });
    }
    const res = await db.batch([
      db.prepare("UPDATE seeds SET health = 'unreachable', unreachable_since = ? WHERE id = ? AND health = 'warned'").bind(now, r.id),
      auditStatement(db, { at: now, actorKind: 'system', actorId: null, action: 'seed.health', target: seed, detail: { from: 'warned', to: 'unreachable', failures: r.poll_failures }, public: true }),
      dirtyStatement(db),
    ]);
    if ((res[0]?.meta.changes ?? 0) > 0) marked++;
  }
  if (marked > 0) await requestGenerate(deps, db);
  return marked;
}

/** A listed seed with no version recorded within `pending_seed_ttl_days` is withdrawn (it stops counting against the cap: 17, 22 question 21). */
async function withdrawPending(db: D1Database, settings: Settings, now: number): Promise<number> {
  const rows = (
    await db
      .prepare("SELECT s.id, a.username AS owner, s.name FROM seeds s JOIN accounts a ON a.id = s.owner_id WHERE s.status = 'pending' AND s.created_at <= ? LIMIT ?")
      .bind(now - settings.get('pending_seed_ttl_days') * DAY, settings.get('housekeeping_delete_batch'))
      .all<{ id: number; owner: string; name: string }>()
  ).results;
  if (rows.length === 0) return 0;
  const statements = rows.flatMap((r) => [
    db.prepare("UPDATE seeds SET status = 'withdrawn' WHERE id = ? AND status = 'pending'").bind(r.id),
    auditStatement(db, { at: now, actorKind: 'system', actorId: null, action: 'seed.withdrawn', target: `${r.owner}/${r.name}`, detail: { why: 'pending_seed_ttl_days' } }),
  ]);
  await db.batch(statements);
  return rows.length;
}

/**
 * The storage measure of 29.3, every `storage.measure_interval_s`: D1's size (the `size_after` D1 reports with every statement) and R2's (the
 * sum of the two buckets' object sizes, at most `storage.measure_max_pages` pages of a listing each: past it the sum is a lower bound and a
 * warning is logged). `evaluateStorage()` (stage 1) decides; going read-only is automatic, leaving it is by hand.
 */
async function measureStorage(deps: Deps, env: { DB: D1Database; INDEX: R2Bucket; BACKUPS: R2Bucket }, settings: Settings, now: number): Promise<boolean> {
  const state = await env.DB.prepare('SELECT measured_at FROM service_state WHERE id = 1').first<{ measured_at: number | null }>();
  if (state?.measured_at != null && now - state.measured_at < settings.get('storage.measure_interval_s')) return false;
  const probe = await env.DB.prepare('SELECT 1 AS one').run();
  const d1Bytes = probe.meta.size_after ?? 0;
  let r2Bytes = 0;
  const maxPages = settings.get('storage.measure_max_pages');
  for (const bucket of [env.INDEX, env.BACKUPS]) {
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const list = await bucket.list(cursor === undefined ? { limit: 1000 } : { limit: 1000, cursor });
      for (const o of list.objects) r2Bytes += o.size;
      if (!list.truncated) {
        cursor = undefined;
        break;
      }
      cursor = list.cursor;
    }
    if (cursor !== undefined) deps.log.log('warn', 'storage.measure_partial', { pages: maxPages });
  }
  const m = { d1Bytes, r2Bytes };
  const verdict = evaluateStorage(m, settings);
  await recordStorageStatement(env.DB, m, verdict, now).run();
  if (verdict.level !== 'ok') deps.log.log('warn', 'storage.level', { level: verdict.level, d1Pct: Math.round(verdict.d1Pct), r2Pct: Math.round(verdict.r2Pct) });
  return true;
}
