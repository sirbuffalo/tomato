// The triggers that bypass the schedule but not the limits (architecture 8.3, 8.4, 7): `refresh` and `publish` (the owner), `ask` (anyone: an
// unseen version), and a VIEW of a stale seed (the seed page and the two API calls). The routes are stage 7's and the pages stage 9's; they call
// these functions. Each takes the seed's lease with ONE conditional UPDATE, so a hundred concurrent callers queue ONE poll, and each takes a token
// from the host's bucket shared with the scheduled poller (src/poll/hosts.ts).
import type { Deps } from '../deps';
import type { PollReason } from '../jobs/messages';
import { parseRegistryVersion } from '../rules';
import type { Settings } from '../settings';
import { hostBackoffs, hostKey, hostOf, returnHostToken, takeHostTokens } from './hosts';

export type TriggerResult = { queued: true; lease: number } | { queued: false; why: 'not_listed' | 'cooldown_or_busy' | 'host_busy' };

/** Puts the lease back when the poll was not queued after all. */
function releaseLease(db: D1Database, seedId: number, lease: number): D1PreparedStatement {
  return db.prepare('UPDATE seeds SET lease_until = 0 WHERE id = ? AND lease_until = ?').bind(seedId, lease);
}

/**
 * `refresh`, `publish` and the read of an `ask`: queue a poll of the seed NOW, unless the seed was read in the last `refresh_cooldown_s` (the floor
 * that keeps the registry from being a tool for hammering a host: one read a minute per seed, for everyone together), a poll of it is already
 * under way (its lease), or its host's bucket is empty. Pending and listed seeds only.
 */
export async function requestPoll(deps: Deps, db: D1Database, seedId: number, reason: Exclude<PollReason, 'schedule' | 'view'>, want?: string): Promise<TriggerResult> {
  const settings = await deps.loadSettings();
  const now = deps.clock.nowSeconds();
  const lease = now + settings.get('poll_lease_s');
  const row = await db
    .prepare(
      `UPDATE seeds SET lease_until = ?1
       WHERE id = ?2 AND status IN ('pending', 'active') AND lease_until < ?3 AND (last_poll_at IS NULL OR last_poll_at <= ?3 - ?4)
       RETURNING host, read_url`,
    )
    .bind(lease, seedId, now, settings.get('refresh_cooldown_s'))
    .first<{ host: string; read_url: string }>();
  if (row === null) {
    const listed = await db.prepare("SELECT 1 AS ok FROM seeds WHERE id = ? AND status IN ('pending', 'active')").bind(seedId).first();
    return { queued: false, why: listed === null ? 'not_listed' : 'cooldown_or_busy' };
  }
  const host = row.host !== '' ? row.host : (hostOf(row.read_url) ?? '');
  const backingOff = (await hostBackoffs(db, now, [host])).has(host);
  const [granted] = backingOff ? [] : await takeHostTokens(db, now, [host], settings);
  if (granted !== true) {
    await releaseLease(db, seedId, lease).run();
    return { queued: false, why: 'host_busy' };
  }
  try {
    await deps.jobs.send([want === undefined ? { kind: 'poll', seedId, lease, reason } : { kind: 'poll', seedId, lease, reason, want }]);
  } catch (e) {
    await db.batch([releaseLease(db, seedId, lease), returnHostToken(db, now, host)]);
    throw e;
  }
  deps.log.log('info', 'poll.requested', { seedId, reason });
  return { queued: true, lease };
}

export type AskAnswer =
  | { state: 'listed' }
  | { state: 'rejected'; reason: string }
  | { state: 'conflict' }
  /** A tag of the version is known and waits for (or is in) its verification; `queued` when its verification was queued by this ask. */
  | { state: 'pending'; queued: boolean }
  /** No tag of the version is known: a read of the repository was queued (or the read floor or the host's bucket said not now). */
  | { state: 'reading'; queued: boolean; why?: 'cooldown_or_busy' | 'host_busy' }
  | { state: 'not_listed' }
  | { state: 'invalid_version' };

/**
 * `POST /api/v1/ask {seed, version}` (section 7): a user asks for a version the index does not have. Answers from D1 when the version's tag is
 * known (a `skipped_backfill` tag, or a `seen` one waiting for its turn, is verified now); otherwise queues a read of the repository under the per-seed floor. A malformed version or a
 * seed that is not listed reads nothing.
 */
