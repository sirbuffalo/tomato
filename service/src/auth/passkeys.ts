// Passkeys (architecture 10, 25.1; WebAuthn Level 2): discoverable credentials with user verification, ES256 or EdDSA, no attestation. The registry keeps a
// passkey's PUBLIC key, credential id, counter and transports and nothing else about the authenticator (S3). The verifier is src/webauthn/verify.ts; this
// file is the ceremonies around it: the challenges, which account a response may speak for, and what is written.
//
//  - A challenge is 32 random bytes, stored as its SHA-256 for `passkey.challenge_ttl_s`, and DELETED by the first response that names it, whatever the
//    verdict: so it works once. A registration challenge is bound to the account AND the session that asked.
//  - Sign-in names no account (`allowCredentials` is empty, 14.6.2: nothing to enumerate). The response must carry the user handle, and it must be the
//    handle of the account that owns the credential (7.2 step 6).
//  - Every refusal of a sign-in is ONE answer to the person; the reason is in the log only.
//  - What is written is conditional on what allowed it still being there when the batch runs (a recovery may revoke a session or a passkey meanwhile).
import { base64url, utf8 } from '../crypto/bytes';
import { constantTimeEqual, sha256Hex } from '../crypto/hash';
import { auditStatement } from '../db/audit';
import { guardFailure, passkeyUnchanged, sessionStillThere } from '../db/guard';
import { apiError, limitCodeFromError } from '../error-codes';
import { ApiError } from '../errors';
import { noticeStatements } from '../notices/notify';
import { clientDataChallenge, parseAssertionJson, parseRegistrationJson, verifyAssertion, verifyRegistration, OFFERED_ALGS, type Refusal, type Where } from '../webauthn/verify';
import { methodState } from './accounts';
import { credentialHash, randomCredential } from './credentials';
import { isoDate } from './dates';
import { mayRemove } from './methods';
import { sessionStatements, type SessionInfo } from './session';
import type { Svc } from './svc';

export const RP_NAME = 'Tomato seeds';
const DEFAULT_LABEL = 'Passkey';

/** The origin a response must come from and the RP ID it must be scoped to: the site's origin, and the setting `passkey.rp_id` or else the origin's host. */
export function webauthnWhere(svc: Svc): Where {
  const site = new URL(svc.settings.get('site_origin'));
  const rpId = svc.settings.get('passkey.rp_id');
  return { origin: site.origin, rpId: rpId === '' ? site.hostname : rpId };
}

// ---- challenges -------------------------------------------------------------------------------------------------------------------------------

type Purpose = 'register' | 'signin';

