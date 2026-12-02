// Email links (architecture 10, design 1.3): sign-up and sign-in by a one-time link. 15 minutes (`link_ttl_s`), single use, stored as a SHA-256 of
// a random 256-bit token; the account does not exist until the link is used, so every account has a verified mailbox.
//
//  - NO ENUMERATION (S10): asking for a link answers the same whether or not the address has an account, and does the same work (one
//    `login_links` row, one `outbox_mail` row, the same counters). What differs is only the MAIL, which only the address's owner reads.
//  - The address travels sealed inside the link (`p=`), bound to the token's hash, so D1 never holds it in the clear and the click can create the
//    account; it is checked against the row's `email_hash` before it is used.
//  - A mail scanner that opens the link must not burn it: the GET shows a page, the POST uses the token (src/routes/auth.ts).
import { credentialHash, randomCredential } from './credentials';
import { constantTimeEqual } from '../crypto/hash';
import { limitOrThrow } from '../abuse/rate';
import { ApiError } from '../errors';
import { outboxStatement } from '../mail/outbox';
import { accountByEmailHash, checkSignupUsername, createAccountStatements } from './accounts';
import { emailHash, isDisposable, normalizeEmail, type NormalizedEmail } from './email';
import type { ProviderId } from './providers/types';
import { firstCodesAudit, newRecoveryCodeStatements } from './recovery-codes';
import { sessionStatements } from './session';
import { requireSealer, unavailable, type Svc } from './svc';
import { auditStatement, auditStatementForUsername } from '../db/audit';
import { accountHasEmail, guardFailure } from '../db/guard';
import { COOKIE, clearCookie } from '../web/cookies';

/** A provider identity that waits for a verified mailbox: carried sealed in the link of a provider sign-up whose address was not vouched for. */
export interface PendingIdentity {
  provider: ProviderId;
  subject: string;
}

interface LinkPayload {
  /** The address as given. */
  a: string;
  /** The provider identity to link when the account is created. */
  p?: PendingIdentity;
  /** For a sign-in link made by a provider sign-up that found an existing account: which provider to say "connect it from your account" about. */
  hint?: ProviderId;
}

export type LinkRequestInput = {
  rawEmail: string;
  /** Present for a sign-up (an email sign-up, or a provider sign-up that needs a mailbox). */
  username?: string;
  pending?: PendingIdentity;
  ipKey: string | null;
};

export async function prepare(svc: Svc, rawEmail: string): Promise<{ n: NormalizedEmail; hash: string }> {
  const n = normalizeEmail(rawEmail, svc.settings);
  if (n === null) throw new ApiError(400, 'bad_request', 'That does not look like an email address.', { fields: ['email'] });
  const hash = await emailHash(svc.env.EMAIL_HMAC_KEY, n);
  if (hash === null) throw unavailable();
  return { n, hash };
}

/** The mailbox limits of 11.4: per hour and per day, counted for every request alike (an account or not). */
export async function mailboxLimits(svc: Svc, hash: string): Promise<void> {
  const s = svc.settings;
  const now = svc.now();
  await limitOrThrow(svc.db, `mailbox:${hash}:hour`, 3_600, s.get('rate.link_per_mailbox_per_hour'), now);
  await limitOrThrow(svc.db, `mailbox:${hash}:day`, 86_400, s.get('rate.link_per_mailbox_per_day'), now);
}

function linkUrl(svc: Svc, token: string, sealed: string): string {
  return `${svc.settings.get('site_origin')}/auth/link?t=${token}&p=${sealed}`;
}

/**
 * Asks for an email link. For a SIGN-UP (`username` given) the username rules are applied here (so the person learns at once, as the doc says
 * a username may be told) and the address is checked against the disposable list. The result is always the same: "check your mail".
 */
