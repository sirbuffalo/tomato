// The change of an account's email address (design 1.6, architecture 27.4). It is PENDING, in three steps, and the OLD address is told at each:
//   asked      a signed-in session with a recent sign-in names the new address; a link goes to the NEW address; the old one is told ("asked for").
//   confirmed  the link is opened in a session of the same account; the window starts (`email_change_window_days`); the old one is told the date it takes effect.
//   taken effect  housekeeping swaps the address when the window has passed; the old one is told, and stops signing in.
// Until then the old address is the account's address: it gets mail and its sign-in links work, so its owner can sign in and CANCEL (a notice never carries a
// one-click link, 27.1). A new request replaces the one before. The new address is stored sealed and erased with the row.
// NO ENUMERATION (S10): a request for an address that belongs to ANOTHER account answers and works the same (a row, the old address told, one mail); the mail
// to that address says it is used, instead of carrying a link.
import { constantTimeEqual } from '../crypto/hash';
import { auditStatement } from '../db/audit';
import { changeAwaitsConfirmation, changeIsDue, guardFailure, sessionStillThere } from '../db/guard';
import { ApiError } from '../errors';
import { outboxStatement } from '../mail/outbox';
import { noticeStatements } from '../notices/notify';
import { accountById, accountByEmailHash } from './accounts';
import { credentialHash, randomCredential } from './credentials';
import { isoDate } from './dates';
import { isDisposable } from './email';
import { mailboxLimits, prepare } from './links';
import type { SessionInfo } from './session';
import { requireSealer, type Svc } from './svc';

const DAY = 86_400;

export interface PendingChange {
  status: 'requested' | 'confirmed';
  /** The new address as typed: shown only to the signed-in owner of the account. */
  newAddress: string | null;
  /** When it takes effect (confirmed changes). */
  applyAt: number | null;
}

const aad = (accountId: number, newHash: string): string => `${accountId}:${newHash}`;

/** Asks for a change. Always the same answer for the caller; throws only for an address that cannot be used or a limit. */
export async function requestEmailChange(svc: Svc, session: SessionInfo, rawEmail: string): Promise<void> {
  const { n, hash } = await prepare(svc, rawEmail);
  if (await isDisposable(svc.db, n.domain, svc.settings)) throw new ApiError(400, 'bad_request', 'That email provider cannot be used here.', { fields: ['email'] });
  const me = await svc.db.prepare('SELECT email_hash FROM accounts WHERE id = ? AND status = ?').bind(session.accountId, 'active').first<{ email_hash: string | null }>();
  if (me === null) throw new ApiError(401, 'unauthorized', 'Sign in again.');
  if (me.email_hash !== null && constantTimeEqual(hash, me.email_hash)) throw new ApiError(400, 'bad_request', 'That is already the address of your account.', { fields: ['email'] });
  await mailboxLimits(svc, hash);
  const holder = await accountByEmailHash(svc.db, hash);
  const taken = holder !== null && holder.id !== session.accountId;
  const now = svc.now();
  const token = randomCredential(svc.deps.random);
  const ttl = svc.settings.get('link_ttl_s');
  const notice = await noticeStatements(svc, {
    accountId: session.accountId,
    kind: 'email_change_asked',
    subjectKey: 'change',
    stateKey: String(now),
    fields: { cancel_days: String(svc.settings.get('email_change_window_days')), date: isoDate(now), signin_url: `${svc.settings.get('site_origin')}/signin` },
  });
  const sealed = await requireSealer(svc).seal('email_change', { a: n.address }, aad(session.accountId, hash));
  const link = `${svc.settings.get('site_origin')}/account/email/confirm?t=${token}`;
  try {
    await svc.db.batch([
      sessionStillThere(svc.db, session),
      svc.db.prepare('DELETE FROM email_changes WHERE account_id = ?').bind(session.accountId),
      svc.db
        .prepare("INSERT INTO email_changes (account_id, new_sealed, new_hash, link_hash, link_expires_at, status, requested_at) VALUES (?, ?, ?, ?, ?, 'requested', ?)")
        .bind(session.accountId, sealed, hash, await credentialHash(token), now + ttl, now),
      await outboxStatement(
        svc,
        taken
          ? { accountId: session.accountId, to: n.address, template: 'email_change_taken', data: {} }
          : { accountId: session.accountId, to: n.address, template: 'email_change_link', data: { username: session.username, link, minutes: String(Math.ceil(ttl / 60)) } },
      ),
      ...notice.statements,
      auditStatement(svc.db, { at: now, actorKind: 'account', actorId: session.accountId, action: 'email.change_requested', target: `account:${session.accountId}` }),
    ]);
  } catch (e) {
    if (guardFailure(e) === 'session') throw new ApiError(401, 'unauthorized', 'Sign in again.');
    throw e;
  }
}

