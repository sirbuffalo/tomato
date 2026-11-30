// One `poll(seed)` job (architecture 8.2): read the tags of one seed and apply THE RULE of 4.4.
//
//   1. Take the seed's lease: one conditional UPDATE. It goes on only while the lease is the one the producer took (the value in the message) or
//      has run out; another poll of the same seed (a duplicate message, a view and the tick at once) is dropped.
//   2. List the tags (`TagSource`: `git ls-remote --tags` semantics, all of them, every time) under `tags_max` and `ls_refs_max_bytes`.
//   3. `tag_set_hash` unchanged: nothing to apply; only the next poll time is written (ONE D1 write), plus the verification of tags still waiting.
//   4. Otherwise the rule engine (src/poll/rules.ts) turns known and observed tags into actions, applied in ONE D1 batch (a transaction).
//   5. Up to `verify_per_poll` candidates (the newest first; a version someone asked for first of all) are leased and queued as `verify` jobs.
//   6. The seed's health (27.2), its next poll time (8.3), the lease cleared.
// A failed read is a failure of health, never a deletion of anything. A 429 or a `Retry-After` backs off the whole host and counts against no one.
// Notices (a moved tag, the health mails) are given to the Notifier BEFORE the write that would stop them being given again, and the Notifier is
// idempotent by state, so a crash between the two sends a notice late, never loses it, never sends it twice.
import { auditStatement } from '../db/audit';
import type { Deps } from '../deps';
import { ERROR_CODES } from '../error-codes';
import type { PollReason } from '../jobs/messages';
import type { NoticeEvent } from '../seams/notifier';
import type { TagReadResult } from '../seams/tag-source';
import type { Settings } from '../settings';
import { formatTime } from '../translog/leaf';
import { dirtyStatement, requestGenerate } from './generate';
import { type FailureKind, type HealthChange, type HealthRow, type Health, isHostIncident, onFailure, onSuccess, readVerdict } from './health';
import { backoffStatement, hostOf } from './hosts';
import { type KnownTag, type TagAction, type TagState, applyTagRules, chooseCandidates, tagSetHash } from './rules';
import { intervalOf, nextPollAt } from './schedule';

export interface PollJob {
  seedId: number;
  /** The `lease_until` the producer took (0 when none). */
  lease: number;
  reason: PollReason;
  want?: string;
}

export type PollOutcome =
  | { status: 'dropped'; why: 'leased_elsewhere_or_not_listed' }
  | { status: 'unchanged'; queued: number }
  | { status: 'applied'; queued: number; recorded: number; moved: number; gone: number; deferred: number }
  | { status: 'flagged'; flag: 'too_many_tags'; queued: number }
  | { status: 'failed'; failure: FailureKind; hostIncident: boolean; health: Health }
  | { status: 'backoff'; until: number };

interface SeedRow {
  id: number;
  owner_id: number;
  owner: string;
  name: string;
  status: string;
  read_url: string;
  host: string;
  flags: string;
  tag_set_hash: string | null;
  first_read_at: number | null;
  last_new_tag_at: number | null;
  last_viewed_at: number | null;
  poll_failures: number;
  health: string;
  first_failure_at: number | null;
  warned_at: number | null;
  unreachable_since: number | null;
}

/** Lists bigger than this go to D1 as several statements (a statement's text and its bound values stay small: D1 allows 100 KB a statement). */
const CHUNK = 200;
function chunks<T>(list: readonly T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}

/** `YYYY-MM-DD` of a Unix time: the `date` field of a notice. */
export function dateOf(unixSeconds: number): string {
  return formatTime(unixSeconds).slice(0, 10);
}

function healthRow(seed: SeedRow): HealthRow {
  return { health: seed.health as Health, pollFailures: seed.poll_failures, firstFailureAt: seed.first_failure_at, warnedAt: seed.warned_at, unreachableSince: seed.unreachable_since };
}

function flagsWith(flags: string, flag: string, on: boolean): string {
  let list: string[] = [];
  try {
    const parsed: unknown = JSON.parse(flags);
    if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    list = [];
  }
  const set = new Set(list);
  if (on) set.add(flag);
  else set.delete(flag);
  return JSON.stringify([...set].sort());
}

