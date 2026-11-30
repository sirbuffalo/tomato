// Sessions and the CSRF value (architecture 10, 25.1, 25.2 rules 7 and 8).
//
//  - The `__Host-session` cookie holds a random 256-bit id; D1 holds only its SHA-256 (`sessions.id_hash`). 30 days, sliding (`session_ttl_days`,
//    written at most every `session_touch_s`). At most `sessions_per_account`: the oldest is removed first.
//  - The CSRF value is ANOTHER random 256-bit value in the `__Host-csrf` cookie; the session row holds only its SHA-256. A state-changing request
//    carries it back (form field `csrf` or header `X-CSRF-Token`) and it must equal the cookie AND hash to the session's `csrf_hash`.
//    A visitor with no session gets the same cookie as a double-submit token for the sign-up and sign-in forms; it is replaced at sign-in.
//  - A request that names an `Origin` other than the site's own is refused whatever else it carries.
import { constantTimeEqual } from '../crypto/hash';
import { randomCredential, credentialHash } from './credentials';
import type { Svc } from './svc';
import { COOKIE, clearCookie, readCookie, setCookie } from '../web/cookies';

export interface SessionInfo {
  sessionId: number;
  accountId: number;
  username: string;
  createdAt: number;
  csrfHash: string;
  /** True when this request slid the session forward (the response then renews the cookies, so the browser's copy lives as long as the server's). */
  slid: boolean;
  /** True when the sign-in is recent enough (`signin.stepup_s`) to link or unlink a method or delete the account. */
  fresh: boolean;
}

const RAW_RE = /^[A-Za-z0-9_-]{43}$/;

/** The statements that make a session (and drop the oldest past the limit). The caller puts them in its own batch. Returns the raw values to set as cookies. */
export async function sessionStatements(svc: Svc, accountId: number | { username: string }): Promise<{ statements: D1PreparedStatement[]; cookies: string[]; csrf: string }> {
  const raw = randomCredential(svc.deps.random);
  const csrf = randomCredential(svc.deps.random);
  const [idHash, csrfHash] = [await credentialHash(raw), await credentialHash(csrf)];
  const now = svc.now();
  const ttl = svc.settings.get('session_ttl_days') * 86_400;
  const keep = Math.max(0, svc.settings.get('sessions_per_account') - 1);
  const prune = (id: number | string): D1PreparedStatement =>
    typeof id === 'number'
      ? svc.db
          .prepare('DELETE FROM sessions WHERE account_id = ? AND id NOT IN (SELECT id FROM sessions WHERE account_id = ? ORDER BY last_seen_at DESC, id DESC LIMIT ?)')
          .bind(id, id, keep)
      : svc.db
          .prepare('DELETE FROM sessions WHERE account_id = (SELECT id FROM accounts WHERE username = ?) AND id NOT IN (SELECT id FROM sessions WHERE account_id = (SELECT id FROM accounts WHERE username = ?) ORDER BY last_seen_at DESC, id DESC LIMIT ?)')
          .bind(id, id, keep);
  const insert =
    typeof accountId === 'number'
      ? svc.db.prepare('INSERT INTO sessions (id_hash, account_id, csrf_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').bind(idHash, accountId, csrfHash, now, now, now + ttl)
      : svc.db
          .prepare('INSERT INTO sessions (id_hash, account_id, csrf_hash, created_at, last_seen_at, expires_at) SELECT ?, id, ?, ?, ?, ? FROM accounts WHERE username = ?')
          .bind(idHash, csrfHash, now, now, now + ttl, accountId.username);
  const statements = [prune(typeof accountId === 'number' ? accountId : accountId.username), insert];
  return {
    statements,
    csrf,
    cookies: [setCookie(COOKIE.session, raw, { maxAgeS: ttl }), setCookie(COOKIE.csrf, csrf, { maxAgeS: ttl })],
  };
}

/** Makes a session for an existing account in its own batch. */
export async function createSession(svc: Svc, accountId: number): Promise<{ cookies: string[]; csrf: string }> {
  const s = await sessionStatements(svc, accountId);
  await svc.db.batch(s.statements);
  return { cookies: s.cookies, csrf: s.csrf };
}

