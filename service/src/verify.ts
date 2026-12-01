// The verifier job (architecture 9): `verify(seed, tag, tagOid)` reads one tag of one repository (src/seed/read.ts) and then, in ONE D1 batch (one
// transaction), either records the version or records the rejection. Nothing here runs anything it reads.
//
//   recorded   the `versions` row, its `version_docs` and `dependencies` rows, the `version` leaf of the transparency log (24.2), the tag
//              `recorded`, the seed `active` (and `first_listed_at` when it is the first), an `audit_log` row, `index_state.dirty`, and the
//              `verifications` row: all or none (stage 1's `logStatements` is put in the same batch as the INSERT of the version);
//   rejected   the tag `rejected` with a reason code (never free text from the host) and the `verifications` row;
//   retry      a transient failure (host down, timeout, 429): the tag `retry` with `attempts` and `next_attempt_at`, up to `verify_attempts`
//              times, then `rejected: host_unavailable` (4.4);
//   alias      the tag names a version a recorded tag already holds at the SAME commit: the tag is `recorded` as an alias, no second version;
//   conflict   ... at ANOTHER commit: the first wins, this tag is `conflict` and a `tag_events` row flags it for the reviewers.
// Idempotent: a tag in a final state returns what is stored; a `verifications` row per (seed, tag, commit) is the record of the job.
import type { Deps } from './deps';
import { type ErrorCode, limitCodeFromError } from './error-codes';
import { auditStatement } from './db/audit';
import { guardFailure, seedSourceStillReadable } from './db/guard';
import { parseRegistryVersion } from './rules';
import { type ReadOutcome, type ReadSettings, type VersionRecord, readVersion } from './seed/read';
import { type Settings } from './settings';
import { logStatements } from './translog/append';
import type { FetchLimits } from './seams/git-fetcher';

export interface VerifyJob {
  seedId: number;
  tag: string;
  /** The advertised object id of the tag, what the poller saw and the fetch wants. */
  tagOid: string;
}

export type VerifyOutcome =
  | { status: 'recorded'; versionId: number; logIndex: number | null; alias: boolean; contentHash: string | null; treeOid: string }
  | { status: 'rejected'; reason: string }
  | { status: 'retry'; reason: string; attempts: number; nextAttemptAt: number }
  | { status: 'conflict' }
  /** Nothing was written: the job is not for this tag any more, or the service cannot take the write now (read-only, the day's leaf limit). */
  | { status: 'skipped'; why: 'unknown_tag' | 'tag_oid_changed' | 'commit_changed' | 'seed_not_readable' | 'read_only' | 'log_leaves_per_day' };

export interface VerifyBindings {
  DB: D1Database;
  /** The R2 bucket the page texts go to, content-addressed under `pagetext/SHA256.md` (28.3). */
  INDEX: R2Bucket;
}

/** The read settings of one job, from the settings of the invocation. */
export function readSettingsOf(s: Settings): ReadSettings {
  const fetch: FetchLimits = {
    maxBytes: s.get('fetch_max_bytes'),
    maxMs: s.get('fetch_max_ms'),
    maxObjects: s.get('pack_max_objects'),
    maxObjectBytes: s.get('max_file_bytes'),
    maxInflatedBytes: s.get('max_tree_bytes'),
    maxDeltaDepth: s.get('pack_max_delta_depth'),
  };
  return {
    fetch,
    maxFiles: s.get('max_files'),
    maxDepth: s.get('max_depth'),
    treeMaxEntries: s.get('tree_max_entries'),
    manifest: {
      maxBytes: s.get('manifest_max_bytes'),
      descriptionMaxChars: s.get('description_max_chars'),
      licenseMaxChars: s.get('license_max_chars'),
      stringMaxChars: s.get('manifest_string_max_chars'),
      depsMax: s.get('manifest_deps_max'),
      modulesMax: s.get('manifest_modules_max'),
      targetsMax: s.get('manifest_targets_max'),
      acceptTargets: s.get('manifest_accept_targets'),
    },
    pageTextMaxBytes: s.get('page_text_max_bytes'),
    notesMaxBytes: s.get('notes_max_bytes'),
    seedPageFile: s.get('seed_page_file'),
    changelogMaxBytes: s.get('changelog_file_max_bytes'),
  };
}

interface SeedRow {
  id: number;
  name: string;
  read_url: string;
  subdir: string;
  status: string;
  owner: string;
}
interface TagRow {
  id: number;
  tag: string;
  version: string;
  tag_oid: string;
  commit_oid: string;
  state: string;
  reason: string | null;
  attempts: number;
}

const FINAL_TAG_STATES = ['recorded', 'rejected', 'conflict'];

