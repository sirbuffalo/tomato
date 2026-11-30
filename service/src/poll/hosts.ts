// Politeness toward git hosts (architecture 8.3): ONE token bucket per host, shared by every trigger of a poll (the schedule, `refresh`, `publish`,
// `ask`, a view), and a back-off for a host that said 429 or `Retry-After`. Both are rows of `rate_counters` (a keyed counter per window), so
// they survive a restart and are shared by every invocation of the Worker. `host_reads_per_minute` (and `host_reads_per_minute.HOST`) is the size
// of a minute's bucket.
//
// Not covered, on purpose: the `verify` job. It talks to the same host (three to six requests), but `verify_per_poll` bounds how many a read may
// queue, and a verification is the answer to a poll that already took its token; counting it too would make a first listing of 50 versions take
// minutes of bucket on a host whose limit is 30 a minute.
import type { Settings } from '../settings';

export const HOST_BUCKET_WINDOW_S = 60;
const KEY_MAX = 256;

/** The host name of a read URL, lowercased, or null when the URL cannot be parsed (it was checked at listing; this never throws). */
export function hostOf(readUrl: string): string | null {
  try {
    const h = new URL(readUrl).hostname.toLowerCase();
    return h === '' ? null : h;
  } catch {
    return null;
  }
}

/** A counter key for a host; a very long name (a host may be 253 characters, a key at most 256) is cut and given a short digest so keys stay distinct. */
export function hostKey(prefix: string, host: string): string {
  const key = `${prefix}:${host}`;
  if (key.length <= KEY_MAX) return key;
  let h = 0x811c9dc5;
  for (let i = 0; i < host.length; i++) h = Math.imul(h ^ host.charCodeAt(i), 0x01000193) >>> 0;
  return `${key.slice(0, KEY_MAX - 9)}#${h.toString(16).padStart(8, '0')}`;
}

/**
 * Takes one token for each request, in one batch (one D1 query). A token is granted while the host's counter for the current minute is below
 * its limit: one atomic upsert per request, `RETURNING` tells whether it counted. Returns, for each request in order, whether it got one.
 */
export async function takeHostTokens(db: D1Database, now: number, hosts: readonly string[], settings: Settings): Promise<boolean[]> {
  if (hosts.length === 0) return [];
  const window = now - (now % HOST_BUCKET_WINDOW_S);
  const statements = hosts.map((host) =>
    db
      .prepare(
        `INSERT INTO rate_counters (key, window_start, count) VALUES (?1, ?2, 1)
         ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1 WHERE count < ?3
         RETURNING count`,
      )
      .bind(hostKey('host_read', host), window, settings.hostReadsPerMinute(host)),
  );
  const results = await db.batch(statements);
  return results.map((r) => r.results.length > 0);
}

/** Puts a token back: a poll that was refused after its token was taken (a lost lease) must not cost the host's bucket. */
export function returnHostToken(db: D1Database, now: number, host: string): D1PreparedStatement {
  const window = now - (now % HOST_BUCKET_WINDOW_S);
  return db.prepare('UPDATE rate_counters SET count = MAX(0, count - 1) WHERE key = ? AND window_start = ?').bind(hostKey('host_read', host), window);
}

/** The time until which a host has asked us to wait (a `429`, a `Retry-After`), for each of these hosts that is still waiting. */
export async function hostBackoffs(db: D1Database, now: number, hosts: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const unique = [...new Set(hosts)];
  if (unique.length === 0) return out;
  const byKey = new Map(unique.map((h) => [hostKey('host_wait', h), h]));
  const rows = await db
    .prepare('SELECT key, MAX(window_start) AS until FROM rate_counters WHERE window_start > ? AND key IN (SELECT value FROM json_each(?)) GROUP BY key')
    .bind(now, JSON.stringify([...byKey.keys()]))
    .all<{ key: string; until: number }>();
  for (const r of rows.results) {
    const host = byKey.get(r.key);
    if (host !== undefined) out.set(host, r.until);
  }
  return out;
}

/** Every seed of the host waits until `until`: a row whose `window_start` is the end of the wait (the housekeeping deletes it when it is old). */
export function backoffStatement(db: D1Database, host: string, until: number): D1PreparedStatement {
  return db.prepare('INSERT INTO rate_counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT (key, window_start) DO NOTHING').bind(hostKey('host_wait', host), until);
}
