// Stage 8 supplies the authenticated reviewer and the UI. The account holder can veto from their own session.
// Mailbox proof alone cannot sign anyone in or finish a recovery. Completion is a separate reviewer action.
import { constantTimeEqual } from '../crypto/hash';
import { auditStatement } from '../db/audit';
import { guardFailure, recoveryAccountUnchanged, recoveryCanBeCancelled, recoveryMatches, recoveryIsDue, recoveryLinkUsable, recoveryMailboxAvailable, recoverySlotAvailable, sessionStillThere } from '../db/guard';
import { ApiError } from '../errors';
import { kickMail, outboxStatement } from '../mail/outbox';
import { noticeStatements } from '../notices/notify';
import { accountByEmailHash } from './accounts';
import { credentialHash, randomCredential } from './credentials';
import { isoDate } from './dates';
import { isDisposable } from './email';
import { prepare } from './links';
import type { SessionInfo } from './session';
import { requireSealer, type Svc } from './svc';

const DAY = 86_400;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

interface RecoveryAccount {
  username: string;
  email_hash: string;
  pin: string;
}

interface Pending {
  id: number;
  effective_at: number;
  changes_pin: number;
  new_sealed: string | null;
  new_hash: string | null;
  confirmed_at: number | null;
}

/** The kind of recovery is fixed at start. A control transfer includes proof of a different mailbox. */
export type RecoveryMode = { kind: 'same_holder'; newAddress?: string } | { kind: 'transfer'; newAddress: string };
export type Reviewer = { id: number; reason: string; roleGuard?: D1PreparedStatement };

function reviewNote(svc: Svc, reviewer: Reviewer): string {
  const note = reviewer.reason.trim();
  if (note.length === 0 || note.length > svc.settings.get('reviewer_recovery_note_max_chars')) {
    throw new ApiError(400, 'recovery_note_invalid', 'Write a short reason without private information.');
  }
  return note;
}

function recoveryAccount(svc: Svc, id: number): Promise<RecoveryAccount | null> {
  return svc.db.prepare("SELECT username, email_hash, pin FROM accounts WHERE id = ? AND status <> 'deleted'").bind(id).first<RecoveryAccount>();
}

function recoveryNotice(svc: Svc, accountId: number, kind: 'recovery_started' | 'recovery_finished', now: number, effectiveAt: number, replacesMailbox: boolean) {
  return noticeStatements(svc, {
    accountId, kind, subjectKey: 'recovery', stateKey: String(now),
    fields: {
      date: isoDate(now),
      signin_url: `${svc.settings.get('site_origin')}/signin`,
      ...(kind === 'recovery_started'
        ? { effective: isoDate(effectiveAt) }
        : { outcome: replacesMailbox ? 'Its sign-in methods were reset.' : 'Its sign-in methods still work.' }),
    },
  });
}