export async function verify(deps: Deps, b: VerifyBindings, job: VerifyJob): Promise<VerifyOutcome> {
  const db = b.DB;
  const seed = await db
    .prepare('SELECT s.id, s.name, s.read_url, s.subdir, s.status, a.username AS owner FROM seeds s JOIN accounts a ON a.id = s.owner_id WHERE s.id = ?')
    .bind(job.seedId)
    .first<SeedRow>();
  const tag = await db
    .prepare('SELECT id, tag, version, tag_oid, commit_oid, state, reason, attempts FROM tags WHERE seed_id = ? AND tag = ?')
    .bind(job.seedId, job.tag)
    .first<TagRow>();
  if (seed === null || tag === null) return { status: 'skipped', why: 'unknown_tag' };
  if (seed.status === 'suspended' || seed.status === 'withdrawn' || seed.status === 'taken_down') return { status: 'skipped', why: 'seed_not_readable' };
  if (tag.tag_oid !== job.tagOid) return { status: 'skipped', why: 'tag_oid_changed' };
  const seedName = `${seed.owner}/${seed.name}`;

  // idempotent: a final state returns what is stored
  if (FINAL_TAG_STATES.includes(tag.state)) {
    if (tag.state === 'rejected') return { status: 'rejected', reason: tag.reason ?? 'unknown' };
    if (tag.state === 'conflict') return { status: 'conflict' };
    const v = await db.prepare('SELECT id, content_hash, tree_oid FROM versions WHERE seed_id = ? AND version = ?').bind(seed.id, tag.version).first<{ id: number; content_hash: string | null; tree_oid: string }>();
    if (v !== null) return { status: 'recorded', versionId: v.id, logIndex: null, alias: false, contentHash: v.content_hash, treeOid: v.tree_oid };
  }

  const now = deps.clock.nowSeconds();

  // one version, one commit: a recorded version of this number decides without any fetch
  const existing = await db.prepare('SELECT v.id, v.commit_oid, v.tag_id, v.content_hash, v.tree_oid FROM versions v WHERE v.seed_id = ? AND v.version = ?').bind(seed.id, tag.version).first<{ id: number; commit_oid: string; tag_id: number; content_hash: string | null; tree_oid: string }>();
  if (existing !== null && existing.tag_id !== tag.id) return settleExisting(deps, db, seed, tag, existing, now);

  const settings = await deps.loadSettings();
  const started = deps.clock.nowMs();
  try {
    await db
      .prepare(
        `INSERT INTO verifications (seed_id, tag, commit_oid, state, started_at) VALUES (?, ?, ?, 'running', ?)
         ON CONFLICT (seed_id, tag, commit_oid) DO UPDATE SET state = 'running', error_code = NULL, started_at = excluded.started_at, finished_at = NULL`,
      )
      .bind(seed.id, tag.tag, tag.commit_oid, now)
      .run();
  } catch (e) {
    // the read-only switch (29.3) refuses even this row: the job waits, nothing was read
    if (limitCodeFromError(e) === 'read_only') return { status: 'skipped', why: 'read_only' };
    throw e;
  }
  await db.prepare("UPDATE tags SET state = 'verifying' WHERE id = ? AND state IN ('seen', 'retry', 'skipped_backfill', 'verifying')").bind(tag.id).run();

  let outcome: ReadOutcome;
  try {
    outcome = await readVersion(
      deps.gitFetcher,
      { readUrl: seed.read_url, subdir: seed.subdir, seedName, tagVersion: tag.version, tagOid: job.tagOid, expectedCommit: tag.commit_oid },
      readSettingsOf(settings),
    );
  } catch (e) {
    // an adapter that throws (a bug, an unconfigured production default) is a transient failure, never a verdict on the seed
    deps.log.log('error', 'verify.read_threw', { seedId: seed.id, error: e instanceof Error ? e.name : 'unknown' });
    outcome = { kind: 'transient', reason: 'unreachable', stats: { bytes: 0, objects: 0, inflatedBytes: 0, requests: 0 } };
  }
  const ms = Math.max(0, deps.clock.nowMs() - started);
  const stats = outcome.kind === 'record' ? outcome.record.stats : outcome.stats;
  const finish = (state: string, code: string | null): D1PreparedStatement =>
    db
      .prepare('UPDATE verifications SET state = ?, error_code = ?, bytes_fetched = ?, objects = ?, ms = ?, finished_at = ? WHERE seed_id = ? AND tag = ? AND commit_oid = ?')
      .bind(state, code, stats.bytes, stats.objects, ms, deps.clock.nowSeconds(), seed.id, tag.tag, tag.commit_oid);

  switch (outcome.kind) {
    case 'stale':
      await db.batch([db.prepare("UPDATE tags SET state = 'seen' WHERE id = ? AND state = 'verifying'").bind(tag.id), finish('stale', 'tag_moved')]);
      return { status: 'skipped', why: 'commit_changed' };
    case 'reject':
      return reject(deps, db, tag, outcome.reason, finish);
    case 'transient': {
      const attempts = tag.attempts + 1;
      if (attempts >= settings.get('verify_attempts')) return reject(deps, db, tag, 'host_unavailable', finish, attempts);
      const delay = outcome.retryAfterSeconds ?? settings.get('verify_retry_base_s') * 2 ** (attempts - 1);
      const next = deps.clock.nowSeconds() + delay;
      await db.batch([db.prepare("UPDATE tags SET state = 'retry', reason = ?, attempts = ?, next_attempt_at = ? WHERE id = ?").bind(outcome.reason, attempts, next, tag.id), finish('retry', outcome.reason)]);
      return { status: 'retry', reason: outcome.reason, attempts, nextAttemptAt: next };
    }
    case 'record':
      return record(deps, b, seed, seedName, tag, outcome.record, finish);
  }
}