async function issueChallenge(svc: Svc, purpose: Purpose, bound: { accountId: number; sessionId: number } | null): Promise<string> {
  const challenge = randomCredential(svc.deps.random);
  const now = svc.now();
  await svc.db
    .prepare('INSERT INTO webauthn_challenges (challenge_hash, purpose, account_id, session_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(await credentialHash(challenge), purpose, bound?.accountId ?? null, bound?.sessionId ?? null, now, now + svc.settings.get('passkey.challenge_ttl_s'))
    .run();
  return challenge;
}

/** Uses a challenge up (one DELETE: two responses cannot both have it). Null when it was never issued, was used, or has expired. */
async function takeChallenge(svc: Svc, purpose: Purpose, challenge: string): Promise<{ accountId: number | null; sessionId: number | null } | null> {
  const row = await svc.db
    .prepare('DELETE FROM webauthn_challenges WHERE challenge_hash = ? AND purpose = ? RETURNING account_id, session_id, expires_at')
    .bind(await credentialHash(challenge), purpose)
    .first<{ account_id: number | null; session_id: number | null; expires_at: number }>();
  if (row === null || row.expires_at <= svc.now()) return null;
  return { accountId: row.account_id, sessionId: row.session_id };
}

// ---- what an account has ----------------------------------------------------------------------------------------------------------------------

/** The id a passkey has outside the database: the start of the SHA-256 of its credential id (never a row number). */
export async function passkeyPublicId(credentialId: string): Promise<string> {
  return (await sha256Hex(utf8(credentialId))).slice(0, 16);
}

export interface PasskeyInfo {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

interface PasskeyRow {
  id: number;
  credential_id: string;
  label: string | null;
  transports: string | null;
  created_at: number;
  last_used_at: number | null;
}

async function passkeyRows(svc: Svc, accountId: number): Promise<PasskeyRow[]> {
  // bounded by the trigger `passkeys_per_account`
  return (await svc.db.prepare('SELECT id, credential_id, label, transports, created_at, last_used_at FROM passkeys WHERE account_id = ? ORDER BY id LIMIT ?').bind(accountId, svc.settings.get('page_size_max')).all<PasskeyRow>()).results;
}

export async function listPasskeys(svc: Svc, accountId: number): Promise<PasskeyInfo[]> {
  const rows = await passkeyRows(svc, accountId);
  return Promise.all(rows.map(async (r) => ({ id: await passkeyPublicId(r.credential_id), label: r.label ?? DEFAULT_LABEL, createdAt: r.created_at, lastUsedAt: r.last_used_at })));
}

const transportsOf = (text: string | null): string[] => (text === null || text === '' ? [] : text.split(','));

// ---- registration (7.1) -----------------------------------------------------------------------------------------------------------------------

/** The user handle of an account: 64 random bytes, made once. */
async function userHandle(svc: Svc, accountId: number): Promise<string> {
  await svc.db.prepare('UPDATE accounts SET webauthn_handle = ? WHERE id = ? AND webauthn_handle IS NULL').bind(base64url(svc.deps.random.bytes(64)), accountId).run();
  const row = await svc.db.prepare('SELECT webauthn_handle FROM accounts WHERE id = ?').bind(accountId).first<{ webauthn_handle: string | null }>();
  if (row === null || row.webauthn_handle === null) throw new ApiError(404, 'not_found', 'No such account.');
  return row.webauthn_handle;
}

/** The options of `navigator.credentials.create()` in JSON form (binary values as base64url), with a fresh challenge bound to this session. */
export async function beginRegistration(svc: Svc, session: SessionInfo): Promise<Record<string, unknown>> {
  const rows = await passkeyRows(svc, session.accountId);
  if (rows.length >= svc.settings.get('passkeys_per_account')) throw apiError('passkey_limit_reached', 'Your account has as many passkeys as it may. Remove one first.');
  const handle = await userHandle(svc, session.accountId);
  const challenge = await issueChallenge(svc, 'register', { accountId: session.accountId, sessionId: session.sessionId });
  return {
    rp: { id: webauthnWhere(svc).rpId, name: RP_NAME },
    // the username is public and is the account's name: no address and no real name ever reaches an authenticator
    user: { id: handle, name: session.username, displayName: session.username },
    challenge,
    pubKeyCredParams: OFFERED_ALGS.map((alg) => ({ type: 'public-key', alg })),
    timeout: svc.settings.get('passkey.challenge_ttl_s') * 1000,
    excludeCredentials: rows.map((r) => ({ type: 'public-key', id: r.credential_id, transports: transportsOf(r.transports) })),
    authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
    attestation: 'none',
  };
}

/** A label a person typed, or the default; null when it has a control character or is too long. */
export function cleanLabel(svc: Svc, raw: unknown): string | null {
  const label = typeof raw === 'string' ? raw.trim() : '';
  if (label === '') return DEFAULT_LABEL;
  // eslint-disable-next-line no-control-regex
  if (label.length > svc.settings.get('passkey_label_max_chars') || /[\u0000-\u001f\u007f-\u009f]/.test(label)) return null;
  return label;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export type RegisterResult = { ok: true; id: string } | { ok: false; reason: Refusal | 'session' | 'duplicate' };

/** Verifies the answer to a registration challenge and stores the passkey, with its audit row and the safety notice `passkey_added`, in one batch. */
export async function finishRegistration(svc: Svc, session: SessionInfo, responseText: string, label: string): Promise<RegisterResult> {
  const response = parseRegistrationJson(parseJson(responseText));
  const challenge = response === null ? null : clientDataChallenge(response.response.clientDataJSON);
  if (response === null || challenge === null) return { ok: false, reason: 'malformed' };
  const bound = await takeChallenge(svc, 'register', challenge);
  if (bound === null || bound.accountId !== session.accountId || bound.sessionId !== session.sessionId) return { ok: false, reason: 'challenge' };
  const verdict = await verifyRegistration(response, challenge, webauthnWhere(svc));
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  if (verdict.credentialId !== response.id) return { ok: false, reason: 'refused' };
  // 7.1 step 22: a credential id that is registered already (to this account or another) is refused
  if ((await svc.db.prepare('SELECT 1 AS x FROM passkeys WHERE credential_id = ?').bind(verdict.credentialId).first()) !== null) return { ok: false, reason: 'duplicate' };
  const now = svc.now();
  const id = await passkeyPublicId(verdict.credentialId);
  const notice = await noticeStatements(svc, {
    accountId: session.accountId,
    kind: 'passkey_added',
    subjectKey: id,
    stateKey: String(now),
    fields: { label, date: isoDate(now), signin_url: `${svc.settings.get('site_origin')}/signin` },
  });
  try {
    await svc.db.batch([
      // the batch writes nothing if the session that asked is gone (a recovery revoked it at this moment)
      sessionStillThere(svc.db, session),
      svc.db
        .prepare('INSERT INTO passkeys (account_id, credential_id, public_key, sign_count, transports, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(session.accountId, verdict.credentialId, verdict.publicKey, verdict.signCount, verdict.transports.join(','), label, now),
      auditStatement(svc.db, { at: now, actorKind: 'account', actorId: session.accountId, action: 'passkey.added', target: `account:${session.accountId}`, detail: { passkey: id } }),
      ...notice.statements,
    ]);
  } catch (e) {
    if (limitCodeFromError(e) !== null) throw e;
    if (guardFailure(e) === 'session') return { ok: false, reason: 'session' };
    return { ok: false, reason: 'duplicate' };
  }
  return { ok: true, id };
}

// ---- sign-in (7.2) ----------------------------------------------------------------------------------------------------------------------------

/** The options of `navigator.credentials.get()` in JSON form. No account is named. */
export async function beginSignIn(svc: Svc): Promise<Record<string, unknown>> {
  const challenge = await issueChallenge(svc, 'signin', null);
  return { challenge, rpId: webauthnWhere(svc).rpId, timeout: svc.settings.get('passkey.challenge_ttl_s') * 1000, userVerification: 'required', allowCredentials: [] };
}

export type SignInResult =
  | { ok: true; accountId: number; cookies: string[] }
  | { ok: false; reason: Refusal | 'unknown_credential' | 'user_handle' | 'account_unavailable' | 'revoked' };

export async function finishSignIn(svc: Svc, responseText: string): Promise<SignInResult> {
  const response = parseAssertionJson(parseJson(responseText));
  const challenge = response === null ? null : clientDataChallenge(response.response.clientDataJSON);
  if (response === null || challenge === null) return { ok: false, reason: 'malformed' };
  if ((await takeChallenge(svc, 'signin', challenge)) === null) return { ok: false, reason: 'challenge' };
  const row = await svc.db
    .prepare('SELECT p.id AS id, p.account_id AS account_id, p.public_key AS public_key, p.sign_count AS sign_count, a.status AS status, a.webauthn_handle AS handle FROM passkeys p JOIN accounts a ON a.id = p.account_id WHERE p.credential_id = ?')
    .bind(response.id)
    .first<{ id: number; account_id: number; public_key: string; sign_count: number; status: string; handle: string | null }>();
  if (row === null) return { ok: false, reason: 'unknown_credential' };
  const handle = response.response.userHandle;
  if (handle === undefined || row.handle === null || !constantTimeEqual(handle, row.handle)) return { ok: false, reason: 'user_handle' };
  const verdict = await verifyAssertion(response, challenge, webauthnWhere(svc), { credentialId: response.id, publicKey: row.public_key, signCount: row.sign_count });
  if (!verdict.ok) return { ok: false, reason: verdict.reason };
  // after the signature: only the holder of the key can learn (in the log) that an account cannot be used
  if (row.status !== 'active') return { ok: false, reason: 'account_unavailable' };
  const now = svc.now();
  const session = await sessionStatements(svc, row.account_id);
  try {
    await svc.db.batch([
      // the passkey is still there with the counter this verdict was made against: of two uses at one moment one is refused, and a passkey revoked
      // meanwhile signs nobody in
      passkeyUnchanged(svc.db, row.id, response.id, row.public_key, handle, row.sign_count),
      svc.db.prepare('UPDATE passkeys SET sign_count = ?, last_used_at = ? WHERE id = ?').bind(verdict.newSignCount, now, row.id),
      ...session.statements,
      auditStatement(svc.db, { at: now, actorKind: 'account', actorId: row.account_id, action: 'signin.passkey', target: `account:${row.account_id}`, detail: { passkey: await passkeyPublicId(response.id) } }),
    ]);
  } catch (e) {
    if (guardFailure(e) === 'passkey') return { ok: false, reason: 'revoked' };
    throw e;
  }
  return { ok: true, accountId: row.account_id, cookies: session.cookies };
}

// ---- removal ----------------------------------------------------------------------------------------------------------------------------------

/** Removes one passkey, unless it is the last way to sign in (10.4 rule 5). Audit row and safety notice `passkey_removed` in the same batch. */
export async function removePasskey(svc: Svc, session: SessionInfo, publicId: string): Promise<void> {
  let found: PasskeyRow | null = null;
  for (const r of await passkeyRows(svc, session.accountId)) if ((await passkeyPublicId(r.credential_id)) === publicId) found = r;
  if (found === null) throw new ApiError(404, 'not_found', 'No such passkey.');
  const state = await methodState(svc, session.accountId);
  if (!mayRemove(state, { kind: 'passkey', id: found.id })) throw apiError('last_method', 'This is the last way to sign in to your account, so it cannot be removed. Add another first.');
  const now = svc.now();
  const notice = await noticeStatements(svc, {
    accountId: session.accountId,
    kind: 'passkey_removed',
    subjectKey: publicId,
    stateKey: String(now),
    fields: { label: found.label ?? DEFAULT_LABEL, date: isoDate(now), signin_url: `${svc.settings.get('site_origin')}/signin` },
  });
  try {
    await svc.db.batch([
      sessionStillThere(svc.db, session),
      svc.db.prepare('DELETE FROM passkeys WHERE id = ? AND account_id = ?').bind(found.id, session.accountId),
      auditStatement(svc.db, { at: now, actorKind: 'account', actorId: session.accountId, action: 'passkey.removed', target: `account:${session.accountId}`, detail: { passkey: publicId } }),
      ...notice.statements,
    ]);
  } catch (e) {
    if (guardFailure(e) === 'session') throw new ApiError(401, 'unauthorized', 'Sign in again.');
    throw e;
  }
}