export async function readOnlyNow(db: D1Database, settings: Settings): Promise<boolean> {
  if (settings.get('service.read_only')) return true;
  const row = await db.prepare('SELECT read_only FROM service_state WHERE id = 1').first<{ read_only: number }>();
  return row?.read_only === 1;
}

/** The health notices of a change, as Notifier events. */
function healthEvents(seed: SeedRow, host: string, change: HealthChange, now: number): NoticeEvent[] {
  const seedName = `${seed.owner}/${seed.name}`;
  return change.notices.map((n) => {
    const fields: Record<string, string> = { seed: seedName, host, date: dateOf(now) };
    if (n.kind === 'seed_health_warning') {
      fields.failure = n.failure ?? 'unreachable';
      fields.since = dateOf(change.row.firstFailureAt ?? now);
    }
    if (n.kind === 'seed_unreachable') fields.since = dateOf(change.row.firstFailureAt ?? now);
    return { accountId: seed.owner_id, kind: n.kind, subjectKey: seedName, stateKey: n.stateKey, fields, at: now };
  });
}

export async function pollSeed(deps: Deps, db: D1Database, job: PollJob): Promise<PollOutcome> {
  const settings = await deps.loadSettings();
  const now = deps.clock.nowSeconds();
  const myLease = Math.max(now + settings.get('poll_lease_s'), job.lease + 1);
  const took = await db
    .prepare("UPDATE seeds SET lease_until = ?1 WHERE id = ?2 AND status IN ('pending', 'active') AND (lease_until < ?3 OR lease_until = ?4) RETURNING id")
    .bind(myLease, job.seedId, now, job.lease)
    .first();
  if (took === null) return { status: 'dropped', why: 'leased_elsewhere_or_not_listed' };
  try {
    return await pollLeased(deps, db, job, settings, now, myLease);
  } catch (e) {
    // hand the lease back to the message, so the Queue's retry of this message may take it again
    await db.prepare('UPDATE seeds SET lease_until = ? WHERE id = ? AND lease_until = ?').bind(job.lease, job.seedId, myLease).run();
    throw e;
  }
}

