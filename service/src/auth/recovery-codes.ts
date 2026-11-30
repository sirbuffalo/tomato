// Recovery codes (architecture 10, 25.1; design 1.3 and 1.6): ten one-use codes, shown ONCE (when the account is made, and when a new set is asked for),
// that sign in when both the passkey and the mailbox are gone. Each is `recovery_code_chars` base32 characters, five random bits each (never fewer than
// 20: 100 bits, S2), written in groups of five for a person to type. D1 holds only the SHA-256 of the canonical code. A new set replaces the old one
// entirely. A recovery code is not a "sign-in method" of the last-method rule (10.4 rule 5): it is the way back when the methods are gone.
import { base32 } from '../crypto/bytes';
import { auditStatement, auditStatementForUsername } from '../db/audit';
import { guardFailure, recoveryCodeCountUnchanged, recoveryCodeUnused, sessionStillThere } from '../db/guard';
import { ApiError } from '../errors';
import { noticeStatements } from '../notices/notify';
import type { Random } from '../seams/random';
import { credentialHash } from './credentials';
import { isoDate } from './dates';
import { sessionStatements, type SessionInfo } from './session';
import type { Svc } from './svc';

const GROUP = 5;

/** One new code in canonical form (`chars` characters of the base32 alphabet A-Z and 2-7). */
export function newRecoveryCode(random: Random, chars: number): string {
  return base32(random.bytes(Math.ceil((chars * 5) / 8))).slice(0, chars);
}

/** The code as a person reads and types it: groups of five joined by hyphens. */
export function displayRecoveryCode(code: string): string {
  const groups: string[] = [];
  for (let i = 0; i < code.length; i += GROUP) groups.push(code.slice(i, i + GROUP));
  return groups.join('-');
}

/** What a person typed (any case, spaces or hyphens anywhere) as a canonical code, or null when it cannot be one. The length limits are those of the setting. */
export function canonicalRecoveryCode(typed: string): string | null {
  if (typed.length > 120) return null;
  const t = typed.toUpperCase().replace(/[\s-]/g, '');
  return /^[A-Z2-7]{20,40}$/.test(t) ? t : null;
}

export interface NewCodes {
  /** The raw codes, for the one page that shows them. Never stored, never logged. */
  codes: string[];
  /** The inserts, for the caller's batch. */
  statements: D1PreparedStatement[];
}

/** A full set of codes for an account that exists, or for the account the same batch creates (by username). */
export async function newRecoveryCodeStatements(svc: Svc, who: number | { username: string }): Promise<NewCodes> {
  const now = svc.now();
  const codes: string[] = [];
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < svc.settings.get('recovery_codes_per_account'); i++) {
    const code = newRecoveryCode(svc.deps.random, svc.settings.get('recovery_code_chars'));
    const hash = await credentialHash(code);
    codes.push(displayRecoveryCode(code));
    statements.push(
      typeof who === 'number'
        ? svc.db.prepare('INSERT INTO recovery_codes (account_id, code_hash, created_at) VALUES (?, ?, ?)').bind(who, hash, now)
        : svc.db.prepare('INSERT INTO recovery_codes (account_id, code_hash, created_at) SELECT id, ?, ? FROM accounts WHERE username = ?').bind(hash, now, who.username),
    );
  }
  return { codes, statements };
}

/** The audit row of the first set of a new account (the same batch creates the account). */
export function firstCodesAudit(svc: Svc, username: string): D1PreparedStatement {
  return auditStatementForUsername(svc.db, { at: svc.now(), action: 'recovery.codes_made', target: `account:${username}`, detail: { how: 'signup' } }, username);
}

