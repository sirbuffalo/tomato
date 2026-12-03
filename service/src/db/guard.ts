import type { Principal } from '../auth/tokens';

// Conditions checked INSIDE a batch (D1 runs a batch as one transaction). A request is checked before its batch is built, so something can change in
// between: a code used twice at the same moment, a passkey or a session revoked by a recovery. Each statement below goes in FRONT of the batch it protects;
// when the condition no longer holds it inserts into `guards`, whose trigger refuses every row (`gone:NAME`), and the whole batch writes nothing.
// One literal statement for each condition: no SQL is ever built (S10).

export type GuardName = 'session' | 'passkey' | 'code' | 'recovery' | 'change' | 'credential' | 'mailbox' | 'code_count' | 'mutation' | 'write_claim' | 'seed_source';

/** The session that asked still exists (it was not revoked since the request was checked). */
export function sessionStillThere(db: D1Database, session: { sessionId: number; accountId: number; csrfHash: string }): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'session' WHERE NOT EXISTS (SELECT 1 FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.id = ? AND s.account_id = ? AND s.csrf_hash = ? AND a.status = 'active')")
    .bind(session.sessionId, session.accountId, session.csrfHash);
}

/** The passkey exists and its counter is still the one the assertion was verified against: of two uses at one moment, one is refused. */
export function passkeyUnchanged(db: D1Database, passkeyId: number, credentialId: string, publicKey: string, handle: string, signCount: number): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'passkey' WHERE NOT EXISTS (SELECT 1 FROM passkeys p JOIN accounts a ON a.id = p.account_id WHERE p.id = ? AND p.credential_id = ? AND p.public_key = ? AND a.webauthn_handle = ? AND p.sign_count = ? AND a.status = 'active')")
    .bind(passkeyId, credentialId, publicKey, handle, signCount);
}

/** The recovery code exists and is unused: it works once. */
export function recoveryCodeUnused(db: D1Database, codeId: number, hash: string): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'code' WHERE NOT EXISTS (SELECT 1 FROM recovery_codes r JOIN accounts a ON a.id = r.account_id WHERE r.id = ? AND r.code_hash = ? AND r.used_at IS NULL AND a.status = 'active')")
    .bind(codeId, hash);
}

export function recoveryCodeCountUnchanged(db: D1Database, accountId: number, count: number): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'code_count' WHERE (SELECT COUNT(*) FROM recovery_codes WHERE account_id = ? AND used_at IS NULL) <> ?")
    .bind(accountId, count);
}

/** The pending change of address of this account still waits for the confirmation this link gives (it was not confirmed, replaced or cancelled meanwhile). */
export function changeAwaitsConfirmation(db: D1Database, accountId: number, linkHash: string, now: number): D1PreparedStatement {
  return db
    .prepare("INSERT INTO guards (name) SELECT 'change' WHERE NOT EXISTS (SELECT 1 FROM email_changes WHERE account_id = ? AND link_hash = ? AND status = 'requested' AND link_expires_at > ?)")
    .bind(accountId, linkHash, now);
}

/** The change of address is still there, confirmed, and due: it takes effect once. */
export function changeIsDue(db: D1Database, changeId: number, now: number): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'change' WHERE NOT EXISTS (SELECT 1 FROM email_changes WHERE id = ? AND status = 'confirmed' AND apply_at <= ?)").bind(changeId, now);
}

/** The account still has this address (a recovery or a change of address did not replace it since the link was read). */
export function accountHasEmail(db: D1Database, accountId: number, emailHash: string): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'credential' WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = ? AND email_hash = ? AND status = 'active')").bind(accountId, emailHash);
}

/** The provider identity is still linked to this account (a recovery deletes identities). */
export function identityLinked(db: D1Database, accountId: number, provider: string, subject: string): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'credential' WHERE NOT EXISTS (SELECT 1 FROM provider_identities p JOIN accounts a ON a.id = p.account_id WHERE p.account_id = ? AND p.provider = ? AND p.subject = ? AND a.status = 'active')").bind(accountId, provider, subject);
}

/** The device-login code that was claimed still exists (a recovery deletes the account's device codes). */
export function deviceCodeClaimed(db: D1Database, deviceHash: string): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'credential' WHERE NOT EXISTS (SELECT 1 FROM device_codes WHERE device_hash = ? AND status = 'used')").bind(deviceHash);
}

/** The recovery is still pending and its delay is over: it completes once. */
export function recoveryIsDue(db: D1Database, recoveryId: number, now: number): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'recovery' WHERE NOT EXISTS (SELECT 1 FROM recoveries WHERE id = ? AND effective_at <= ? AND (new_hash IS NULL OR confirmed_at IS NOT NULL))").bind(recoveryId, now);
}

export function recoveryAccountUnchanged(db: D1Database, accountId: number, emailHash: string, pin: string): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'recovery' WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = ? AND email_hash = ? AND pin = ? AND status <> 'deleted')")
    .bind(accountId, emailHash, pin);
}

export function recoverySlotAvailable(db: D1Database, accountId: number): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'recovery' WHERE EXISTS (SELECT 1 FROM recoveries WHERE account_id = ?)").bind(accountId);
}