async function pollLeased(deps: Deps, db: D1Database, job: PollJob, settings: Settings, now: number, myLease: number): Promise<PollOutcome> {
  const seed = (await db
    .prepare(
      `SELECT s.id, s.owner_id, a.username AS owner, s.name, s.status, s.read_url, s.host, s.flags, s.tag_set_hash, s.first_read_at, s.last_new_tag_at,
         s.last_viewed_at, s.poll_failures, s.health, s.first_failure_at, s.warned_at, s.unreachable_since
       FROM seeds s JOIN accounts a ON a.id = s.owner_id WHERE s.id = ?`,
    )
    .bind(job.seedId)
    .first<SeedRow>()) as SeedRow;
  const host = seed.host !== '' ? seed.host : (hostOf(seed.read_url) ?? '');

  let res: TagReadResult;
  try {
    res = await deps.tagSource.listTags(seed.read_url, { maxTags: settings.get('tags_max'), maxBytes: settings.get('ls_refs_max_bytes'), maxMs: settings.get('fetch_max_ms') });
  } catch (e) {
    // an adapter that throws is a bug or a missing configuration, never a verdict on the repository: the message is tried again
    deps.log.log('error', 'poll.read_threw', { seedId: seed.id, error: e instanceof Error ? e.name : 'unknown' });
    throw e;
  }

  if (!res.ok) {
    const verdict = readVerdict(res.error);
    if (verdict.kind === 'backoff') return backoff(deps, db, seed, host, res.retryAfterSeconds, settings, now, myLease);
    if (verdict.kind === 'failure') return failed(deps, db, seed, host, verdict.failure, job, settings, now, myLease);
    // too many tags (or an answer too large to list): a flag the owner sees; the repository answered, so it is not a failure of health, and what
    // the registry holds stays as it is
    const queued = await queueCandidates(deps, db, seed.id, settings, now, job.want);
    await finish(deps, db, seed, host, settings, now, myLease, { hash: seed.tag_set_hash, flags: flagsWith(seed.flags, 'too_many_tags', true), newTag: false, fullRead: false });
    deps.log.log('info', 'poll.flagged', { seedId: seed.id, flag: 'too_many_tags' });
    return { status: 'flagged', flag: 'too_many_tags', queued };
  }

  const hash = await tagSetHash(res.tags);
  const flags = flagsWith(seed.flags, 'too_many_tags', false);
  if (hash === seed.tag_set_hash) {
    const queued = await queueCandidates(deps, db, seed.id, settings, now, job.want);
    await finish(deps, db, seed, host, settings, now, myLease, { hash, flags, newTag: false, fullRead: true });
    return { status: 'unchanged', queued };
  }

  // the tag set changed: THE RULE
  const known = (
    await db
      .prepare('SELECT tag, version, tag_oid, commit_oid, state, gone_at, moved_commit_oid FROM tags WHERE seed_id = ?')
      .bind(seed.id)
      .all<{ tag: string; version: string; tag_oid: string; commit_oid: string; state: TagState; gone_at: number | null; moved_commit_oid: string | null }>()
  ).results.map((r): KnownTag => ({ tag: r.tag, version: r.version, tagOid: r.tag_oid, commitOid: r.commit_oid, state: r.state, goneAt: r.gone_at, movedCommitOid: r.moved_commit_oid }));
  const readOnly = await readOnlyNow(db, settings);
  const firstListing = known.length === 0 && seed.first_read_at === null;
  const ctx = {
    firstListing,
    backfillMax: settings.get('backfill_max_versions'),
    newRowRoom: readOnly ? 0 : Math.max(0, settings.get('tag_rows_per_seed_max') - known.length),
    eventRoom: Number.MAX_SAFE_INTEGER,
    ...(job.want !== undefined ? { want: job.want } : {}),
  };
  let result = applyTagRules(known, res.tags, ctx);
  if (result.actions.some((a) => a.kind === 'moved' && a.newMove)) {
    // only now is the count of the seed's moved-tag rows needed: a repository that moves tags forever fills no more than the limit (the flag stays on)
    const held = (await db.prepare('SELECT COUNT(*) AS n FROM tag_events WHERE seed_id = ?').bind(seed.id).first<{ n: number }>())?.n ?? 0;
    result = applyTagRules(known, res.tags, { ...ctx, eventRoom: readOnly ? 0 : Math.max(0, settings.get('tag_events_per_seed_max') - held) });
  }
  const seedName = `${seed.owner}/${seed.name}`;
  const moved = result.actions.filter((a): a is Extract<TagAction, { kind: 'moved' }> => a.kind === 'moved');
  const newlyMoved = moved.filter(({ newMove }) => newMove).map(({ tag }) => tag);
  const statements = applyStatements(db, seed.id, seedName, result.actions, now);
  if (newlyMoved.length > 0) {
    statements.push(db.prepare(`UPDATE index_state SET dirty = 1 WHERE id = 1 AND EXISTS (
      SELECT 1 FROM versions v JOIN tags t ON t.id = v.tag_id
      WHERE v.seed_id = ? AND t.tag IN (SELECT value FROM json_each(?)))`).bind(seed.id, JSON.stringify(newlyMoved)));
  }
  if (statements.length > 0) await db.batch(statements);
  if (newlyMoved.length > 0) await requestGenerate(deps, db);

  // a moved tag is a SAFETY notice to the owner, at once (27.3); called on every read that still sees the move (the Notifier mails each state once)
  for (const m of moved) {
    await deps.notifier.notify({
      accountId: seed.owner_id,
      kind: 'tag_moved',
      subjectKey: `${seedName} ${m.tag}`,
      stateKey: m.newCommit,
      fields: { seed: seedName, host, tag: m.tag, date: dateOf(now) },
      at: now,
    });
  }

  const recorded = result.actions.filter((a) => a.kind === 'record_tag').length;
  const queued = await queueCandidates(deps, db, seed.id, settings, now, job.want);
  // a tag left unrecorded for lack of room must be seen as new by the next read: the hash is then not kept
  await finish(deps, db, seed, host, settings, now, myLease, { hash: result.deferred > 0 ? null : hash, flags, newTag: recorded > 0 && !firstListing, fullRead: result.deferred === 0 });
  if (result.deferred > 0) deps.log.log('warn', 'poll.tags_deferred', { seedId: seed.id, deferred: result.deferred, readOnly });
  return { status: 'applied', queued, recorded, moved: moved.length, gone: result.actions.filter((a) => a.kind === 'gone').length, deferred: result.deferred };
}