/** Starts one pending recovery. The reviewer supplies an audit-safe reason (a reason code or a short note without private data). */
export async function startReviewerRecovery(svc: Svc, reviewer: Reviewer, accountId: number, mode: RecoveryMode): Promise<number> {
  const account = await recoveryAccount(svc, accountId);
  if (account === null) throw new ApiError(404, 'not_found', 'No such account.');
  const now = svc.now();
  const effectiveAt = now + svc.settings.get('reviewer_recovery_delay_days') * DAY;
  const audit = auditStatement(svc.db, {
    at: now, actorKind: 'reviewer', actorId: reviewer.id, action: 'recovery.started', target: `account:${accountId}`,
    detail: { kind: mode.kind, reason: reviewNote(svc, reviewer) },
  });
  let proof: { sealed: string; hash: string; linkHash: string; expiresAt: number; mail: D1PreparedStatement } | null = null;
  if (mode.newAddress !== undefined) {
    const { n, hash } = await prepare(svc, mode.newAddress);
    if (constantTimeEqual(account.email_hash, hash) || await accountByEmailHash(svc.db, hash) !== null || await isDisposable(svc.db, n.domain, svc.settings)) {
      throw new ApiError(409, 'recovery_conflict', 'Use a different available mailbox.');
    }
    const token = randomCredential(svc.deps.random);
    const ttl = svc.settings.get('link_ttl_s');
    const link = `${svc.settings.get('site_origin')}/account/recovery/confirm?t=${token}`;
    proof = {
      sealed: await requireSealer(svc).seal('reviewer_recovery', { address: n.address }, `${accountId}:${hash}`),
      hash,
      linkHash: await credentialHash(token),
      expiresAt: now + ttl,
      mail: await outboxStatement(svc, { accountId, to: n.address, template: 'reviewer_recovery_link', data: { username: account.username, link, minutes: String(Math.ceil(ttl / 60)) } }),
    };
  }
  const notice = await recoveryNotice(svc, accountId, 'recovery_started', now, effectiveAt, false);
  try {
    await svc.db.batch([
      ...(reviewer.roleGuard ? [reviewer.roleGuard] : []),
      recoveryAccountUnchanged(svc.db, accountId, account.email_hash, account.pin),
      recoverySlotAvailable(svc.db, accountId),
      svc.db.prepare('INSERT INTO recoveries (account_id, started_at, effective_at, changes_pin, new_sealed, new_hash, link_hash, link_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(accountId, now, effectiveAt, mode.kind === 'transfer' ? 1 : 0, proof?.sealed ?? null, proof?.hash ?? null, proof?.linkHash ?? null, proof?.expiresAt ?? null),
      ...(proof === null ? [] : [proof.mail]),
      ...notice.statements,
      audit,
    ]);
  } catch (e) {
    if (guardFailure(e) === 'recovery') {
      throw new ApiError(409, 'recovery_conflict', 'The account changed or already has an open recovery.');
    }
    throw e;
  }
  await kickMail(svc);
  return effectiveAt;
}

/** POST confirmation from the new mailbox, with no account session required. The token is consumed atomically. */
export async function confirmRecoveryMailbox(svc: Svc, token: string): Promise<boolean> {
  if (!TOKEN.test(token)) return false;
  const now = svc.now();
  const hash = await credentialHash(token);
  const row = await svc.db.prepare('SELECT id, account_id FROM recoveries WHERE link_hash = ? AND link_expires_at > ?')
    .bind(hash, now).first<{ id: number; account_id: number }>();
  if (row === null) return false;
  try {
    await svc.db.batch([
      recoveryLinkUsable(svc.db, row.id, hash, now),
      svc.db.prepare('UPDATE recoveries SET confirmed_at = ?, link_hash = NULL, link_expires_at = NULL WHERE id = ?').bind(now, row.id),
      auditStatement(svc.db, { at: now, actorKind: 'system', actorId: null, action: 'recovery.mailbox_confirmed', target: `account:${row.account_id}` }),
    ]);
  } catch (e) {
    if (guardFailure(e) === 'recovery') return false;
    throw e;
  }
  return true;
}

export async function recoveryVetoUntil(svc: Svc, accountId: number): Promise<number | null> {
  const result = await svc.db.prepare('SELECT effective_at FROM recoveries WHERE account_id = ? AND effective_at > ? AND (link_expires_at IS NULL OR link_expires_at > ?)')
    .bind(accountId, svc.now(), svc.now()).first<{ effective_at: number }>();
  return result?.effective_at ?? null;
}

export async function cancelReviewerRecovery(svc: Svc, accountId: number, actor: { session: SessionInfo } | { reviewer: Reviewer }, expectedId?: number): Promise<boolean> {
  const now = svc.now();
  const session = 'session' in actor ? actor.session : null;
  if (session !== null && session.accountId !== accountId) return false;
  const reviewer = 'reviewer' in actor ? actor.reviewer : null;
  try {
    await svc.db.batch([
      ...(session === null ? [] : [sessionStillThere(svc.db, session)]),
      ...(reviewer?.roleGuard ? [reviewer.roleGuard] : []),
      recoveryCanBeCancelled(svc.db, accountId, reviewer !== null, now),
      ...(expectedId === undefined ? [] : [recoveryMatches(svc.db, accountId, expectedId)]),
      svc.db.prepare('DELETE FROM recoveries WHERE account_id = ?').bind(accountId),
      svc.db.prepare("DELETE FROM outbox_mail WHERE account_id = ? AND template = 'reviewer_recovery_link'").bind(accountId),
      auditStatement(svc.db, {
        at: now, actorKind: reviewer === null ? 'account' : 'reviewer', actorId: reviewer?.id ?? accountId,
        action: 'recovery.cancelled', target: `account:${accountId}`, detail: reviewer === null ? {} : { reason: reviewNote(svc, reviewer) },
      }),
    ]);
  } catch (e) {
    const why = guardFailure(e);
    if (why === 'recovery' || why === 'session') return false;
    throw e;
  }
  return true;
}

/** Completes the recovery. A proved mailbox replacement resets credentials, and only a transfer changes the pin.
 * Suspension remains in place until a reviewer separately reinstates the account.
 */
export async function completeReviewerRecovery(svc: Svc, reviewer: Reviewer, accountId: number, expectedId?: number): Promise<'completed' | 'not_due' | 'mailbox_unavailable'> {
  const now = svc.now();
  const row = await svc.db.prepare('SELECT id, effective_at, changes_pin, new_sealed, new_hash, confirmed_at FROM recoveries WHERE account_id = ?')
    .bind(accountId).first<Pending>();
  if (row === null || (expectedId !== undefined && row.id !== expectedId) || row.effective_at > now || (row.new_hash !== null && row.confirmed_at === null)) return 'not_due';
  const account = await recoveryAccount(svc, accountId);
  if (account === null) return 'not_due';

  const db = svc.db;
  const replacesMailbox = row.new_hash !== null;
  const changesPin = row.changes_pin === 1;
  let changes = [db.prepare('UPDATE accounts SET recovered_at = ? WHERE id = ?').bind(now, accountId)];
  if (row.new_hash !== null && row.new_sealed !== null) {
    const opened = await requireSealer(svc).open<{ address: string }>('reviewer_recovery', row.new_sealed, `${accountId}:${row.new_hash}`);
    if (opened === null || await accountByEmailHash(db, row.new_hash) !== null) return 'mailbox_unavailable';
    const pin = changesPin ? randomCredential(svc.deps.random) : account.pin;
    if (changesPin && constantTimeEqual(pin, account.pin)) throw new Error('Recovery pin did not change.');
    changes = [
      recoveryMailboxAvailable(db, row.new_hash),
      db.prepare('DELETE FROM sessions WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM api_tokens WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM passkeys WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM provider_identities WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM recovery_codes WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM device_codes WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM webauthn_challenges WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM email_changes WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM login_links WHERE email_hash = ?').bind(account.email_hash),
      db.prepare("DELETE FROM outbox_mail WHERE account_id = ? AND template IN ('login_link', 'email_change_link', 'email_change_taken', 'reviewer_recovery_link')").bind(accountId),
      db.prepare('UPDATE accounts SET pin = ?, recovered_at = ?, email = ?, email_hash = ?, email_verified_at = ?, bounced_at = NULL, webauthn_handle = NULL WHERE id = ?')
        .bind(pin, now, opened.address, row.new_hash, row.confirmed_at, accountId),
    ];
  }
  const notice = await recoveryNotice(svc, accountId, 'recovery_finished', now, row.effective_at, replacesMailbox);
  try {
    await db.batch([
      ...(reviewer.roleGuard ? [reviewer.roleGuard] : []),
      recoveryIsDue(db, row.id, now),
      recoveryAccountUnchanged(db, accountId, account.email_hash, account.pin),
      ...changes,
      db.prepare('UPDATE index_state SET dirty = 1 WHERE id = 1'),
      db.prepare('DELETE FROM recoveries WHERE id = ?').bind(row.id),
      ...notice.statements,
      auditStatement(db, {
        at: now, actorKind: 'reviewer', actorId: reviewer.id, action: 'recovery.completed', target: `account:${accountId}`,
        detail: { pin_changed: changesPin, mailbox_changed: replacesMailbox, reason: reviewNote(svc, reviewer) },
      }),
    ]);
  } catch (e) {
    const why = guardFailure(e);
    if (why === 'mailbox') return 'mailbox_unavailable';
    if (why === 'recovery') return 'not_due';
    throw e;
  }
  await kickMail(svc);
  return 'completed';
}

/** Expired unproved mailbox claims are erased. Confirmed recoveries and recoveries that retain the old mailbox await a reviewer. */
export async function expireRecoveryClaims(svc: Svc): Promise<void> {
  await svc.db.prepare('DELETE FROM recoveries WHERE id IN (SELECT id FROM recoveries WHERE link_expires_at <= ? ORDER BY link_expires_at LIMIT ?)')
    .bind(svc.now(), svc.settings.get('housekeeping_delete_batch')).run();
}