/** The session of a request, or null (no cookie, unknown, expired, or the account is not active). Slides the expiry. */
export async function readSession(svc: Svc, request: Request): Promise<SessionInfo | null> {
  const raw = readCookie(request, COOKIE.session);
  if (raw === null || !RAW_RE.test(raw)) return null;
  const hash = await credentialHash(raw);
  const row = await svc.db
    .prepare(
      `SELECT s.id AS sid, s.account_id AS account_id, s.csrf_hash AS csrf_hash, s.created_at AS created_at, s.last_seen_at AS last_seen_at, s.expires_at AS expires_at, a.username AS username, a.status AS status
         FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id_hash = ?`,
    )
    .bind(hash)
    .first<{ sid: number; account_id: number; csrf_hash: string; created_at: number; last_seen_at: number; expires_at: number; username: string; status: string }>();
  if (row === null) return null;
  const now = svc.now();
  if (row.expires_at <= now) {
    await svc.db.prepare('DELETE FROM sessions WHERE id = ? AND id_hash = ?').bind(row.sid, hash).run();
    return null;
  }
  if (row.status !== 'active') return null;
  const slid = now - row.last_seen_at >= svc.settings.get('session_touch_s');
  if (slid) {
    await svc.db
      .prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND id_hash = ?')
      .bind(now, now + svc.settings.get('session_ttl_days') * 86_400, row.sid, hash)
      .run();
  }
  return {
    sessionId: row.sid,
    accountId: row.account_id,
    username: row.username,
    createdAt: row.created_at,
    csrfHash: row.csrf_hash,
    slid,
    fresh: now - row.created_at <= svc.settings.get('signin.stepup_s'),
  };
}

export async function revokeSession(svc: Svc, sessionId: number): Promise<void> {
  await svc.db.prepare('DELETE FROM sessions WHERE id = ?').bind(sessionId).run();
}

/** Signs an account out everywhere (optionally keeping one session). */
export async function revokeAllSessions(svc: Svc, accountId: number, exceptSessionId?: number): Promise<void> {
  await svc.db.prepare('DELETE FROM sessions WHERE account_id = ? AND id IS NOT ?').bind(accountId, exceptSessionId ?? -1).run();
}

export function signOutCookies(): string[] {
  return [clearCookie(COOKIE.session), clearCookie(COOKIE.csrf)];
}

// ---- CSRF ------------------------------------------------------------------------------------------------------------------------------

/** The CSRF value to put in a form: the cookie's, or a new one (and the Set-Cookie that stores it) for a visitor who has none. */
export function csrfForPage(svc: Svc, request: Request): { value: string; setCookie: string | null } {
  const existing = readCookie(request, COOKIE.csrf);
  if (existing !== null && RAW_RE.test(existing)) return { value: existing, setCookie: null };
  const value = randomCredential(svc.deps.random);
  return { value, setCookie: setCookie(COOKIE.csrf, value, { maxAgeS: svc.settings.get('csrf_anon_ttl_s') }) };
}

export type CsrfVerdict = 'ok' | 'missing' | 'mismatch' | 'origin';

/**
 * Checks the CSRF value of a state-changing request. With a session the value must hash to the session's `csrf_hash`; without one it must
 * equal the double-submit cookie. `submitted` is the form field or header the caller found.
 */
export async function checkCsrf(request: Request, submitted: string | null, session: Pick<SessionInfo, 'csrfHash'> | null): Promise<CsrfVerdict> {
  // A page served with `Referrer-Policy: no-referrer` (every page here) makes the browser send `Origin: null` on its own same-origin form
  // POSTs (Fetch standard), as do privacy-hardened clients; so `null` counts as "no origin given" and the CSRF value below decides. That value is
  // the real protection: a forged request cannot know it. A real foreign origin is still refused outright.
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== 'null' && origin !== new URL(request.url).origin) return 'origin';
  const cookie = readCookie(request, COOKIE.csrf);
  if (cookie === null || submitted === null || !RAW_RE.test(cookie) || !RAW_RE.test(submitted)) return 'missing';
  if (!constantTimeEqual(submitted, cookie)) return 'mismatch';
  if (session !== null && !constantTimeEqual(await credentialHash(submitted), session.csrfHash)) return 'mismatch';
  return 'ok';
}

/** The cookies that renew a session the request slid forward: the same raw values, a new `Max-Age`. */
export function renewedCookies(svc: Svc, request: Request): string[] {
  const raw = readCookie(request, COOKIE.session);
  const csrf = readCookie(request, COOKIE.csrf);
  const ttl = svc.settings.get('session_ttl_days') * 86_400;
  const out: string[] = [];
  if (raw !== null && RAW_RE.test(raw)) out.push(setCookie(COOKIE.session, raw, { maxAgeS: ttl }));
  if (csrf !== null && RAW_RE.test(csrf)) out.push(setCookie(COOKIE.csrf, csrf, { maxAgeS: ttl }));
  return out;
}