/** The D1 statements of the rule's actions (one batch, one transaction). Long lists are one statement per chunk, through `json_each`. */
export function applyStatements(db: D1Database, seedId: number, seedName: string, actions: readonly TagAction[], now: number): D1PreparedStatement[] {
  const out: D1PreparedStatement[] = [];
  const of = <K extends TagAction['kind']>(k: K) => actions.filter((a): a is Extract<TagAction, { kind: K }> => a.kind === k);

  for (const part of chunks(of('record_tag'))) {
    out.push(
      db
        .prepare(
          `INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at, state)
           SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), ?2, ?2, json_extract(value, '$[4]')
           FROM json_each(?3)`,
        )
        .bind(seedId, now, JSON.stringify(part.map((a) => [a.tag, a.version, a.tagOid, a.commit, a.state]))),
    );
  }
  const tagList = (list: readonly { tag: string }[], statement: (tags: string) => D1PreparedStatement): void => {
    for (const part of chunks(list)) out.push(statement(JSON.stringify(part.map((a) => a.tag))));
  };
  tagList(of('seen_again'), (tags) => db.prepare('UPDATE tags SET last_seen_at = ?1 WHERE seed_id = ?2 AND tag IN (SELECT value FROM json_each(?3))').bind(now, seedId, tags));
  tagList(of('reappeared'), (tags) => db.prepare('UPDATE tags SET last_seen_at = ?1, gone_at = NULL WHERE seed_id = ?2 AND tag IN (SELECT value FROM json_each(?3))').bind(now, seedId, tags));
  tagList(of('gone'), (tags) => db.prepare('UPDATE tags SET gone_at = ?1 WHERE seed_id = ?2 AND gone_at IS NULL AND tag IN (SELECT value FROM json_each(?3))').bind(now, seedId, tags));
  for (const a of of('readvertised')) {
    // a re-created annotated tag on the SAME commit: only a tag still waiting follows the new tag object (the fetch must want what is advertised)
    out.push(db.prepare("UPDATE tags SET tag_oid = ? WHERE seed_id = ? AND tag = ? AND state IN ('seen', 'retry', 'verifying', 'skipped_backfill')").bind(a.tagOid, seedId, a.tag));
  }
  for (const a of of('moved')) {
    out.push(
      db
        .prepare(
          `UPDATE tags SET last_seen_at = ?1, gone_at = NULL,
             moved_commit_oid = CASE WHEN ?2 THEN ?3 ELSE moved_commit_oid END, moved_seen_at = CASE WHEN ?2 THEN ?1 ELSE moved_seen_at END
           WHERE seed_id = ?4 AND tag = ?5`,
        )
        .bind(now, a.newMove ? 1 : 0, a.newCommit, seedId, a.tag),
    );
    if (a.event) {
      out.push(db.prepare("INSERT INTO tag_events (seed_id, tag, kind, old_commit, new_commit, at) VALUES (?, ?, 'moved', ?, ?, ?)").bind(seedId, a.tag, a.firstCommit, a.newCommit, now));
    }
    if (a.newMove) {
      out.push(auditStatement(db, { at: now, actorKind: 'system', actorId: null, action: 'tag.moved', target: `${seedName}@${a.tag}`, detail: { first: a.firstCommit, now: a.newCommit, queued: a.event } }));
    }
  }
  const gone = of('gone').length;
  const back = of('reappeared').length + of('moved').filter((a) => a.reappeared).length;
  if (gone > 0) out.push(auditStatement(db, { at: now, actorKind: 'system', actorId: null, action: 'tag.gone', target: seedName, detail: { count: gone } }));
  if (back > 0) out.push(auditStatement(db, { at: now, actorKind: 'system', actorId: null, action: 'tag.reappeared', target: seedName, detail: { count: back } }));
  return out;
}

/**
 * Queues the verification of up to `verify_per_poll` waiting tags (8.2 step 4) and leases each (`next_attempt_at` = now + `poll_lease_s`), so the
 * next read does not queue it again while it runs. The lease is written before the send: a lost message is retried when the lease runs out.
 */