export async function ask(deps: Deps, db: D1Database, seedId: number, version: string): Promise<AskAnswer> {
  if (parseRegistryVersion(version) === null) return { state: 'invalid_version' };
  const seed = await db.prepare("SELECT 1 AS ok FROM seeds WHERE id = ? AND status IN ('pending', 'active')").bind(seedId).first();
  if (seed === null) return { state: 'not_listed' };
  const tags = (
    await db
      .prepare('SELECT tag, tag_oid, state, reason, gone_at FROM tags WHERE seed_id = ? AND version = ? ORDER BY first_seen_at, id')
      .bind(seedId, version)
      .all<{ tag: string; tag_oid: string; state: string; reason: string | null; gone_at: number | null }>()
  ).results;
  if (tags.some((t) => t.state === 'recorded')) return { state: 'listed' };
  // a tag that waits for its turn (a `skipped_backfill` one, or a `seen` one behind `verify_per_poll` with no job in flight) is verified NOW:
  // the tag's lease (`next_attempt_at`) means that of a hundred asks at once, one queues the verification
  const waiting = tags.filter((t) => (t.state === 'seen' || t.state === 'skipped_backfill') && t.gone_at === null);
  if (waiting.length > 0 || tags.some((t) => t.state === 'verifying' || t.state === 'retry')) {
    const settings = await deps.loadSettings();
    const now = deps.clock.nowSeconds();
    for (const t of waiting) {
      const won = await db
        .prepare("UPDATE tags SET next_attempt_at = ?1 WHERE seed_id = ?2 AND tag = ?3 AND state IN ('seen', 'skipped_backfill') AND gone_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= ?4) RETURNING tag_oid")
        .bind(now + settings.get('poll_lease_s'), seedId, t.tag, now)
        .first<{ tag_oid: string }>();
      if (won !== null) {
        try {
          await deps.jobs.send([{ kind: 'verify', seedId, tag: t.tag, tagOid: won.tag_oid }]);
        } catch (e) {
          await db.prepare("UPDATE tags SET next_attempt_at = NULL WHERE seed_id = ? AND tag = ? AND next_attempt_at = ? AND state IN ('seen', 'skipped_backfill')")
            .bind(seedId, t.tag, now + settings.get('poll_lease_s')).run();
          throw e;
        }
        return { state: 'pending', queued: true };
      }
    }
    return { state: 'pending', queued: false };
  }
  const conflict = tags.find((t) => t.state === 'conflict');
  const rejected = tags.find((t) => t.state === 'rejected');
  if (rejected !== undefined) return { state: 'rejected', reason: rejected.reason ?? 'unknown' };
  if (conflict !== undefined) return { state: 'conflict' };
  const r = await requestPoll(deps, db, seedId, 'ask', version);
  if (r.queued) return { state: 'reading', queued: true };
  if (r.why === 'not_listed') return { state: 'not_listed' };
  return { state: 'reading', queued: false, why: r.why };
}

export interface ViewInput {
  seedId: number;
  /** The request's method: only GET triggers (8.4). */
  method: string;
  /** The visitor's address as a KEYED HMAC (the caller holds `IP_HMAC_KEY`; this module never sees an address). */
  ipKey: string;
}

export type ViewResult =
  | { queued: true; lease: number }
  | { queued: false; why: 'not_get' | 'not_listed' | 'fresh' | 'gap' | 'busy' | 'ip_limit' | 'global_limit' | 'host_busy' };

/**
 * Refresh on view (8.4), the trigger the seed page and the two API calls use. It NEVER makes the request wait: it hands the work to
 * `ctx.waitUntil` and returns at once; the page answers from D1 and says "checked N minutes ago" (and "refreshing" while the lease is held).
 */
export function viewTrigger(deps: Deps, db: D1Database, ctx: { waitUntil(p: Promise<unknown>): void }, input: ViewInput): void {
  ctx.waitUntil(
    viewRefresh(deps, db, input).catch((e: unknown) => {
      deps.log.log('error', 'view.refresh_failed', { seedId: input.seedId, error: e instanceof Error ? e.name : 'unknown' });
    }),
  );
}

/**
 * The steps of 8.4, stopping at the first "no": a GET; a LISTED seed (`active`); stale (`now - last_ok_poll_at >= view_refresh_after_s`); the
 * per-seed gap (`next_view_refresh_ok_at`, which doubles with each consecutive failure up to the floor); the lease (one conditional UPDATE: of a
 * hundred concurrent views one goes on); then the per-IP and global limits and the host's bucket, which count POLLS QUEUED, not views (they are
 * taken after the lease, so concurrent views of one seed cost one count; a refusal gives the counts and the lease back).
 */
