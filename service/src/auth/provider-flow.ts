// The provider flow (architecture 10.3), ONE piece of code for all five providers.
//
//  start     `state`, `nonce` and the PKCE verifier are random 256-bit values, SEALED (AES-GCM under a subkey of SEAL_KEY) into the `__Host-oauth`
//            cookie (HttpOnly, Secure, `oauth_state_ttl_s`, deleted on first use); NOTHING is written to D1. SameSite=Lax, except for Apple, whose
//            callback is a cross-site POST (a reasoned exception for a cookie that holds nothing but the sealed state). `purpose=link` needs a valid
//            session with a recent sign-in, and binds the account id into the sealed state.
//  callback  a missing, expired, tampered or mismatching `state` is refused; the hash of `state` goes into `oauth_used`, so a callback is accepted ONCE;
//            the code is exchanged, the ID token or user data validated, EVERY TOKEN DROPPED, and one of the four outcomes follows (src/auth/outcome.ts).
//  Apple     its POST arrives without the Lax session cookie, so the callback validates, hands the result over sealed (`__Host-oauthres`, a couple of
//            minutes) and redirects to a same-site GET that sees the session.
//  sign-up   the identity waits in a sealed `__Host-pending` cookie (not in D1) between the callback and the username form or the emailed link.
import { constantTimeEqual } from '../crypto/hash';
import { auditStatement, auditStatementForUsername } from '../db/audit';
import { accountHasEmail, guardFailure, identityLinked, sessionStillThere } from '../db/guard';
import { noticeStatements } from '../notices/notify';
import { accountByEmailHash, createAccountStatements } from './accounts';
import { isoDate } from './dates';
import { credentialHash, randomCredential } from './credentials';
import { emailHash, normalizeEmail } from './email';
import { decideOutcome, type Outcome, type RefuseReason } from './outcome';
import { firstCodesAudit, newRecoveryCodeStatements } from './recovery-codes';
import { redirectUri } from './providers';
import { ProviderError, type IdentityProvider, type OAuthStart, type ProviderId, type ProviderIdentity } from './providers/types';
import { readSession, sessionStatements } from './session';
import { requireSealer, type Svc } from './svc';
import { COOKIE, clearCookie, readCookie, setCookie } from '../web/cookies';

interface SealedStart {
  p: ProviderId;
  s: string;
  n: string;
  v: string;
  u: 'signin' | 'link';
  a: number | null;
  x: number;
}

export interface PendingIdentity {
  provider: ProviderId;
  subject: string;
  /** The provider-VERIFIED, non-relay address: becomes the account's verified email when the form is submitted. */
  verifiedEmail: string | null;
  /** An address the provider gave without vouching for it (or Apple's unsigned `user` field): only a prefill for the form's address field. */
  hintEmail: string | null;
  exp: number;
}

export type FlowFail =
  | 'no_state' // no, expired or unreadable state cookie
  | 'state_mismatch'
  | 'replayed'
  | 'provider_error'
  | 'code_rejected'
  | 'token_invalid'
  | 'provider_unavailable'
  | RefuseReason;

export type FlowResult = { ok: true; to: string; cookies: string[] } | { ok: false; fail: FlowFail; detail: string; cookies: string[] };

const fail = (f: FlowFail, detail: string, cookies: string[] = []): FlowResult => ({ ok: false, fail: f, detail, cookies });

// ---- start ---------------------------------------------------------------------------------------------------------------------------------

export async function startProvider(svc: Svc, request: Request, provider: IdentityProvider, purpose: 'signin' | 'link'): Promise<FlowResult & { redirect?: string }> {
  let accountId: number | null = null;
  if (purpose === 'link') {
    const session = await readSession(svc, request);
    if (session === null) return fail('session_required', 'start');
    if (!session.fresh) return fail('step_up_required', 'start');
    accountId = session.accountId;
  }
  const r = svc.deps.random;
  const now = svc.now();
  const ttl = svc.settings.get('oauth_state_ttl_s');
  const start: OAuthStart = {
    state: randomCredential(r),
    nonce: randomCredential(r),
    verifier: randomCredential(r),
    redirectUri: redirectUri(svc.settings, provider.id),
  };
  const sealed = await requireSealer(svc).seal('oauth_state', { p: provider.id, s: start.state, n: start.nonce, v: start.verifier, u: purpose, a: accountId, x: now + ttl } satisfies SealedStart, COOKIE.oauth);
  const location = await provider.authorizationUrl(start);
  return { ok: true, to: location, cookies: [setCookie(COOKIE.oauth, sealed, { maxAgeS: ttl, sameSite: provider.crossSiteCallback ? 'None' : 'Lax' })] };
}