export async function queueCandidates(deps: Deps, db: D1Database, seedId: number, settings: Settings, now: number, want?: string): Promise<number> {
  const rows = (
    await db
      .prepare(
        `SELECT tag, version, tag_oid, state, gone_at, next_attempt_at FROM tags
         WHERE seed_id = ?1 AND gone_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= ?2)
           AND (state = 'seen' OR (state = 'skipped_backfill' AND version = ?3))`,
      )
      .bind(seedId, now, want ?? null)
      .all<{ tag: string; version: string; tag_oid: string; state: TagState; gone_at: number | null; next_attempt_at: number | null }>()
  ).results;
  if (rows.length === 0) return 0;
  const chosen = chooseCandidates(
    rows.map((r) => ({ tag: r.tag, version: r.version, tagOid: r.tag_oid, state: r.state, goneAt: r.gone_at, nextAttemptAt: r.next_attempt_at })),
    want !== undefined ? { max: settings.get('verify_per_poll'), now, want } : { max: settings.get('verify_per_poll'), now },
  );
  if (chosen.length === 0) return 0;
  await db
    .prepare('UPDATE tags SET next_attempt_at = ? WHERE seed_id = ? AND tag IN (SELECT value FROM json_each(?))')
    .bind(now + settings.get('poll_lease_s'), seedId, JSON.stringify(chosen.map((c) => c.tag)))
    .run();
  await deps.jobs.send(chosen.map((c) => ({ kind: 'verify' as const, seedId, tag: c.tag, tagOid: c.tagOid })));
  return chosen.length;
}