/** What the account has pending, for its page. */
export async function pendingEmailChange(svc: Svc, accountId: number): Promise<PendingChange | null> {
  const row = await svc.db.prepare('SELECT new_sealed, new_hash, status, apply_at FROM email_changes WHERE account_id = ?').bind(accountId).first<{ new_sealed: string; new_hash: string; status: string; apply_at: number | null }>();
  if (row === null) return null;
  const opened = await requireSealer(svc).open<{ a: string }>('email_change', row.new_sealed, aad(accountId, row.new_hash));
  return { status: row.status === 'confirmed' ? 'confirmed' : 'requested', newAddress: opened === null ? null : opened.a, applyAt: row.apply_at };
}

/** What a confirm link would do, for the page before the button: the address it confirms, only for the session of the account that asked. Null when it is not usable. */
export async function previewEmailChange(svc: Svc, session: SessionInfo, token: string): Promise<{ newAddress: string } | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = await svc.db
    .prepare("SELECT new_sealed, new_hash FROM email_changes WHERE account_id = ? AND link_hash = ? AND status = 'requested' AND link_expires_at > ?")
    .bind(session.accountId, await credentialHash(token), svc.now())
    .first<{ new_sealed: string; new_hash: string }>();
  if (row === null) return null;
  const opened = await requireSealer(svc).open<{ a: string }>('email_change', row.new_sealed, aad(session.accountId, row.new_hash));
  return opened === null ? null : { newAddress: opened.a };
}

/** Confirms the new address: the window starts, and the old address is told when the change takes effect. False when the link is not usable (used, expired, replaced, or another account's). */
export async function confirmEmailChange(svc: Svc, session: SessionInfo, token: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const now = svc.now();
  const linkHash = await credentialHash(token);
  const applyAt = now + svc.settings.get('email_change_window_days') * DAY;
  const notice = await noticeStatements(svc, {
    accountId: session.accountId,
    kind: 'email_change_confirmed',
    subjectKey: 'change',
    stateKey: String(now),
    fields: { effective: isoDate(applyAt), date: isoDate(now), signin_url: `${svc.settings.get('site_origin')}/signin` },
  });
  try {
    await svc.db.batch([
      sessionStillThere(svc.db, session),
      // the whole batch fails if the link was used, expired or replaced meanwhile: two clicks at once confirm once
      changeAwaitsConfirmation(svc.db, session.accountId, linkHash, now),
      svc.db.prepare("UPDATE email_changes SET status = 'confirmed', confirmed_at = ?, apply_at = ?, link_hash = NULL, link_expires_at = NULL WHERE account_id = ?").bind(now, applyAt, session.accountId),
      ...notice.statements,
      auditStatement(svc.db, { at: now, actorKind: 'account', actorId: session.accountId, action: 'email.change_confirmed', target: `account:${session.accountId}` }),
    ]);
  } catch (e) {
    const why = guardFailure(e);
    if (why === 'change' || why === 'session') return false;
    throw e;
  }
  return true;
}