/** Replaces the account's codes with a new set. Audit row and the safety notice of a changed sign-in method in the same batch. Needs a recent sign-in (the route says so). */
export async function replaceRecoveryCodes(svc: Svc, session: SessionInfo): Promise<string[]> {
  const now = svc.now();
  const fresh = await newRecoveryCodeStatements(svc, session.accountId);
  const notice = await noticeStatements(svc, {
    accountId: session.accountId,
    kind: 'signin_method_added',
    subjectKey: 'recovery_codes',
    stateKey: String(now),
    fields: { method: 'a new set of recovery codes (the old ones stopped working)', date: isoDate(now), signin_url: `${svc.settings.get('site_origin')}/signin` },
  });
  try {
    await svc.db.batch([
      sessionStillThere(svc.db, session),
      svc.db.prepare('DELETE FROM recovery_codes WHERE account_id = ?').bind(session.accountId),
      ...fresh.statements,
      auditStatement(svc.db, { at: now, actorKind: 'account', actorId: session.accountId, action: 'recovery.codes_made', target: `account:${session.accountId}`, detail: { how: 'replaced' } }),
      ...notice.statements,
    ]);
  } catch (e) {
    if (guardFailure(e) === 'session') throw new ApiError(401, 'unauthorized', 'Sign in again.');
    throw e;
  }
  return fresh.codes;
}

export async function recoveryCodesLeft(svc: Svc, accountId: number): Promise<number> {
  return (await svc.db.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE account_id = ? AND used_at IS NULL').bind(accountId).first<{ n: number }>())?.n ?? 0;
}

export type RecoverySignIn = { ok: true; accountId: number; cookies: string[] } | { ok: false; reason: 'bad_code' | 'unknown_code' | 'account_unavailable' | 'used' };

/**
 * Signs in with a recovery code. The code is looked up by its hash; marking it used, the new session and the audit row are ONE batch that does nothing if
 * the code was used meanwhile, so a code works once even for two requests at the same moment, and is not lost when the batch fails for another reason.
 */
export async function signInWithRecoveryCode(svc: Svc, typed: string): Promise<RecoverySignIn> {
  const code = canonicalRecoveryCode(typed);
  if (code === null) return { ok: false, reason: 'bad_code' };
  const hash = await credentialHash(code);
  const row = await svc.db
    .prepare('SELECT r.id AS id, r.account_id AS account_id, r.used_at AS used_at, a.status AS status FROM recovery_codes r JOIN accounts a ON a.id = r.account_id WHERE r.code_hash = ?')
    .bind(hash)
    .first<{ id: number; account_id: number; used_at: number | null; status: string }>();
  if (row === null) return { ok: false, reason: 'unknown_code' };
  if (row.used_at !== null) return { ok: false, reason: 'used' };
  // a suspended account signs in by no method (10.4 rule 8), and its code is not used up
  if (row.status !== 'active') return { ok: false, reason: 'account_unavailable' };
  const now = svc.now();
  const session = await sessionStatements(svc, row.account_id);
  // Retry if another code from this set is used meanwhile, so the mailed count matches the committed sign-in.
  // The count only decreases while this code still belongs to the set. Replacing the set trips the first guard.
  while (true) {
    const count = await recoveryCodesLeft(svc, row.account_id);
    const notice = await noticeStatements(svc, {
      accountId: row.account_id, kind: 'recovery_code_used', subjectKey: String(row.id), stateKey: String(now),
      fields: { date: isoDate(now), unused: String(Math.max(0, count - 1)), signin_url: `${svc.settings.get('site_origin')}/signin` },
    });
    try {
      await svc.db.batch([
        recoveryCodeUnused(svc.db, row.id, hash),
        recoveryCodeCountUnchanged(svc.db, row.account_id, count),
        svc.db.prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ?').bind(now, row.id),
        ...session.statements,
        ...notice.statements,
        auditStatement(svc.db, { at: now, actorKind: 'account', actorId: row.account_id, action: 'signin.recovery_code', target: `account:${row.account_id}` }),
      ]);
      return { ok: true, accountId: row.account_id, cookies: session.cookies };
    } catch (e) {
      const why = guardFailure(e);
      if (why === 'code') return { ok: false, reason: 'used' };
      if (why !== 'code_count') throw e;
    }
  }
}
