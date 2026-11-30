// Device login (architecture 10, design 1.3; the shape of RFC 8628): `tomato seed login` asks for a code, prints the page and the short user
// code, and polls while a person approves the named scopes in a signed-in browser. The token is made at the poll that finds the approval and is
// shown ONCE. The device code is 256 random bits, stored only as a hash; the 8-character user code is stored only as a hash too (25.1's one
// named exception to 256 bits: its life, the tries per account and the fact that it grants nothing without a signed-in approval defend it).
import { deviceCodeClaimed, guardFailure } from '../db/guard';
import { ApiError } from '../errors';
import { credentialHash, canonicalUserCode, displayUserCode, newUserCode, randomCredential } from './credentials';
import { newTokenStatements, isScope, type Scope } from './tokens';
import type { Svc } from './svc';
import type { SessionInfo } from './session';

export interface DeviceStart {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

export async function startDevice(svc: Svc, body: Record<string, unknown>, ipKey: string | null): Promise<DeviceStart> {
  const s = svc.settings;
  const scopes = body.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0 || !scopes.every(isScope)) throw new ApiError(400, 'bad_request', 'Name at least one scope: publish, yank, names or read-account.', { fields: ['scopes'] });
  const label = body.label === undefined ? '' : body.label;
  // eslint-disable-next-line no-control-regex
  if (typeof label !== 'string' || label.length > s.get('token_label_max_chars') || /[\u0000-\u001f\u007f]/.test(label)) throw new ApiError(400, 'bad_request', 'The label is too long.', { fields: ['label'] });
  const now = svc.now();
  const deviceCode = randomCredential(svc.deps.random);
  for (let attempt = 0; attempt < 5; attempt++) {
    const userCode = newUserCode(svc.deps.random);
    try {
      await svc.db
        .prepare('INSERT INTO device_codes (device_hash, user_code_hash, scopes, status, expires_at, interval_s, ip_hmac, created_at, label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(await credentialHash(deviceCode), await credentialHash(userCode), JSON.stringify([...new Set(scopes as Scope[])]), 'pending', now + s.get('device_code_ttl_s'), s.get('device_interval_s'), ipKey, now, label.trim() === '' ? null : label.trim())
        .run();
      return {
        device_code: deviceCode,
        user_code: displayUserCode(userCode),
        verification_uri: `${s.get('site_origin')}/device`,
        expires_in: s.get('device_code_ttl_s'),
        interval: s.get('device_interval_s'),
      };
    } catch (e) {
      if (!/UNIQUE/i.test(String(e instanceof Error ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ''}` : e))) throw e;
      // a user-code collision (20^8 of them): draw another
    }
  }
  throw new ApiError(503, 'service_unavailable', 'Try again.', {}, { 'retry-after': '5' });
}

export interface DevicePreview {
  scopes: Scope[];
  label: string;
  /** The canonical user code (for the form's hidden field). */
  code: string;
}

/** What the approval page shows for a typed user code: the scopes asked for and the machine's label. Null when there is no such open code. A READ: nothing changes. */
export async function previewDevice(svc: Svc, typed: string): Promise<DevicePreview | null> {
  const code = canonicalUserCode(typed);
  if (code === null) return null;
  const row = await svc.db
    .prepare("SELECT scopes, label FROM device_codes WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ?")
    .bind(await credentialHash(code), svc.now())
    .first<{ scopes: string; label: string | null }>();
  if (row === null) return null;
  let scopes: Scope[] = [];
  try {
    const v: unknown = JSON.parse(row.scopes);
    scopes = Array.isArray(v) ? v.filter(isScope) : [];
  } catch {
    scopes = [];
  }
  return { scopes, label: row.label ?? '', code };
}

/** A signed-in person approves or denies a pending code. False when no open code matches (wrong, used or expired). */
export async function decideDevice(svc: Svc, session: SessionInfo, typed: string, approve: boolean): Promise<boolean> {
  const code = canonicalUserCode(typed);
  if (code === null) return false;
  const res = await svc.db
    .prepare("UPDATE device_codes SET account_id = ?, status = ? WHERE user_code_hash = ? AND status = 'pending' AND expires_at > ? AND EXISTS (SELECT 1 FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id = ? AND s.account_id = ? AND s.csrf_hash = ? AND a.status = 'active')")
    .bind(session.accountId, approve ? 'approved' : 'denied', await credentialHash(code), svc.now(), session.sessionId, session.accountId, session.csrfHash)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export type DevicePoll =
  | { ok: true; token: string; prefix: string; scopes: Scope[]; expires_at: number | null }
  | { ok: false; error: 'authorization_pending' | 'slow_down' | 'expired_token' | 'access_denied'; interval?: number };

/** The poll of the command: `authorization_pending`, `slow_down` (the interval grows), `expired_token`, `access_denied`, or the token, once. */
export async function pollDevice(svc: Svc, deviceCode: string): Promise<DevicePoll> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(deviceCode)) return { ok: false, error: 'expired_token' };
  const now = svc.now();
  const hash = await credentialHash(deviceCode);
  const s = svc.settings;
  const row = await svc.db
    .prepare('SELECT status, account_id, scopes, label, expires_at, interval_s, last_poll_at, polls FROM device_codes WHERE device_hash = ?')
    .bind(hash)
    .first<{ status: string; account_id: number | null; scopes: string; label: string | null; expires_at: number; interval_s: number; last_poll_at: number | null; polls: number }>();
  if (row === null || row.status === 'used' || row.expires_at <= now || row.polls >= s.get('device_poll_max_per_code')) {
    if (row !== null && (row.status === 'used' || row.expires_at <= now)) await svc.db.prepare('DELETE FROM device_codes WHERE device_hash = ?').bind(hash).run();
    return { ok: false, error: 'expired_token' };
  }
  // the pace (RFC 8628 section 3.5): a poll sooner than the interval is `slow_down`, and the interval grows
  if (row.last_poll_at !== null && now - row.last_poll_at < row.interval_s) {
    const interval = row.interval_s + s.get('device_slow_down_s');
    await svc.db.prepare('UPDATE device_codes SET interval_s = ?, last_poll_at = ?, polls = polls + 1 WHERE device_hash = ?').bind(interval, now, hash).run();
    return { ok: false, error: 'slow_down', interval };
  }
  await svc.db.prepare('UPDATE device_codes SET last_poll_at = ?, polls = polls + 1 WHERE device_hash = ?').bind(now, hash).run();
  if (row.status === 'denied') {
    await svc.db.prepare('DELETE FROM device_codes WHERE device_hash = ?').bind(hash).run();
    return { ok: false, error: 'access_denied' };
  }
  if (row.status !== 'approved' || row.account_id === null) return { ok: false, error: 'authorization_pending' };

  // approved: claim the code with one conditional UPDATE (a second poll finds it used), then make the token
  const claimed = await svc.db
    .prepare("UPDATE device_codes SET status = 'used' WHERE device_hash = ? AND status = 'approved' RETURNING account_id")
    .bind(hash)
    .first<{ account_id: number }>();
  if (claimed === null) return { ok: false, error: 'expired_token' };
  const acct = await svc.db.prepare("SELECT username FROM accounts WHERE id = ? AND status = 'active'").bind(claimed.account_id).first<{ username: string }>();
  if (acct === null) return { ok: false, error: 'access_denied' };
  let scopes: Scope[] = [];
  try {
    const v: unknown = JSON.parse(row.scopes);
    scopes = Array.isArray(v) ? v.filter(isScope) : [];
  } catch {
    scopes = [];
  }
  const label = (row.label ?? '') === '' ? 'device login' : (row.label as string);
  const created = await newTokenStatements(svc, claimed.account_id, { label, scopes, seeds: null, ttlDays: s.get('token_default_ttl_days') }, 'device');
  try {
    await svc.db.batch([deviceCodeClaimed(svc.db, hash), ...created.statements]);
  } catch (e) {
    // the code was deleted between the claim and now (a recovery of the account): no token
    if (guardFailure(e) === 'credential') return { ok: false, error: 'access_denied' };
    throw e;
  }
  return { ok: true, token: created.raw, prefix: created.info.prefix, scopes, expires_at: created.info.expires_at };
}