export async function viewRefresh(deps: Deps, db: D1Database, input: ViewInput): Promise<ViewResult> {
  if (input.method !== 'GET') return { queued: false, why: 'not_get' };
  const settings = await deps.loadSettings();
  const now = deps.clock.nowSeconds();
  const seed = await db
    .prepare('SELECT status, host, read_url, last_ok_poll_at, last_viewed_at, next_view_refresh_ok_at, view_refresh_failures, poll_interval_s FROM seeds WHERE id = ?')
    .bind(input.seedId)
    .first<{ status: string; host: string; read_url: string; last_ok_poll_at: number | null; last_viewed_at: number | null; next_view_refresh_ok_at: number; view_refresh_failures: number; poll_interval_s: number }>();
  if (seed === null || seed.status !== 'active') return { queued: false, why: 'not_listed' };
  // the view itself is remembered for the warm tier (8.3), at most once per `view_mark_gap_s`: a time only, no visitor
  if (seed.last_viewed_at === null || now - seed.last_viewed_at >= settings.get('view_mark_gap_s')) {
    await db.prepare('UPDATE seeds SET last_viewed_at = ? WHERE id = ?').bind(now, input.seedId).run();
  }
  if (seed.last_ok_poll_at !== null && now - seed.last_ok_poll_at < settings.get('view_refresh_after_s')) return { queued: false, why: 'fresh' };
  if (now < seed.next_view_refresh_ok_at) return { queued: false, why: 'gap' };

  const lease = now + settings.get('poll_lease_s');
  const won = await db
    .prepare("UPDATE seeds SET lease_until = ?1 WHERE id = ?2 AND status = 'active' AND lease_until < ?3 AND next_view_refresh_ok_at <= ?3 RETURNING id")
    .bind(lease, input.seedId, now)
    .first();
  if (won === null) return { queued: false, why: 'busy' };

  const host = seed.host !== '' ? seed.host : (hostOf(seed.read_url) ?? '');
  const refused = await takeViewCounts(db, now, input.ipKey, settings);
  if (refused !== null) {
    await releaseLease(db, input.seedId, lease).run();
    return { queued: false, why: refused };
  }
  const backingOff = (await hostBackoffs(db, now, [host])).has(host);
  const [granted] = backingOff ? [] : await takeHostTokens(db, now, [host], settings);
  if (granted !== true) {
    await db.batch([releaseLease(db, input.seedId, lease), ...giveBackViewCounts(db, now, input.ipKey)]);
    return { queued: false, why: 'host_busy' };
  }
  const gap = Math.min(settings.get('poll_floor_s'), settings.get('view_refresh_min_gap_s') * 2 ** Math.min(seed.view_refresh_failures, 30));
  const interval = seed.poll_interval_s > 0 ? seed.poll_interval_s : settings.get('poll_floor_s');
  // a view's poll moves the seed's clock too, so a viewed seed is not polled twice for one look (8.3)
  await db.prepare('UPDATE seeds SET next_view_refresh_ok_at = ?, next_poll_at = ? WHERE id = ? AND lease_until = ?').bind(now + gap, now + interval, input.seedId, lease).run();
  try {
    await deps.jobs.send([{ kind: 'poll', seedId: input.seedId, lease, reason: 'view' }]);
  } catch (e) {
    await db.batch([releaseLease(db, input.seedId, lease), returnHostToken(db, now, host), ...giveBackViewCounts(db, now, input.ipKey)]);
    throw e;
  }
  return { queued: true, lease };
}

const HOUR = 3_600;
const MINUTE = 60;

function viewKeys(now: number, ipKey: string): { ip: [string, number]; all: [string, number] } {
  return { ip: [hostKey('view_poll_ip', ipKey), now - (now % HOUR)], all: ['view_poll_all', now - (now % MINUTE)] };
}

/** Takes one count of the global per-minute and the per-IP per-hour limits. Returns the refusal, or null when both were granted. */
async function takeViewCounts(db: D1Database, now: number, ipKey: string, settings: Settings): Promise<'ip_limit' | 'global_limit' | null> {
  const k = viewKeys(now, ipKey);
  const take = (key: string, window: number, limit: number): D1PreparedStatement =>
    db
      .prepare('INSERT INTO rate_counters (key, window_start, count) SELECT ?1, ?2, 1 WHERE ?3 > 0 ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1 WHERE count < ?3 RETURNING count')
      .bind(key, window, limit);
  const [all, ip] = await db.batch([take(...k.all, settings.get('view_poll_per_minute')), take(...k.ip, settings.get('view_poll_per_ip_per_hour'))]);
  const gotAll = (all?.results.length ?? 0) > 0;
  const gotIp = (ip?.results.length ?? 0) > 0;
  if (gotAll && gotIp) return null;
  const back: D1PreparedStatement[] = [];
  if (gotAll) back.push(db.prepare('UPDATE rate_counters SET count = MAX(0, count - 1) WHERE key = ? AND window_start = ?').bind(...k.all));
  if (gotIp) back.push(db.prepare('UPDATE rate_counters SET count = MAX(0, count - 1) WHERE key = ? AND window_start = ?').bind(...k.ip));
  if (back.length > 0) await db.batch(back);
  return gotAll ? 'ip_limit' : 'global_limit';
}

function giveBackViewCounts(db: D1Database, now: number, ipKey: string): D1PreparedStatement[] {
  const k = viewKeys(now, ipKey);
  return [k.all, k.ip].map(([key, window]) => db.prepare('UPDATE rate_counters SET count = MAX(0, count - 1) WHERE key = ? AND window_start = ?').bind(key, window));
}