/** The last write of a successful read: health cleared (27.2), the next poll time (8.3), the hash, the lease released. */
async function finish(
  deps: Deps,
  db: D1Database,
  seed: SeedRow,
  host: string,
  settings: Settings,
  now: number,
  myLease: number,
  /**
   * `fullRead`: every tag the repository listed is now a row. Only such a read is the seed's FIRST READ (`first_read_at`): a read that was
   * refused for too many tags, or whose new tags were deferred (read-only, a limit), leaves the next one a first listing with its backfill cap,
   * and keeps the old tags of that listing from counting as "just pushed".
   */
  o: { hash: string | null; flags: string; newTag: boolean; fullRead: boolean },
): Promise<void> {
  const change = onSuccess(healthRow(seed));
  for (const e of healthEvents(seed, host, change, now)) await deps.notifier.notify(e);
  const lastNewTagAt = o.newTag ? now : seed.last_new_tag_at;
  const interval = intervalOf({ status: seed.status, lastNewTagAt, lastViewedAt: seed.last_viewed_at, pollFailures: 0 }, now, settings);
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE seeds SET lease_until = 0, last_poll_at = ?1, last_ok_poll_at = ?1, tag_set_hash = ?2, next_poll_at = ?3, poll_interval_s = ?4,
           health = 'ok', poll_failures = 0, first_failure_at = NULL, warned_at = NULL, unreachable_since = NULL,
           first_read_at = CASE WHEN ?10 = 1 THEN COALESCE(first_read_at, ?1) ELSE first_read_at END, last_new_tag_at = ?5, host = ?6, flags = ?7, view_refresh_failures = 0
         WHERE id = ?8 AND lease_until = ?9`,
      )
      .bind(now, o.hash, nextPollAt(now, interval, deps.random, settings), interval, lastNewTagAt, host, o.flags, seed.id, myLease, o.fullRead ? 1 : 0),
  ];
  if (change.transition !== null) statements.push(healthAudit(db, seed, change, now));
  if (change.indexChanged) statements.push(dirtyStatement(db));
  if (statements.length === 1) await (statements[0] as D1PreparedStatement).run();
  else await db.batch(statements);
  if (change.indexChanged) await requestGenerate(deps, db);
}

function healthAudit(db: D1Database, seed: SeedRow, change: HealthChange, now: number): D1PreparedStatement {
  return auditStatement(db, {
    at: now,
    actorKind: 'system',
    actorId: null,
    action: 'seed.health',
    target: `${seed.owner}/${seed.name}`,
    detail: { from: change.transition?.from, to: change.transition?.to, failures: change.row.pollFailures },
    public: change.indexChanged,
  });
}

/** A 429 or a `Retry-After`: every seed of the host waits (never longer than the floor); this counts against no one (27.2). */
async function backoff(deps: Deps, db: D1Database, seed: SeedRow, host: string, retryAfter: number | undefined, settings: Settings, now: number, myLease: number): Promise<PollOutcome> {
  const wait = Math.min(settings.get('poll_floor_s'), Math.max(1, retryAfter ?? settings.get('host_backoff_default_s')));
  const until = now + wait;
  const statements = [db.prepare('UPDATE seeds SET lease_until = 0, last_poll_at = ?, next_poll_at = ?, host = ? WHERE id = ? AND lease_until = ?').bind(now, until, host, seed.id, myLease)];
  if (host !== '') statements.push(backoffStatement(db, host, until));
  await db.batch(statements);
  deps.log.log('info', 'poll.host_backoff', { seedId: seed.id, wait });
  return { status: 'backoff', until };
}

/** A failed read: counted toward the seed's health unless the host's trouble is widespread (host_incident); the seed backs off. */
async function failed(deps: Deps, db: D1Database, seed: SeedRow, host: string, failure: FailureKind, _job: PollJob, settings: Settings, now: number, myLease: number): Promise<PollOutcome> {
  let incident = false;
  if (host !== '') {
    const window = now - settings.get('host_incident_window_s');
    const counts = await db
      .prepare(
        `SELECT COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN last_failure_at >= ?1 AND (last_ok_poll_at IS NULL OR last_ok_poll_at < last_failure_at) THEN 1 ELSE 0 END), 0) AS failed
         FROM seeds WHERE host = ?2 AND status IN ('pending', 'active') AND id <> ?3`,
      )
      .bind(window, host, seed.id)
      .first<{ total: number; failed: number }>();
    incident = isHostIncident((counts?.failed ?? 0) + 1, (counts?.total ?? 0) + 1, settings);
  }
  const row = healthRow(seed);
  const tierSeed = { status: seed.status, lastNewTagAt: seed.last_new_tag_at, lastViewedAt: seed.last_viewed_at };
  if (incident) {
    // the host's own trouble: recorded, counted toward nothing, and the seed keeps its ordinary interval
    const interval = intervalOf({ ...tierSeed, pollFailures: row.pollFailures }, now, settings);
    await db
      .prepare("UPDATE seeds SET lease_until = 0, last_poll_at = ?1, last_failure_at = ?1, last_failure_kind = 'host_incident', next_poll_at = ?2, poll_interval_s = ?3, host = ?4 WHERE id = ?5 AND lease_until = ?6")
      .bind(now, nextPollAt(now, interval, deps.random, settings), interval, host, seed.id, myLease)
      .run();
    deps.log.log('info', 'poll.host_incident', { seedId: seed.id });
    return { status: 'failed', failure, hostIncident: true, health: row.health };
  }

  const change = onFailure(row, failure, now, settings);
  for (const e of healthEvents(seed, host, change, now)) await deps.notifier.notify(e);
  const interval = intervalOf({ ...tierSeed, pollFailures: change.row.pollFailures }, now, settings);
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE seeds SET lease_until = 0, last_poll_at = ?1, last_failure_at = ?1, last_failure_kind = ?2, next_poll_at = ?3, poll_interval_s = ?4,
           poll_failures = ?5, first_failure_at = ?6, health = ?7, warned_at = ?8, unreachable_since = ?9, host = ?10,
           view_refresh_failures = MIN(view_refresh_failures + ?11, 1000) -- consecutive failed reads, whatever started them: the view gap doubles with it (8.4)
         WHERE id = ?12 AND lease_until = ?13`,
      )
      .bind(
        now, failure, nextPollAt(now, interval, deps.random, settings), interval, change.row.pollFailures, change.row.firstFailureAt, change.row.health,
        change.row.warnedAt, change.row.unreachableSince, host, 1, seed.id, myLease,
      ),
  ];
  if (change.transition !== null) statements.push(healthAudit(db, seed, change, now));
  if (change.indexChanged) statements.push(dirtyStatement(db));
  await db.batch(statements);
  if (change.indexChanged) await requestGenerate(deps, db);
  deps.log.log('info', 'poll.failed', { seedId: seed.id, failure, health: change.row.health });
  return { status: 'failed', failure, hostIncident: false, health: change.row.health };
}

/** Words for a reason code, for a notice (`reason_text`): the table's own line, never text from a host. */
export function reasonText(reason: string): string {
  return reason in ERROR_CODES ? ERROR_CODES[reason as keyof typeof ERROR_CODES].about : reason;
}

