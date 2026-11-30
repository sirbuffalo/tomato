// Exact counters in D1 (architecture 11.4, `rate_counters`): fixed windows, one row per (key, window). An IP is NEVER in a key in clear: the key
// carries `ipHmac()` (a keyed hash that rotates every `ip_hmac_rotate_days`, section 16). Cloudflare's own edge rules in front handle bursts.
// A limit of 0 means "refuse always" (a setting can switch a route off). Stage 7 builds on this file for the rest of the table of 11.4.
import { hex, utf8 } from '../crypto/bytes';
import { hkdf, hmacSha256, secretBytes } from '../crypto/hash';
import { ApiError } from '../errors';
import type { Settings } from '../settings';

export interface RateResult {
  ok: boolean;
  /** Seconds until the window ends (for `Retry-After`). */
  retryAfter: number;
  count: number;
}

/** Counts one hit on `key` in the current window of `windowS` seconds; `ok` is false past `limit`. */
export async function hit(db: D1Database, key: string, windowS: number, limit: number, now: number): Promise<RateResult> {
  const start = now - (now % windowS);
  const retryAfter = Math.max(1, start + windowS - now);
  if (limit <= 0) return { ok: false, retryAfter, count: 0 };
  const row = await db
    .prepare('INSERT INTO rate_counters (key, window_start, count) VALUES (?, ?, 1) ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1 RETURNING count')
    .bind(key, start)
    .first<{ count: number }>();
  const count = row?.count ?? 1;
  return { ok: count <= limit, retryAfter, count };
}

/** Counts a hit and throws the API's 429 `rate_limited` (with `Retry-After`) when the limit is passed. */
export async function limitOrThrow(db: D1Database, key: string, windowS: number, limit: number, now: number): Promise<void> {
  const r = await hit(db, key, windowS, limit, now);
  if (!r.ok) throw new ApiError(429, 'rate_limited', 'Too many requests. Try again later.', { retry_after: r.retryAfter }, { 'retry-after': String(r.retryAfter) });
}

/** A keyed hash of a client address for rate keys and `ip_hmac` columns: hex, 64 characters, different in each rotation period. Null without IP_HMAC_KEY. */
export async function ipHmac(ipHmacKey: string | undefined, ip: string, now: number, settings: Pick<Settings, 'get'>): Promise<string | null> {
  const secret = secretBytes(ipHmacKey);
  if (secret === null) return null;
  const period = Math.floor(now / (settings.get('ip_hmac_rotate_days') * 86_400));
  const key = await hkdf(secret, 'tomato-seeds-ip-v1', `period:${period}`);
  return hex(await hmacSha256(key, utf8(ip)));
}

/**
 * The client address of a request: Cloudflare's header; `unknown` when a request has none (local tests). It is only ever hashed. An IPv6 address is
 * reduced to its /64 (the network a customer holds), because one person has billions of addresses inside it and a per-address limit would not bind.
 */
export function clientIp(request: Request): string {
  const v = request.headers.get('cf-connecting-ip');
  if (v === null || v.length > 64) return 'unknown';
  return ipBucket(v.trim());
}

export function ipBucket(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const front = head === '' ? [] : head.split(':');
  const back = tail === undefined || tail === '' ? [] : tail.split(':');
  const groups = tail === undefined ? front : [...front, ...Array<string>(Math.max(0, 8 - front.length - back.length)).fill('0'), ...back];
  return `v6:${groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':')}`;
}