export function recoveryLinkUsable(db: D1Database, id: number, hash: string, now: number): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'recovery' WHERE NOT EXISTS (SELECT 1 FROM recoveries WHERE id = ? AND link_hash = ? AND link_expires_at > ?)")
    .bind(id, hash, now);
}

export function recoveryCanBeCancelled(db: D1Database, accountId: number, reviewer: boolean, now: number): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'recovery' WHERE NOT EXISTS (SELECT 1 FROM recoveries WHERE account_id = ? AND (? OR effective_at > ?))")
    .bind(accountId, reviewer ? 1 : 0, now);
}

export function recoveryMailboxAvailable(db: D1Database, hash: string): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'mailbox' WHERE EXISTS (SELECT 1 FROM accounts WHERE email_hash = ?)").bind(hash);
}

/** The name of the condition that failed a batch, or null when the error is something else. */
export function guardFailure(e: unknown): GuardName | null {
  const text = e instanceof Error ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ''}` : String(e);
  const m = /\bgone:(session|passkey|code|recovery|change|credential|mailbox|code_count|mutation|write_claim|seed_source)\b/.exec(text);
  return m === null ? null : (m[1] as GuardName);
}

/** The immediately preceding D1 statement must have changed exactly one row. */
export function mutationApplied(db: D1Database): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'mutation' WHERE changes() <> 1");
}

export function registryCredentialStillThere(
  db: D1Database, principal: Principal, now: number,
): D1PreparedStatement {
  if (principal.kind === 'session') return sessionStillThere(db, principal.session);
  return db.prepare(`INSERT INTO guards (name) SELECT 'credential' WHERE NOT EXISTS (
    SELECT 1 FROM api_tokens t JOIN accounts a ON a.id = t.account_id WHERE t.token_hash = ? AND t.account_id = ?
      AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?) AND a.status = 'active')`)
    .bind(principal.tokenHash, principal.accountId, now);
}

export function writeClaimCommitted(db: D1Database): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'write_claim' WHERE changes() <> 1");
}

export function seedSourceStillReadable(db: D1Database, seed: { id: number; read_url: string; subdir: string }): D1PreparedStatement {
  return db.prepare(`INSERT INTO guards (name) SELECT 'seed_source' WHERE NOT EXISTS (
    SELECT 1 FROM seeds WHERE id = ? AND read_url = ? AND subdir = ? AND status IN ('pending', 'active'))`)
    .bind(seed.id, seed.read_url, seed.subdir);
}

export function reviewerStillAuthorized(db: D1Database, id: number, role: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO guards (name) SELECT 'mutation' WHERE NOT EXISTS (
    SELECT 1 FROM review_roles WHERE id = ? AND active = 1 AND role = ?
  )`).bind(id, role);
}

export function releaseUnchanged(db: D1Database, target: {
  id: number; read_url: string; subdir: string; tag_oid: string; commit_oid: string; state: string;
  gone_at: number | null; moved_commit_oid: string | null; tree_oid: string | null; content_hash: string | null;
  verified: string | null; verifier_reason: string | null; verification_finished: number | null; published: number;
}): D1PreparedStatement {
  return db.prepare(`INSERT INTO guards (name) SELECT 'mutation' WHERE NOT EXISTS (
    SELECT 1 FROM review_release_targets
    WHERE id = ? AND read_url = ? AND subdir = ? AND tag_oid = ? AND commit_oid = ? AND state = ?
      AND gone_at IS ? AND moved_commit_oid IS ? AND tree_oid IS ? AND content_hash IS ?
      AND verified IS ? AND verifier_reason IS ? AND verification_finished IS ? AND published = ?
  )`).bind(target.id, target.read_url, target.subdir, target.tag_oid, target.commit_oid, target.state,
    target.gone_at, target.moved_commit_oid, target.tree_oid, target.content_hash,
    target.verified, target.verifier_reason, target.verification_finished, target.published);
}

export function recoveryMatches(db: D1Database, accountId: number, recoveryId: number): D1PreparedStatement {
  return db.prepare(`INSERT INTO guards (name) SELECT 'recovery'
    WHERE NOT EXISTS (SELECT 1 FROM recoveries WHERE id = ? AND account_id = ?)`).bind(recoveryId, accountId);
}

export function settingUnchanged(db: D1Database, key: string, oldValue: string | null): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'mutation' WHERE (SELECT value FROM settings WHERE key = ?) IS NOT ?").bind(key, oldValue);
}

export function storageModeUnchanged(db: D1Database, readOnly: number): D1PreparedStatement {
  return db.prepare("INSERT INTO guards (name) SELECT 'mutation' WHERE (SELECT read_only FROM service_state WHERE id = 1) <> ?").bind(readOnly);
}

export function reservedWordsUnchanged(db: D1Database, words: string[]): D1PreparedStatement {
  return db.prepare(`INSERT INTO guards (name) SELECT 'mutation' WHERE
    (SELECT json_group_array(word) FROM (SELECT word FROM reserved_words ORDER BY word)) <> ?`).bind(JSON.stringify(words));
}

export function accountEmailUnchanged(db: D1Database, id: number, email: string): D1PreparedStatement {
  return db.prepare(`INSERT INTO guards (name) SELECT 'mutation'
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = ? AND email = ? AND status <> 'deleted')`).bind(id, email);
}