// ---- callback ------------------------------------------------------------------------------------------------------------------------------

/** The state cookie is deleted on first use, whatever happens next. */
function clearOauth(provider: IdentityProvider): string {
  return clearCookie(COOKIE.oauth, provider.crossSiteCallback ? 'None' : 'Lax');
}

export async function handleCallback(svc: Svc, request: Request, provider: IdentityProvider): Promise<FlowResult> {
  const cookies = [clearOauth(provider)];
  const raw = readCookie(request, COOKIE.oauth, 4096);
  const sealed = raw === null ? null : await requireSealer(svc).open<SealedStart>('oauth_state', raw, COOKIE.oauth);
  const now = svc.now();
  if (sealed === null || sealed.p !== provider.id || typeof sealed.x !== 'number' || sealed.x <= now) return fail('no_state', 'cookie', cookies);
  const params = await provider.readCallback(request);
  if (params.state === null || !constantTimeEqual(params.state, sealed.s)) return fail('state_mismatch', 'state', cookies);
  // the callback is accepted ONCE: the hash of `state` is remembered until it expires
  const first = await svc.db
    .prepare('INSERT INTO oauth_used (state_hash, expires_at) VALUES (?, ?) ON CONFLICT (state_hash) DO NOTHING RETURNING id')
    .bind(await credentialHash(sealed.s), now + svc.settings.get('oauth_state_ttl_s'))
    .first();
  if (first === null) return fail('replayed', 'oauth_used', cookies);
  const start: OAuthStart = { state: sealed.s, nonce: sealed.n, verifier: sealed.v, redirectUri: redirectUri(svc.settings, provider.id) };
  let identity: ProviderIdentity;
  try {
    identity = await provider.complete(params, start);
  } catch (e) {
    if (e instanceof ProviderError) return fail(e.failure, e.detail, cookies);
    throw e;
  }
  const ctx = { purpose: sealed.u, accountId: sealed.a };
  if (provider.crossSiteCallback) {
    // Apple: the session cookie did not come with a cross-site POST. Hand the validated identity over, sealed, to a same-site GET.
    const handover = await requireSealer(svc).seal('oauth_result', { identity, ...ctx, hint: params.userEmail, x: now + svc.settings.get('signin.result_ttl_s') }, COOKIE.oauthResult);
    cookies.push(setCookie(COOKIE.oauthResult, handover, { maxAgeS: svc.settings.get('signin.result_ttl_s') }));
    return { ok: true, to: `/auth/${provider.id}/continue`, cookies };
  }
  const r = await finishIdentity(svc, request, identity, ctx, null);
  return { ...r, cookies: [...cookies, ...r.cookies] };
}

/** The same-site GET that finishes an Apple callback: it reads the sealed hand-over, deletes it, and runs the outcome with the session in hand. */
export async function continueAfterCallback(svc: Svc, request: Request, id: ProviderId): Promise<FlowResult> {
  const cookies = [clearCookie(COOKIE.oauthResult)];
  const raw = readCookie(request, COOKIE.oauthResult, 4096);
  const data =
    raw === null
      ? null
      : await requireSealer(svc).open<{ identity: ProviderIdentity; purpose: 'signin' | 'link'; accountId: number | null; hint: string | null; x: number }>('oauth_result', raw, COOKIE.oauthResult);
  if (data === null || data.x <= svc.now() || data.identity.provider !== id) return fail('no_state', 'handover', cookies);
  // the hand-over is used ONCE: the browser deletes the cookie, and the server remembers its hash too
  const used = await svc.db
    .prepare('INSERT INTO oauth_used (state_hash, expires_at) VALUES (?, ?) ON CONFLICT (state_hash) DO NOTHING RETURNING id')
    .bind(await credentialHash(raw as string), svc.now() + svc.settings.get('signin.result_ttl_s'))
    .first();
  if (used === null) return fail('replayed', 'handover', cookies);
  const r = await finishIdentity(svc, request, data.identity, { purpose: data.purpose, accountId: data.accountId }, data.hint);
  return { ...r, cookies: [...cookies, ...r.cookies] };
}

// ---- the outcome -----------------------------------------------------------------------------------------------------------------------------

function linkByEmailSetting(svc: Svc, id: ProviderId): boolean {
  switch (id) {
    case 'github':
      return svc.settings.get('signin.link_by_verified_email.github');
    case 'gitlab':
      return svc.settings.get('signin.link_by_verified_email.gitlab');
    case 'google':
      return svc.settings.get('signin.link_by_verified_email.google');
    case 'microsoft':
      return svc.settings.get('signin.link_by_verified_email.microsoft');
    case 'apple':
      return false; // not a setting: Apple can never link by email (10.4)
  }
}