type Finish = (state: string, code: string | null) => D1PreparedStatement;

async function reject(deps: Deps, db: D1Database, tag: TagRow, reason: ErrorCode | 'host_unavailable', finish: Finish, attempts = tag.attempts): Promise<VerifyOutcome> {
  await db.batch([db.prepare("UPDATE tags SET state = 'rejected', reason = ?, attempts = ?, next_attempt_at = NULL WHERE id = ?").bind(reason, attempts, tag.id), finish('rejected', reason)]);
  deps.log.log('info', 'verify.rejected', { reason });
  return { status: 'rejected', reason };
}

/** The tag names a version that another tag already holds: the same commit makes this tag an alias, another commit a conflict (4.4). */
async function settleExisting(deps: Deps, db: D1Database, seed: SeedRow, tag: TagRow, existing: { id: number; commit_oid: string; tag_id: number; content_hash: string | null; tree_oid: string }, now: number): Promise<VerifyOutcome> {
  // the version is this tag's own (a second run of the same job lost a race with the first): it is recorded, not an alias of itself
  if (existing.tag_id === tag.id) return { status: 'recorded', versionId: existing.id, logIndex: null, alias: false, contentHash: existing.content_hash, treeOid: existing.tree_oid };
  if (existing.commit_oid === tag.commit_oid) {
    await db.prepare("UPDATE tags SET state = 'recorded', alias_of = ?, reason = NULL, next_attempt_at = NULL WHERE id = ?").bind(existing.tag_id, tag.id).run();
    return { status: 'recorded', versionId: existing.id, logIndex: null, alias: true, contentHash: existing.content_hash, treeOid: existing.tree_oid };
  }
  await db.batch([
    db.prepare("UPDATE tags SET state = 'conflict', reason = 'conflict', next_attempt_at = NULL WHERE id = ?").bind(tag.id),
    db.prepare("INSERT INTO tag_events (seed_id, tag, kind, old_commit, new_commit, at) VALUES (?, ?, 'conflict', ?, ?, ?)").bind(seed.id, tag.tag, existing.commit_oid, tag.commit_oid, now),
  ]);
  deps.log.log('warn', 'verify.conflict', { seedId: seed.id });
  return { status: 'conflict' };
}