export async function requestLink(svc: Svc, input: LinkRequestInput): Promise<void> {
  const { n, hash } = await prepare(svc, input.rawEmail);
  const sealer = requireSealer(svc);
  const now = svc.now();
  let username: string | null = null;
  if (input.username !== undefined) {
    if (await isDisposable(svc.db, n.domain, svc.settings)) throw new ApiError(400, 'bad_request', 'That email provider cannot be used here.', { fields: ['email'] });
    const verdict = await checkSignupUsername(svc, input.username);
    if (!verdict.ok) throw new ApiError(400, 'invalid_name', usernameMessage(verdict.reason), { reason: verdict.reason });
    username = input.username;
  }
  await mailboxLimits(svc, hash);

  const existing = await accountByEmailHash(svc.db, hash);
  const active = existing !== null && existing.status === 'active';
  const token = randomCredential(svc.deps.random);
  const tokenHash = await credentialHash(token);
  const ttl = svc.settings.get('link_ttl_s');
  // A sign-up for an address that has an account becomes a SIGN-IN link for that account; a sign-in for an address with no account is mailed an
  // explanation with no link. Either way one login_links row and one mail row are written.
  const purpose = username !== null && !active ? 'signup' : 'login';
  const payload: LinkPayload = { a: n.address, ...(input.pending === undefined ? {} : { p: input.pending }) };
  if (purpose === 'login' && input.pending !== undefined) payload.hint = input.pending.provider;
  const sealed = await sealer.seal('link_payload', payload, tokenHash);
  const dummy = purpose === 'login' && !active;
  const statements = [
    svc.db
      .prepare('INSERT INTO login_links (token_hash, email_hash, purpose, username, expires_at, ip_hmac, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(tokenHash, hash, purpose, purpose === 'signup' ? username : null, now + ttl, input.ipKey, now),
    await outboxStatement(svc, {
      accountId: active ? existing.id : null,
      // a sign-in link goes to the address STORED on the account (the key of a mailbox ignores `+tag`; the mail must not follow a variant)
      to: active && purpose === 'login' && existing.email !== null ? existing.email : n.address,
      template: dummy ? 'link_no_account' : purpose === 'signup' ? (input.pending === undefined ? 'signup_link' : 'signup_link_provider') : 'login_link',
      data: dummy
        ? { signup_url: `${svc.settings.get('site_origin')}/signup` }
        : purpose === 'signup'
          ? { username: username as string, ...(input.pending === undefined ? {} : { provider: input.pending.provider }), link: linkUrl(svc, token, sealed), minutes: String(Math.ceil(ttl / 60)) }
          : { link: linkUrl(svc, token, sealed), minutes: String(Math.ceil(ttl / 60)) },
    }),
  ];
  await svc.db.batch(statements);
}

export function usernameMessage(reason: string): string {
  switch (reason) {
    case 'shape':
      return 'A username is 2 to 32 lower-case letters, digits and hyphens, and starts with a letter.';
    case 'taken':
    case 'tombstone':
    case 'lookalike_of_existing':
    case 'lookalike_of_reserved':
    case 'reserved_word':
      return 'That username is not available. Choose another.';
    default:
      return 'That username cannot be used.';
  }
}

export type ConsumeResult =
  | { ok: true; kind: 'created'; username: string; accountId: number; cookies: string[]; hint: null; /** Shown once, on the page of this answer. */ recoveryCodes: string[]; /** The CSRF value of the new session, for the forms of that page. */ csrf: string }
  | { ok: true; kind: 'signed_in'; username: string; accountId: number; cookies: string[]; hint: ProviderId | null }
  | { ok: false; reason: 'invalid_link' | 'username_unavailable' | 'bad_payload' | 'account_unavailable' };

async function verifiedLinkEmail(svc: Svc, payload: LinkPayload | null, expectedHash: string): Promise<NormalizedEmail | null> {
  if (payload === null || typeof payload.a !== 'string') return null;
  const email = normalizeEmail(payload.a, svc.settings);
  const hash = email === null ? null : await emailHash(svc.env.EMAIL_HMAC_KEY, email);
  return hash !== null && constantTimeEqual(hash, expectedHash) ? email : null;
}

/** Uses a link: claims it with one conditional UPDATE (a second click finds it used), then creates the account or signs in. */
export async function consumeLink(svc: Svc, token: string, sealedPayload: string, browserPending: PendingIdentity | null = null): Promise<ConsumeResult> {
  const sealer = requireSealer(svc);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return { ok: false, reason: 'invalid_link' };
  const tokenHash = await credentialHash(token);
  const now = svc.now();
  const row = await svc.db
    .prepare('UPDATE login_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING purpose, username, email_hash')
    .bind(now, tokenHash, now)
    .first<{ purpose: string; username: string | null; email_hash: string }>();
  if (row === null) return { ok: false, reason: 'invalid_link' };
  const payload = await sealer.open<LinkPayload>('link_payload', sealedPayload, tokenHash);
  const hash = row.email_hash;
  const n = await verifiedLinkEmail(svc, payload, hash);
  if (payload === null || n === null) return { ok: false, reason: 'bad_payload' };

  const existing = await accountByEmailHash(svc.db, hash);
  if (row.purpose === 'signup' && row.username !== null && (existing === null || existing.status === 'deleted')) {
    const verdict = await checkSignupUsername(svc, row.username);
    if (!verdict.ok) return { ok: false, reason: 'username_unavailable' };
    // the provider identity is connected only if THIS browser started it (it holds the matching sealed pending cookie): a link mailed to someone else
    // for an identity the attacker brought must not hand that identity a way into the new account
    const linkedPending = payload.p !== undefined && browserPending !== null && browserPending.provider === payload.p.provider && browserPending.subject === payload.p.subject ? payload.p : null;
    const session = await sessionStatements(svc, { username: row.username });
    const codes = await newRecoveryCodeStatements(svc, { username: row.username });
    const statements = [
      ...createAccountStatements(svc, {
        username: row.username,
        skeleton: verdict.skeleton,
        similarTo: verdict.similarTo,
        address: n.address,
        emailHash: hash,
        ...(linkedPending === null ? {} : { identity: { provider: linkedPending.provider, subject: linkedPending.subject, email: null, emailHash: null } }),
        how: linkedPending === null ? 'email_link' : 'provider_link',
      }),
      ...codes.statements,
      firstCodesAudit(svc, row.username),
      ...session.statements,
      auditStatementForUsername(svc.db, { at: now, action: 'signin.link', target: `account:${row.username}`, detail: { how: 'signup' } }, row.username),
    ];
    try {
      await svc.db.batch(statements);
    } catch {
      // the one race that can happen: another sign-up took the username or the mailbox between the check and the insert
      return { ok: false, reason: 'username_unavailable' };
    }
    const acct = await accountByEmailHash(svc.db, hash);
    return { ok: true, kind: 'created', username: row.username, accountId: (acct as { id: number }).id, cookies: [...session.cookies, clearCookie(COOKIE.pending)], hint: null, recoveryCodes: codes.codes, csrf: session.csrf };
  }
  // a sign-in (or a sign-up for a mailbox that already has an account: the link signs into that account)
  if (existing === null || existing.status !== 'active') return { ok: false, reason: 'account_unavailable' };
  const session = await sessionStatements(svc, existing.id);
  try {
    // the session is made only if the account still has this address (a recovery may have replaced it at this moment)
    await svc.db.batch([accountHasEmail(svc.db, existing.id, hash), ...session.statements, auditStatement(svc.db, { at: now, actorKind: 'account', actorId: existing.id, action: 'signin.link', target: `account:${existing.id}`, detail: { how: 'login' } })]);
  } catch (e) {
    if (guardFailure(e) === 'credential') return { ok: false, reason: 'account_unavailable' };
    throw e;
  }
  return { ok: true, kind: 'signed_in', username: existing.username, accountId: existing.id, cookies: session.cookies, hint: payload.hint ?? null };
}

/** What a link would do, for the page before the button: who it signs up or signs in. Reads, never uses the link. Null when it is not usable. */
export async function previewLink(svc: Svc, token: string, sealedPayload: string): Promise<{ kind: 'signup' | 'login'; username: string; address: string } | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || svc.sealer === null) return null;
  const tokenHash = await credentialHash(token);
  const row = await svc.db
    .prepare('SELECT purpose, username, email_hash FROM login_links WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
    .bind(tokenHash, svc.now())
    .first<{ purpose: string; username: string | null; email_hash: string }>();
  if (row === null) return null;
  const payload = await svc.sealer.open<LinkPayload>('link_payload', sealedPayload, tokenHash);
  const email = await verifiedLinkEmail(svc, payload, row.email_hash);
  if (email === null) return null;
  const existing = await accountByEmailHash(svc.db, row.email_hash);
  if (row.purpose === 'signup' && row.username !== null && (existing === null || existing.status === 'deleted')) {
    return { kind: 'signup', username: row.username, address: email.address };
  }
  if (existing?.status !== 'active') return null;
  return { kind: 'login', username: existing.username, address: existing.email ?? email.address };
}