const today = (now: number): string => isoDate(now);

export async function finishIdentity(
  svc: Svc,
  request: Request,
  identity: ProviderIdentity,
  ctx: { purpose: 'signin' | 'link'; accountId: number | null },
  userHint: string | null,
): Promise<FlowResult> {
  const now = svc.now();
  const session = await readSession(svc, request);
  const linked = await svc.db
    .prepare('SELECT i.id AS id, i.account_id AS account_id, a.status AS status FROM provider_identities i JOIN accounts a ON a.id = i.account_id WHERE i.provider = ? AND i.subject = ?')
    .bind(identity.provider, identity.subject)
    .first<{ id: number; account_id: number; status: string }>();

  // the address, only if the provider vouches for it and it is not a relay: hashed, then looked up (never compared in the clear)
  const norm = identity.email !== undefined && identity.emailVerified && !identity.emailIsRelay ? normalizeEmail(identity.email, svc.settings) : null;
  const hash = norm === null ? null : await emailHash(svc.env.EMAIL_HMAC_KEY, norm);
  const found = hash === null ? null : await accountByEmailHash(svc.db, hash);
  // link by email only when the provider's address IS the account's address (ignoring case): the mailbox key ignores `+tag`, and a variant the
  // provider vouched for is not necessarily the owner's mailbox
  const emailAcct = found !== null && norm !== null && found.email !== null && found.email.toLowerCase() === norm.address.toLowerCase() ? found : null;
  const hasProvider = async (accountId: number): Promise<boolean> =>
    (await svc.db.prepare('SELECT 1 AS x FROM provider_identities WHERE account_id = ? AND provider = ?').bind(accountId, identity.provider).first()) !== null;

  const outcome: Outcome = decideOutcome({
    provider: identity.provider,
    purpose: ctx.purpose,
    hasEmail: norm !== null,
    emailVerified: identity.emailVerified,
    emailIsRelay: identity.emailIsRelay,
    linked: linked === null ? null : { accountId: linked.account_id, status: linked.status },
    sealedAccountId: ctx.accountId,
    session: session === null ? null : { accountId: session.accountId, fresh: session.fresh },
    emailAccount: emailAcct === null ? null : { accountId: emailAcct.id, status: emailAcct.status, hasProviderIdentity: await hasProvider(emailAcct.id) },
    linkByEmailSetting: linkByEmailSetting(svc, identity.provider),
    sessionAccountHasProvider: session === null ? false : await hasProvider(session.accountId),
  });

  switch (outcome.kind) {
    case 'refuse':
      return fail(outcome.reason, 'outcome');
    case 'signin': {
      const s = await sessionStatements(svc, outcome.accountId);
      const refresh =
        norm !== null && hash !== null
          ? [svc.db.prepare('UPDATE provider_identities SET last_used_at = ?, email = ?, email_hash = ? WHERE provider = ? AND subject = ?').bind(now, norm.address, hash, identity.provider, identity.subject)]
          : [svc.db.prepare('UPDATE provider_identities SET last_used_at = ? WHERE provider = ? AND subject = ?').bind(now, identity.provider, identity.subject)];
      try {
        // only while the identity is still linked to the account (a recovery deletes identities)
        await svc.db.batch([identityLinked(svc.db, outcome.accountId, identity.provider, identity.subject), ...s.statements, ...refresh, auditStatement(svc.db, { at: now, actorKind: 'account', actorId: outcome.accountId, action: 'signin.provider', target: `account:${outcome.accountId}`, detail: { provider: identity.provider } })]);
      } catch (e) {
        if (guardFailure(e) === 'credential') return fail('identity_in_use', 'revoked');
        throw e;
      }
      return { ok: true, to: '/account', cookies: s.cookies };
    }
    case 'link':
    case 'link_by_email': {
      const how = outcome.kind === 'link' ? 'signed_in' : 'verified_email';
      const notice = await noticeStatements(svc, {
        accountId: outcome.accountId,
        kind: 'signin_method_added',
        subjectKey: identity.provider,
        stateKey: String(now),
        fields: { method: how === 'signed_in' ? providerLabel(identity.provider) : `${providerLabel(identity.provider)} (linked by its verified email)`, date: today(now), signin_url: `${svc.settings.get('site_origin')}/signin` },
      });
      const stmts: D1PreparedStatement[] = [
        // the act is written only while what allowed it still holds: the signed-in session (a link), or the address the identity matched (a link by email)
        outcome.kind === 'link' && session !== null ? sessionStillThere(svc.db, session) : accountHasEmail(svc.db, outcome.accountId, hash ?? ''),
        svc.db
          .prepare('INSERT INTO provider_identities (account_id, provider, subject, email, email_hash, linked_at, last_used_at, linked_how) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .bind(outcome.accountId, identity.provider, identity.subject, norm?.address ?? null, hash, now, now, how),
        auditStatement(svc.db, { at: now, actorKind: 'account', actorId: outcome.accountId, action: 'method.linked', target: `account:${outcome.accountId}`, detail: { provider: identity.provider, how } }),
        ...notice.statements,
      ];
      let cookies: string[] = [];
      if (outcome.kind === 'link_by_email') {
        const s = await sessionStatements(svc, outcome.accountId);
        stmts.push(...s.statements, auditStatement(svc.db, { at: now, actorKind: 'account', actorId: outcome.accountId, action: 'signin.provider', target: `account:${outcome.accountId}`, detail: { provider: identity.provider, how: 'verified_email' } }));
        cookies = s.cookies;
      }
      try {
        await svc.db.batch(stmts);
      } catch (e) {
        if (guardFailure(e) !== null) return fail('step_up_required', 'revoked');
        // the one race: another callback linked the same identity first
        return fail('identity_in_use', 'race');
      }
      return { ok: true, to: '/account', cookies };
    }
    case 'signup': {
      const sealer = requireSealer(svc);
      // Apple sends the address on the first authorisation only: if a pending identity for the SAME pair is still waiting (an abandoned form),
      // keep the address it had (10.6), do not lose it to this second callback that has none
      const prev = await readPending(svc, request);
      const same = prev !== null && prev.provider === identity.provider && prev.subject === identity.subject;
      const verified = norm !== null ? norm.address : same ? prev.verifiedEmail : null;
      // a relay address is kept NOWHERE, not even as a prefill (10.6): neither the token's nor the unsigned `user` field's
      const notRelay = (x: string | null | undefined): string | null => (x === null || x === undefined || identity.emailIsRelay || x.toLowerCase().endsWith('@privaterelay.appleid.com') ? null : x);
      const hint = notRelay(userHint) ?? (same ? prev.hintEmail : null) ?? (norm === null ? notRelay(identity.email) : null);
      const ttl = svc.settings.get('signin.pending_ttl_s');
      const pending: PendingIdentity = { provider: identity.provider, subject: identity.subject, verifiedEmail: verified, hintEmail: hint, exp: now + ttl };
      const sealed = await sealer.seal('pending_identity', pending, COOKIE.pending);
      return { ok: true, to: '/auth/signup/provider', cookies: [setCookie(COOKIE.pending, sealed, { maxAgeS: ttl })] };
    }
  }
}

export function providerLabel(id: ProviderId): string {
  return { github: 'GitHub', gitlab: 'GitLab', google: 'Google', apple: 'Apple', microsoft: 'Microsoft' }[id];
}

export async function readPending(svc: Svc, request: Request): Promise<PendingIdentity | null> {
  const raw = readCookie(request, COOKIE.pending, 4096);
  if (raw === null || svc.sealer === null) return null;
  const p = await svc.sealer.open<PendingIdentity>('pending_identity', raw, COOKIE.pending);
  return p !== null && typeof p.exp === 'number' && p.exp > svc.now() ? p : null;
}

/** Makes the account of a provider sign-up whose address the provider vouched for. The caller has already checked the username, the human and the limits. Null when it cannot be made. */
export async function createVerifiedProviderAccount(
  svc: Svc,
  pending: PendingIdentity,
  username: string,
  skeleton: string,
  similarTo: string | null,
): Promise<{ cookies: string[]; /** Shown once. */ recoveryCodes: string[]; csrf: string } | null> {
  const norm = pending.verifiedEmail === null ? null : normalizeEmail(pending.verifiedEmail, svc.settings);
  const hash = norm === null ? null : await emailHash(svc.env.EMAIL_HMAC_KEY, norm);
  if (norm === null || hash === null) return null;
  const now = svc.now();
  const s = await sessionStatements(svc, { username });
  const codes = await newRecoveryCodeStatements(svc, { username });
  const statements = [
    ...createAccountStatements(svc, { username, skeleton, similarTo, address: norm.address, emailHash: hash, identity: { provider: pending.provider, subject: pending.subject, email: norm.address, emailHash: hash }, how: 'provider_form' }),
    ...codes.statements,
    firstCodesAudit(svc, username),
    ...s.statements,
    auditStatementForUsername(svc.db, { at: now, action: 'signin.provider', target: `account:${username}`, detail: { provider: pending.provider, how: 'signup' } }, username),
  ];
  try {
    await svc.db.batch(statements);
  } catch {
    return null;
  }
  return { cookies: [...s.cookies, clearCookie(COOKIE.pending)], recoveryCodes: codes.codes, csrf: s.csrf };
}