/** Cancels the pending change, if there is one. Any signed-in session of the account may (the old address's owner signs in and does it). */
export async function cancelEmailChange(svc: Svc, session: SessionInfo): Promise<boolean> {
  const now = svc.now();
  try {
    const res = await svc.db.batch([
      sessionStillThere(svc.db, session),
      svc.db.prepare('DELETE FROM email_changes WHERE account_id = ?').bind(session.accountId),
      auditStatement(svc.db, { at: now, actorKind: 'account', actorId: session.accountId, action: 'email.change_cancelled', target: `account:${session.accountId}` }),
    ]);
    return ((res[1] as D1Result).meta.changes ?? 0) > 0;
  } catch (e) {
    if (guardFailure(e) === 'session') throw new ApiError(401, 'unauthorized', 'Sign in again.');
    throw e;
  }
}

/** Housekeeping: changes whose window has passed take effect, the old address is told, and unconfirmed requests whose link expired are removed. Returns how many took effect. */
export async function applyDueEmailChanges(svc: Svc): Promise<number> {
  const now = svc.now();
  const batch = svc.settings.get('housekeeping_delete_batch');
  await svc.db.prepare("DELETE FROM email_changes WHERE id IN (SELECT id FROM email_changes WHERE status = 'requested' AND link_expires_at <= ? LIMIT ?)").bind(now, batch).run();
  const due = await svc.db
    .prepare("SELECT c.id AS id, c.account_id AS account_id, c.new_sealed AS new_sealed, c.new_hash AS new_hash, c.confirmed_at AS confirmed_at FROM email_changes c JOIN accounts a ON a.id = c.account_id WHERE c.status = 'confirmed' AND c.apply_at <= ? AND a.status = 'active' ORDER BY c.apply_at LIMIT ?")
    .bind(now, batch)
    .all<{ id: number; account_id: number; new_sealed: string; new_hash: string; confirmed_at: number }>();
  let applied = 0;
  for (const c of due.results) {
    const opened = await requireSealer(svc).open<{ a: string }>('email_change', c.new_sealed, aad(c.account_id, c.new_hash));
    const old = await accountById(svc.db, c.account_id);
    const holder = await accountByEmailHash(svc.db, c.new_hash);
    if (opened === null || old === null || (holder !== null && holder.id !== c.account_id)) {
      // the address cannot be used any more (taken by another account meanwhile, or the sealed text does not open): the change is dropped and audited
      await svc.db.batch([svc.db.prepare('DELETE FROM email_changes WHERE id = ?').bind(c.id), auditStatement(svc.db, { at: now, actorKind: 'system', actorId: null, action: 'email.change_failed', target: `account:${c.account_id}`, detail: { why: opened === null ? 'unreadable' : 'taken' } })]);
      continue;
    }
    const notice = await noticeStatements(svc, { accountId: c.account_id, kind: 'email_changed', subjectKey: 'change', stateKey: String(now), fields: { date: isoDate(now), signin_url: `${svc.settings.get('site_origin')}/signin` } });
    try {
      await svc.db.batch([
        changeIsDue(svc.db, c.id, now),
        svc.db.prepare('DELETE FROM login_links WHERE email_hash = (SELECT email_hash FROM accounts WHERE id = ?)').bind(c.account_id),
        svc.db.prepare('UPDATE accounts SET email = ?, email_hash = ?, email_verified_at = ?, bounced_at = NULL WHERE id = ?').bind(opened.a, c.new_hash, c.confirmed_at, c.account_id),
        svc.db.prepare('DELETE FROM email_changes WHERE id = ?').bind(c.id),
        ...notice.statements,
        auditStatement(svc.db, { at: now, actorKind: 'system', actorId: null, action: 'email.changed', target: `account:${c.account_id}` }),
      ]);
      applied++;
    } catch (e) {
      if (guardFailure(e) === 'change') continue;
      throw e;
    }
  }
  return applied;
}