async function record(deps: Deps, b: VerifyBindings, seed: SeedRow, seedName: string, tag: TagRow, rec: VersionRecord, finish: Finish): Promise<VerifyOutcome> {
  const db = b.DB;
  const now = deps.clock.nowSeconds();
  const m = rec.manifest;
  const parsed = parseRegistryVersion(tag.version);
  if (parsed === null) return reject(deps, db, tag, 'invalid_version', finish);

  // the page text first, content-addressed: a stray object is harmless (the same text is the same object), a row without its text is not
  if (rec.page !== null) {
    const key = `pagetext/${rec.page.sha256}.md`;
    if ((await b.INDEX.head(key)) === null) await b.INDEX.put(key, rec.page.text, { httpMetadata: { contentType: 'text/markdown; charset=utf-8' } });
  }

  const json = (list: { name: string; min: string }[]): string => JSON.stringify(Object.fromEntries(list.map((r) => [r.name, r.min])));
  const leaf = await logStatements(db, [{ seedId: seed.id, event: { kind: 'version', seed: seedName, version: tag.version, commit: rec.commitOid, tree: rec.treeOid, hash: rec.contentHash, at: now } }]);
  const statements: D1PreparedStatement[] = [
    seedSourceStillReadable(db, seed),
    db
      .prepare(
        `INSERT INTO versions (seed_id, version, is_pre, tag_id, commit_oid, tree_oid, content_hash, tomato_min, modules, requires, published_at, listed_at,
           description, license, requires_test, targets, notes, notes_source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        seed.id, tag.version, parsed.pre === null ? 0 : 1, tag.id, rec.commitOid, rec.treeOid, rec.contentHash, m.tomatoMin, JSON.stringify(m.modules), json(m.requires), rec.publishedAt, now,
        m.description, m.license, json(m.requiresTest), m.targets === null ? null : JSON.stringify(m.targets), rec.notes, rec.notesSource,
      ),
  ];
  if (rec.page !== null) {
    statements.push(
      db.prepare('INSERT INTO version_docs (version_id, source, sha256, size, truncated) VALUES ((SELECT id FROM versions WHERE seed_id = ? AND version = ?), ?, ?, ?, ?)').bind(seed.id, tag.version, rec.page.source, rec.page.sha256, rec.page.size, rec.page.truncated ? 1 : 0),
    );
  }
  for (const [kind, list] of [['seeds', m.requires], ['test', m.requiresTest]] as const) {
    for (const r of list) {
      statements.push(db.prepare('INSERT INTO dependencies (version_id, dep_key, dep_name, min_version, kind) VALUES ((SELECT id FROM versions WHERE seed_id = ? AND version = ?), ?, ?, ?, ?)').bind(seed.id, tag.version, r.key, r.name, r.min, kind));
    }
  }
  const logAt = statements.length; // the leaf's INSERT ... RETURNING idx is the next statement
  statements.push(...leaf);
  statements.push(
    db.prepare("UPDATE tags SET state = 'recorded', reason = NULL, next_attempt_at = NULL WHERE id = ?").bind(tag.id),
    db.prepare("UPDATE seeds SET status = CASE WHEN status = 'pending' THEN 'active' ELSE status END, first_listed_at = COALESCE(first_listed_at, ?), last_new_version_at = ? WHERE id = ?").bind(now, now, seed.id),
    db.prepare('UPDATE index_state SET dirty = 1 WHERE id = 1'),
    auditStatement(db, { at: now, actorKind: 'system', actorId: null, action: 'version.recorded', target: `${seedName}@${tag.version}`, detail: { commit: rec.commitOid, tree: rec.treeOid, hashed: rec.contentHash !== null }, public: false }),
    finish('recorded', null),
  );

  try {
    const results = await db.batch(statements);
    const idx = (results[logAt]?.results[0] as { idx: number } | undefined)?.idx ?? null;
    const v = await db.prepare('SELECT id FROM versions WHERE seed_id = ? AND version = ?').bind(seed.id, tag.version).first<{ id: number }>();
    deps.log.log('info', 'verify.recorded', { seedId: seed.id, hashed: rec.contentHash !== null });
    return { status: 'recorded', versionId: (v as { id: number }).id, logIndex: idx, alias: false, contentHash: rec.contentHash, treeOid: rec.treeOid };
  } catch (e) {
    if (guardFailure(e) === 'seed_source') {
      await db.batch([
        db.prepare("UPDATE tags SET state = 'seen', next_attempt_at = NULL WHERE id = ? AND state = 'verifying'").bind(tag.id),
        finish('stale', null),
      ]);
      return { status: 'skipped', why: 'seed_not_readable' };
    }
    const code = limitCodeFromError(e);
    if (code === 'version_limit_reached') return reject(deps, db, tag, 'version_limit_reached', finish);
    if (code === 'read_only' || code === 'log_leaves_per_day') {
      // not a verdict on the seed: nothing is written and the job is tried again later
      await db.prepare("UPDATE tags SET state = 'retry', reason = ? WHERE id = ? AND state = 'verifying'").bind(code, tag.id).run();
      return { status: 'skipped', why: code };
    }
    // the UNIQUE (seed_id, version) of a race with another tag of the same version: decide as for any second tag
    if (/UNIQUE constraint failed: versions\./.test(e instanceof Error ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ''}` : '')) {
      const other = await db.prepare('SELECT v.id, v.commit_oid, v.tag_id, v.content_hash, v.tree_oid FROM versions v WHERE v.seed_id = ? AND v.version = ?').bind(seed.id, tag.version).first<{ id: number; commit_oid: string; tag_id: number; content_hash: string | null; tree_oid: string }>();
      if (other !== null) return settleExisting(deps, db, seed, tag, other, now);
    }
    throw e;
  }
}
