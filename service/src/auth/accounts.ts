// Accounts: the username check in use, one account per mailbox, creating an account (on a click or a provider form), and deleting one.
// Statements are returned for the caller to put in ONE batch (D1's `batch` is a transaction), so an account never exists half made.
import { auditStatement, auditStatementForUsername } from '../db/audit';
import { DEFAULT_RESERVED_WORDS, checkUsername, d1UsernameLookups, type UsernameVerdict } from '../rules/reserved';
import type { ProviderId } from './providers/types';
import type { MethodState } from './methods';
import type { Svc } from './svc';

export interface AccountRow {
  id: number;
  username: string;
  status: string;
  email: string | null;
  email_verified_at: number | null;
}

/** The reserved words in force: the defaults of the code plus the rows a reviewer added. */
export async function reservedWords(svc: Svc): Promise<string[]> {
  const rows = await svc.db.prepare('SELECT word FROM reserved_words ORDER BY id LIMIT ?').bind(svc.settings.get('reserved_words_max')).all<{ word: string }>();
  return [...DEFAULT_RESERVED_WORDS, ...rows.results.map((r) => r.word)];
}

/** The username rules of design 1.2, in use at sign-up: shape, reserved words, lookalike, tombstone, taken; one edit away is allowed and flagged. */
export async function checkSignupUsername(svc: Svc, username: string): Promise<UsernameVerdict> {
  return checkUsername(username, { reservedWords: await reservedWords(svc), similarMinLen: svc.settings.get('username_similar_min_len') }, d1UsernameLookups(svc.db));
}

export async function accountByEmailHash(db: D1Database, hash: string): Promise<AccountRow | null> {
  return db.prepare('SELECT id, username, status, email, email_verified_at FROM accounts WHERE email_hash = ?').bind(hash).first<AccountRow>();
}

export async function accountById(db: D1Database, id: number): Promise<AccountRow | null> {
  return db.prepare('SELECT id, username, status, email, email_verified_at FROM accounts WHERE id = ?').bind(id).first<AccountRow>();
}

export interface NewAccount {
  username: string;
  skeleton: string;
  similarTo: string | null;
  /** The address as given (stored: mail needs it). */
  address: string;
  emailHash: string;
  /** A provider identity to link at once (a provider sign-up): the verified email goes in `email` only when the provider vouched for it and it is not a relay. */
  identity?: { provider: ProviderId; subject: string; email: string | null; emailHash: string | null };
  /** How the account was made, for the audit row. */
  how: 'email_link' | 'provider_form' | 'provider_link';
}

/** The statements that create an account whose address is verified (a clicked link, or an address the provider vouched for). */
export function createAccountStatements(svc: Svc, a: NewAccount): D1PreparedStatement[] {
  const now = svc.now();
  const out: D1PreparedStatement[] = [
    svc.db
      .prepare('INSERT INTO accounts (username, skeleton, email, email_hash, email_verified_at, created_at, similar_to) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(a.username, a.skeleton, a.address, a.emailHash, now, now, a.similarTo),
  ];
  if (a.identity !== undefined) {
    out.push(
      svc.db
        .prepare(
          "INSERT INTO provider_identities (account_id, provider, subject, email, email_hash, linked_at, last_used_at, linked_how) SELECT id, ?, ?, ?, ?, ?, ?, 'signup' FROM accounts WHERE username = ?",
        )
        .bind(a.identity.provider, a.identity.subject, a.identity.email, a.identity.emailHash, now, now, a.username),
    );
  }
  out.push(
    auditStatementForUsername(svc.db, { at: now, action: 'account.created', target: `account:${a.username}`, detail: { how: a.how, ...(a.identity === undefined ? {} : { provider: a.identity.provider }), ...(a.similarTo === null ? {} : { flagged: 'similar' }) } }, a.username),
  );
  return out;
}

export async function methodState(svc: Svc, accountId: number): Promise<MethodState> {
  const passkeys = await svc.db.prepare('SELECT id FROM passkeys WHERE account_id = ?').bind(accountId).all<{ id: number }>();
  const ids = await svc.db.prepare('SELECT provider FROM provider_identities WHERE account_id = ?').bind(accountId).all<{ provider: ProviderId }>();
  const acct = await svc.db.prepare('SELECT email_verified_at, email FROM accounts WHERE id = ?').bind(accountId).first<{ email_verified_at: number | null; email: string | null }>();
  return {
    passkeys: passkeys.results.map((r) => r.id),
    providers: ids.results.map((r) => r.provider),
    emailVerified: acct !== null && acct.email_verified_at !== null && acct.email !== null,
    emailLinkOn: true,
  };
}

export type DeleteVerdict = { ok: true; statements: D1PreparedStatement[] } | { ok: false; reason: 'has_listed_seeds' | 'no_such_account' };

/**
 * Deleting an account (design 1.6, section 16): allowed only with no LISTED seed (a seed that is active, suspended or taken down, or that has a
 * version). The statements: seeds that never listed a version are withdrawn; every session, token, device code, passkey, recovery code and
 * provider identity goes; links for the address and queued mail go; the notices go; the ADDRESS and its hash leave the account row (the tombstone
 * trigger keeps the username and the hash only in `usernames_reserved`, so the same address cannot take the name back); an audit row keeps the id.
 */
export async function deleteAccountStatements(svc: Svc, accountId: number): Promise<DeleteVerdict> {
  const acct = await accountById(svc.db, accountId);
  if (acct === null || acct.status === 'deleted') return { ok: false, reason: 'no_such_account' };
  const listed = await svc.db
    .prepare("SELECT COUNT(*) AS n FROM seeds s WHERE s.owner_id = ? AND (s.status IN ('active', 'suspended', 'taken_down') OR EXISTS (SELECT 1 FROM versions v WHERE v.seed_id = s.id))")
    .bind(accountId)
    .first<{ n: number }>();
  if ((listed?.n ?? 0) > 0) return { ok: false, reason: 'has_listed_seeds' };
  const now = svc.now();
  const db = svc.db;
  return {
    ok: true,
    statements: [
      auditStatement(db, { at: now, actorKind: 'account', actorId: accountId, action: 'account.deleted', target: `account:${accountId}` }),
      db.prepare("UPDATE seeds SET status = 'withdrawn' WHERE owner_id = ? AND status IN ('pending')").bind(accountId),
      db.prepare('DELETE FROM sessions WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM api_tokens WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM device_codes WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM passkeys WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM recovery_codes WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM webauthn_challenges WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM email_changes WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM recoveries WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM provider_identities WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM login_links WHERE email_hash = (SELECT email_hash FROM accounts WHERE id = ?)').bind(accountId),
      db.prepare('DELETE FROM outbox_mail WHERE account_id = ?').bind(accountId),
      db.prepare('DELETE FROM notices WHERE account_id = ?').bind(accountId),
      db
        .prepare(
          "UPDATE accounts SET status = 'deleted', email = NULL, email_hash = NULL, email_verified_at = NULL, bounced_at = NULL, notify_off = '[]', webauthn_handle = NULL, verified_at = NULL, verified_by = NULL, verified_how = NULL, verified_note = NULL WHERE id = ?",
        )
        .bind(accountId),
    ],
  };
}

