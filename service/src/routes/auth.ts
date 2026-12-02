// The website routes of sign-up and sign-in (architecture 7 "Website routes", 10.3): server-rendered HTML with no framework, a CSP with a nonce.
// Stage 9 draws the real site; these are the forms and one-line answers the flows need. Every route is DECLARED in `ACCOUNT_ROUTES`
// (src/routes/guard.ts enforces the declaration): who may call it, its CSRF mode and its limits.
import { clientIp } from '../abuse/rate';
import { accountByEmailHash, checkSignupUsername, deleteAccountStatements, methodState } from '../auth/accounts';
import { isoDate } from '../auth/dates';
import { decideDevice, previewDevice } from '../auth/device';
import { emailHash, isDisposable, normalizeEmail } from '../auth/email';
import { consumeLink, previewLink, requestLink, usernameMessage } from '../auth/links';
import { mayRemove } from '../auth/methods';
import { setNotifyOff, turnOffableKinds } from '../auth/preferences';
import { allProviderStatuses, providerFor } from '../auth/providers';
import { isProviderId, PROVIDER_IDS, type ProviderId } from '../auth/providers/types';
import { continueAfterCallback, createVerifiedProviderAccount, handleCallback, providerLabel, readPending, startProvider, type FlowFail, type FlowResult } from '../auth/provider-flow';
import { revokeAllSessions, revokeSession, signOutCookies } from '../auth/session';
import { unavailable } from '../auth/svc';
import { auditStatement } from '../db/audit';
import { guardFailure, sessionStillThere } from '../db/guard';
import { ApiError } from '../errors';
import { noticeStatements } from '../notices/notify';
import { kickMail } from '../mail/outbox';
import { csrfField, esc, turnstileWidget } from '../web/html';
import type { RateRule, Req, RouteSpec } from './guard';
import { emailSection } from './account-email';
import { recoverySection } from './account-recovery';
import { passkeySections, recoveryCodesPage } from './passkeys';
import { html, redirect, str } from './respond';

const HOUR = 3_600;
const DAY = 86_400;

export const SIGN_IN_FAILED = 'That sign-in could not be completed. Start again from the sign-in page.';

/** The human check, in ONE place. A failure is the API's error, `unavailable` fails closed. */
async function human(r: Req, purpose: 'signup' | 'login_link'): Promise<void> {
  const res = await r.svc.deps.human.requireHuman(r.replay(), purpose, { ip: clientIp(r.request) });
  if (res.ok) return;
  if (res.reason === 'unavailable') throw new ApiError(503, 'human_check_unavailable', 'The check that you are a person could not run. Try again.', {}, { 'retry-after': '30' });
  throw new ApiError(403, 'human_check_failed', 'The check that you are a person failed. Try again.', { reason: res.reason });
}

const checkYourMail = (r: Req, cookies: string[] = []): Response =>
  html(r, 'Check your mail', '<p>If that address can be used, a link is on its way. It works once and expires in minutes. It may take a minute to arrive.</p>', 200, cookies);

// ---- sign-up and sign-in by email link -------------------------------------------------------------------------------------------------------

function signupForm(r: Req, opts: { action: string; username?: string; email?: string; askEmail: boolean; note?: string; error?: string }): Response {
  const c = r.csrf();
  const body =
    (opts.error === undefined ? '' : `<p class="err">${esc(opts.error)}</p>`) +
    (registryNavigationEnabled(r) ? '<p class="note"><a href="/privacy">Privacy notice</a></p>' : '') +
    `<form method="post" action="${esc(opts.action)}">${csrfField(c.value)}` +
    `<label for="username">Username</label><input id="username" name="username" value="${esc(opts.username ?? '')}" autocomplete="username" required minlength="2" maxlength="32" pattern="[a-z][a-z0-9\\-]{1,31}">` +
    (opts.askEmail ? `<label for="email">Email address</label><input id="email" name="email" type="email" value="${esc(opts.email ?? '')}" autocomplete="email" required maxlength="254">` : '') +
    turnstileWidget(r.nonce, r.svc.settings.get('turnstile.site_key'), 'signup') +
    `<button type="submit">Create account</button></form>` +
    `<p class="note">${esc(opts.note ?? 'The account exists only after you open the link we mail you. Usernames are public and are never reissued. What is published in the index cannot be erased.')}</p>`;
  return html(r, 'Sign up', body, 200, c.cookie === null ? [] : [c.cookie]);
}

const signupGet: RouteSpec = {
  method: 'GET', pattern: '/signup', kind: 'page', auth: 'none', stateChanging: false, csrf: 'none', rate: [], rateWhyNot: 'a read of a static form',
  handler: async (r) => signupForm(r, { action: '/signup', askEmail: true }),
};

const SIGNUP_RATES: RateRule[] = [
  { setting: 'rate.signup_per_ip_per_day', per: 'ip', windowS: DAY, bucket: 'signup' },
  { setting: 'rate.signin_link_per_ip_per_hour', per: 'ip', windowS: HOUR, bucket: 'link' },
];

const signupPost: RouteSpec = {
  method: 'POST', pattern: '/signup', kind: 'page', auth: 'none', stateChanging: true, csrf: 'anon', rate: SIGNUP_RATES, bodyMax: 'body_max.verification',
  handler: async (r) => {
    await human(r, 'signup');
    try {
      await requestLink(r.svc, { rawEmail: str(r.body.email, 300), username: str(r.body.username, 64), ipKey: r.ipKey });
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'invalid_name' || (e.code === 'bad_request' && e.status === 400))) {
        return signupForm(r, { action: '/signup', username: str(r.body.username, 64), email: str(r.body.email, 300), askEmail: true, error: e.code === 'invalid_name' ? usernameMessage(String(e.extra.reason)) : e.message });
      }
      throw e;
    }
    r.executionContext.waitUntil(kickMail(r.svc));
    return checkYourMail(r);
  },
};

const signinGet: RouteSpec = {
  method: 'GET', pattern: '/signin', kind: 'page', auth: 'none', stateChanging: false, csrf: 'none', rate: [], rateWhyNot: 'a read of a static form',
  handler: async (r) => {
    const c = r.csrf();
    const statuses = allProviderStatuses(r.svc.env, r.svc.settings);
    const buttons = PROVIDER_IDS.filter((p) => statuses[p] === 'on')
      .map((p) => `<a class="provider-button" href="/auth/${p}/start?purpose=signin">Sign in with ${esc(providerLabel(p))}</a>`)
      .join('');
    const body =
      `<form class="signin-form" method="post" action="/auth/passkey/options">${csrfField(c.value)}<button type="submit">Sign in with a passkey</button></form>` +
      '<div class="divider">or</div>' +
      `<form class="signin-form" method="post" action="/signin">${csrfField(c.value)}<label for="email">Email address</label><input id="email" name="email" type="email" required maxlength="254" autocomplete="email">` +
      `${turnstileWidget(r.nonce, r.svc.settings.get('turnstile.site_key'), 'login_link')}<button class="secondary" type="submit">Email me a sign-in link</button></form>` +
      (buttons === '' ? '' : `<div class="providers">${buttons}</div>`) +
      '<div class="signin-alternatives"><p><a href="/signup">Create an account</a></p><p><a href="/signin/recovery">Use a recovery code</a></p></div>';
    return html(r, 'Sign in', body, 200, c.cookie === null ? [] : [c.cookie]);
  },
};

const signinPost: RouteSpec = {
  method: 'POST', pattern: '/signin', kind: 'page', auth: 'none', stateChanging: true, csrf: 'anon',
  rate: [{ setting: 'rate.signin_link_per_ip_per_hour', per: 'ip', windowS: HOUR, bucket: 'link' }], bodyMax: 'body_max.verification',
  handler: async (r) => {
    await human(r, 'login_link');
    await requestLink(r.svc, { rawEmail: str(r.body.email, 300), ipKey: r.ipKey });
    r.executionContext.waitUntil(kickMail(r.svc));
    return checkYourMail(r);
  },
};

const linkGet: RouteSpec = {
  // A mail scanner that opens the link must not use it up: the GET only shows a button; the POST uses the token.
  method: 'GET', pattern: '/auth/link', kind: 'page', auth: 'none', stateChanging: false, csrf: 'none',
  rate: [{ setting: 'rate.link_confirm_per_ip_per_hour', per: 'ip', windowS: HOUR, bucket: 'link_preview' }],
  handler: async (r) => {
    const t = r.url.searchParams.get('t') ?? '';
    const p = r.url.searchParams.get('p') ?? '';
    const c = r.csrf();
    if (!/^[A-Za-z0-9_-]{43}$/.test(t) || p.length === 0 || p.length > 4000) return html(r, 'Link', '<p class="err">This link is not valid.</p>', 400);
    // say WHOSE link it is before the button: a link an attacker mailed to someone must not sign them in to the attacker's account unnoticed
    const preview = await previewLink(r.svc, t, p);
    if (preview === null) return html(r, 'Link', '<p class="err">This link has expired or was already used. Ask for a new one.</p>', 410);
    const what = preview.kind === 'signup'
      ? `Create the account <strong>${esc(preview.username)}</strong> for ${esc(preview.address)}.`
      : `Sign in to the existing account <strong>${esc(preview.username)}</strong> for ${esc(preview.address)}.`;
    const action = preview.kind === 'signup' ? 'Create account' : 'Sign in';
    const body = `<form method="post" action="/auth/link">${csrfField(c.value)}<input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="p" value="${esc(p)}"><p>${what}</p><p class="note">If you did not ask for this, close this page.</p><button type="submit">${action}</button></form>`;
    return html(r, 'Finish signing in', body, 200, c.cookie === null ? [] : [c.cookie]);
  },
};

const linkPost: RouteSpec = {
  method: 'POST', pattern: '/auth/link', kind: 'page', auth: 'none', stateChanging: true, csrf: 'anon',
  rate: [{ setting: 'rate.link_confirm_per_ip_per_hour', per: 'ip', windowS: HOUR }], bodyMax: 'body_max.verification',
  handler: async (r) => {
    const res = await consumeLink(r.svc, str(r.body.t, 64), str(r.body.p, 4000), await readPending(r.svc, r.request));
    if (!res.ok) {
      const msg =
        res.reason === 'username_unavailable'
          ? 'That username was taken while the link was waiting. Start again with another username.'
          : res.reason === 'invalid_link'
            ? 'This link has expired or was already used. Ask for a new one.'
            : SIGN_IN_FAILED;
      return html(r, 'Link', `<p class="err">${esc(msg)}</p><p><a href="/signin">Sign in</a></p>`, res.reason === 'invalid_link' ? 410 : 400);
    }
    // a new account: its recovery codes are shown now, once (10: "the link page asks for a passkey and shows ten recovery codes once")
    if (res.kind === 'created') return recoveryCodesPage(r, res.recoveryCodes, res.csrf, { title: 'Your account is ready', intro: `The account ${res.username} was created and you are signed in.`, cookies: res.cookies });
    return redirect(res.hint === null ? '/account' : `/account?connect=${res.hint}`, res.cookies);
  },
};

// ---- the account ---------------------------------------------------------------------------------------------------------------------------

function registryNavigationEnabled(r: Req): boolean {
  const env = r.svc.env;
  return env.ACCOUNT_ONLY !== 'true' && !(env.ENVIRONMENT === 'staging' && env.STAGING_SIGNIN_ONLY === 'true');
}

const accountGet: RouteSpec = {
  method: 'GET', pattern: '/account', kind: 'page', auth: 'session', stateChanging: false, csrf: 'none', rate: [], rateWhyNot: 'one indexed read of the signed-in account',
  handler: async (r) => {
    const svc = r.svc;
    const session = r.session as NonNullable<Req['session']>;
    const c = r.csrf();
    const st = await methodState(svc, session.accountId);
    const identities = await svc.db.prepare('SELECT provider, email FROM provider_identities WHERE account_id = ? ORDER BY provider').bind(session.accountId).all<{ provider: ProviderId; email: string | null }>();
    const statuses = allProviderStatuses(svc.env, svc.settings);
    const linked = new Set(identities.results.map((i) => i.provider));
    const signinOnly = svc.env.ENVIRONMENT === 'staging' && svc.env.STAGING_SIGNIN_ONLY === 'true';
    const acct = await svc.db.prepare('SELECT bounced_at FROM accounts WHERE id = ?').bind(session.accountId).first<{ bounced_at: number | null }>();
    const methods = identities.results
      .map(
        (i) =>
          `<li>${esc(providerLabel(i.provider))}${i.email === null ? '' : ` (${esc(i.email)})`} <form method="post" action="/account/methods/unlink" class="inline-form">${csrfField(c.value)}<input type="hidden" name="provider" value="${i.provider}"><button class="secondary">Disconnect</button></form></li>`,
      )
      .join('');
    const connect = PROVIDER_IDS.filter((p) => statuses[p] === 'on' && !linked.has(p))
      .map((p) => `<form method="post" action="/auth/${p}/start" class="inline-form">${csrfField(c.value)}<input type="hidden" name="purpose" value="link"><button class="secondary">Connect ${esc(providerLabel(p))}</button></form>`)
      .join('');
    const body =
      `<p>Signed in as <strong>${esc(session.username)}</strong>.</p>` +
      (registryNavigationEnabled(r) ? '<nav aria-label="Registry"><p><a href="/account/seeds">Your seeds</a> · <a href="/submit">Submit a seed</a> · <a href="/seeds">Browse</a></p><p><a href="/account/tokens">API tokens</a> · <a href="/account/notices">Notice preferences</a></p></nav>' : '') +
      (acct?.bounced_at != null ? '<p class="err">Mail to your address bounced. Add a working address so you get safety notices.</p>' : '') +
      `<h2>Sign-in methods</h2><ul class="settings-list" role="list"><li>Email link${st.emailVerified ? '' : ' (no verified address)'}</li>${methods}</ul>${connect}` +
      (await passkeySections(r, c.value)) +
      (signinOnly ? '<p class="note">Email changes and account deletion are unavailable in this private rehearsal.</p>' : (await emailSection(r, c.value)) + (await recoverySection(r, c.value))) +
      `<h2>Notices</h2><p class="note">Safety notices cannot be turned off. You may turn off: ${esc(turnOffableKinds().join(', '))}.</p>` +
      `<div class="action-row"><form method="post" action="/signout">${csrfField(c.value)}<button class="secondary">Sign out</button></form>` +
      `<form method="post" action="/signout/all">${csrfField(c.value)}<button class="secondary">Sign out everywhere</button></form></div>` +
      (signinOnly ? '' : `<h2>Delete this account</h2><form method="post" action="/account/delete">${csrfField(c.value)}<label for="confirm">Type your username to confirm</label><input id="confirm" name="confirm" autocomplete="off"><button class="danger">Delete account</button></form>` +
      `<p class="note">An account with a listed seed cannot be deleted. Your username stays reserved for ever.</p>`);
    return html(r, 'Your account', body, 200, c.cookie === null ? [] : [c.cookie]);
  },
};

const ACCOUNT_CHANGE: RateRule = { setting: 'rate.account_change_per_account_per_hour', per: 'account', windowS: HOUR, bucket: 'account_change' };

const signoutPost: RouteSpec = {
  method: 'POST', pattern: '/signout', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    await revokeSession(r.svc, (r.session as NonNullable<Req['session']>).sessionId);
    return redirect('/signin', signOutCookies());
  },
};

const signoutAllPost: RouteSpec = {
  method: 'POST', pattern: '/signout/all', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    await revokeAllSessions(r.svc, (r.session as NonNullable<Req['session']>).accountId);
    return redirect('/signin', signOutCookies());
  },
};

const deletePost: RouteSpec = {
  method: 'POST', pattern: '/account/delete', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', fresh: true, rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    const session = r.session as NonNullable<Req['session']>;
    if (str(r.body.confirm, 64) !== session.username) return html(r, 'Not deleted', '<p class="err">Type your username exactly to confirm.</p>', 400);
    const v = await deleteAccountStatements(r.svc, session.accountId);
    if (!v.ok) {
      if (v.reason === 'has_listed_seeds') throw new ApiError(409, 'account_has_seeds', 'An account with a listed seed cannot be deleted. Yank or move the seeds first.');
      throw new ApiError(404, 'not_found', 'No such account.');
    }
    try {
      await r.svc.db.batch([sessionStillThere(r.svc.db, session), ...v.statements]);
    } catch (e) {
      if (guardFailure(e) === 'session') throw new ApiError(401, 'unauthorized', 'Sign in again.');
      throw e;
    }
    return html(r, 'Account deleted', '<p>Your account and its address are gone. The username stays reserved.</p>', 200, signOutCookies());
  },
};

const noticesPost: RouteSpec = {
  method: 'POST', pattern: '/account/notices', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.names',
  handler: async (r) => {
    const raw = r.body.off;
    const preferencesPage = r.body.preferences_page === 'yes';
    const list = preferencesPage
      ? Object.keys(r.body).filter((key) => key.startsWith('off_') && r.body[key] === 'yes').map((key) => key.slice(4))
      : Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',').map((x) => x.trim()).filter((x) => x !== '') : [];
    await setNotifyOff(r.svc, (r.session as NonNullable<Req['session']>).accountId, list);
    return redirect(preferencesPage && registryNavigationEnabled(r) ? '/account/notices?saved=yes' : '/account');
  },
};

const unlinkPost: RouteSpec = {
  method: 'POST', pattern: '/account/methods/unlink', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', fresh: true, rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    const svc = r.svc;
    const session = r.session as NonNullable<Req['session']>;
    const p = str(r.body.provider, 16);
    if (!isProviderId(p)) throw new ApiError(400, 'bad_request', 'Name a provider.', { fields: ['provider'] });
    const st = await methodState(svc, session.accountId);
    if (!st.providers.includes(p)) throw new ApiError(404, 'not_found', 'That method is not connected.');
    if (!mayRemove(st, { kind: 'provider', provider: p })) throw new ApiError(409, 'last_method', 'This is the last way to sign in to your account, so it cannot be removed. Add another first.');
    const now = svc.now();
    const notice = await noticeStatements(svc, {
      accountId: session.accountId,
      kind: 'signin_method_removed',
      subjectKey: p,
      stateKey: String(now),
      fields: { method: providerLabel(p), date: isoDate(now), signin_url: `${svc.settings.get('site_origin')}/signin` },
    });
    try {
      await svc.db.batch([
        sessionStillThere(svc.db, session),
        svc.db.prepare('DELETE FROM provider_identities WHERE account_id = ? AND provider = ?').bind(session.accountId, p),
        auditStatement(svc.db, { at: now, actorKind: 'account', actorId: session.accountId, action: 'method.unlinked', target: `account:${session.accountId}`, detail: { provider: p } }),
        ...notice.statements,
      ]);
    } catch (e) {
      if (guardFailure(e) === 'session') throw new ApiError(401, 'unauthorized', 'Sign in again.');
      throw e;
    }
    r.executionContext.waitUntil(kickMail(svc));
    return redirect('/account');
  },
};

// ---- providers -----------------------------------------------------------------------------------------------------------------------------

function providerOr404(r: Req): { id: ProviderId; provider: NonNullable<ReturnType<typeof providerFor>> } {
  const id = r.params.provider ?? '';
  const provider = isProviderId(id) ? providerFor(r.svc, id) : null;
  // a provider that is off, or on without its secret, offers NO ROUTE
  if (!isProviderId(id) || provider === null) throw new ApiError(404, 'not_found', 'Nothing here.');
  return { id, provider };
}

const FAIL_STATUS: Partial<Record<FlowFail, number>> = { provider_unavailable: 502, step_up_required: 403, session_required: 401 };

function failPage(r: Req, res: Extract<FlowResult, { ok: false }>): Response {
  r.svc.deps.log.log('warn', 'provider.flow_failed', { fail: res.fail, detail: res.detail });
  let message = SIGN_IN_FAILED;
  let title = 'Sign-in did not complete';
  switch (res.fail) {
    case 'provider_unavailable':
      message = 'That provider could not be reached. Try again in a minute, or use another way to sign in.';
      break;
    case 'step_up_required':
      message = 'Sign in again first: this change needs a recent sign-in.';
      break;
    case 'identity_in_use':
      message = 'That account is already connected to another registry account.';
      break;
    case 'already_linked':
      message = 'That account is already connected to your account.';
      break;
    case 'provider_already_linked':
      message = 'Your account already has a different account of that provider connected. Disconnect it first.';
      break;
    default:
      title = 'Sign-in did not complete';
  }
  const page2 = html(r, title, `<p class="err">${esc(message)}</p><p><a href="/signin">Sign in</a></p>`, FAIL_STATUS[res.fail] ?? 403, res.cookies);
  return page2;
}

function flowResponse(r: Req, res: FlowResult): Response {
  return res.ok ? redirect(res.to, res.cookies) : failPage(r, res);
}

const PROVIDER_START_RATE: RateRule = { setting: 'rate.provider_start_per_ip_per_hour', per: 'ip', windowS: HOUR, bucket: 'provider_start' };

const providerStartGet: RouteSpec = {
  // A GET starts only a SIGN-IN (it writes nothing to D1; it sets a sealed cookie). Linking needs the POST below, with the CSRF value.
  method: 'GET', pattern: '/auth/:provider/start', kind: 'page', auth: 'none', stateChanging: false, csrf: 'none', rate: [PROVIDER_START_RATE],
  handler: async (r) => {
    const { provider } = providerOr404(r);
    const purpose = r.url.searchParams.get('purpose');
    if (purpose !== null && purpose !== 'signin') throw new ApiError(400, 'bad_request', 'Connecting a method starts from your account page.');
    const res = await startProvider(r.svc, r.request, provider, 'signin');
    return res.ok ? redirect(res.to, res.cookies) : failPage(r, res);
  },
};

const providerStartPost: RouteSpec = {
  method: 'POST', pattern: '/auth/:provider/start', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', fresh: true, rate: [PROVIDER_START_RATE], bodyMax: 'body_max.device',
  handler: async (r) => {
    const { provider } = providerOr404(r);
    const res = await startProvider(r.svc, r.request, provider, 'link');
    if (!res.ok) return failPage(r, res);
    // A page that sends the person on, NOT a redirect of the form's POST: the CSP's `form-action 'self'` is also applied to the redirects of a form
    // in some browsers, and the page lists no provider's origin.
    return html(r, `Continue to ${providerLabel(provider.id)}`, `<p><a href="${esc(res.to)}">Continue to ${esc(providerLabel(provider.id))}</a></p><meta http-equiv="refresh" content="0;url=${esc(res.to)}">`, 200, res.cookies);
  },
};

const CALLBACK_RATE: RateRule = { setting: 'rate.provider_callback_per_ip_per_hour', per: 'ip', windowS: HOUR, bucket: 'provider_callback' };
const SEALED_WHY = 'the sealed `state` in the __Host-oauth cookie is its protection (architecture 10.3): a forged callback has no state that opens';

const providerCallbackGet: RouteSpec = {
  method: 'GET', pattern: '/auth/:provider/callback', kind: 'page', auth: 'sealed', stateChanging: true, csrf: 'none', csrfWhyNot: SEALED_WHY, rate: [CALLBACK_RATE],
  handler: async (r) => {
    const { provider } = providerOr404(r);
    if (provider.crossSiteCallback) throw new ApiError(405, 'method_not_allowed', 'This provider calls back with a POST.', {}, { allow: 'POST' });
    return flowResponse(r, await handleCallback(r.svc, r.replay(), provider));
  },
};

const providerCallbackPost: RouteSpec = {
  method: 'POST', pattern: '/auth/:provider/callback', kind: 'page', auth: 'sealed', stateChanging: true, csrf: 'none', csrfWhyNot: SEALED_WHY, rate: [CALLBACK_RATE], bodyMax: 'body_max.verification',
  handler: async (r) => {
    const { provider } = providerOr404(r);
    if (!provider.crossSiteCallback) throw new ApiError(405, 'method_not_allowed', 'This provider calls back with a GET.', {}, { allow: 'GET' });
    return flowResponse(r, await handleCallback(r.svc, r.replay(), provider));
  },
};

const providerContinue: RouteSpec = {
  method: 'GET', pattern: '/auth/:provider/continue', kind: 'page', auth: 'sealed', stateChanging: true, csrf: 'none',
  csrfWhyNot: 'finishes a callback from the sealed one-time hand-over in the __Host-oauthres cookie, which only the browser that made the callback holds', rate: [CALLBACK_RATE],
  handler: async (r) => {
    const { id, provider } = providerOr404(r);
    if (!provider.crossSiteCallback) throw new ApiError(404, 'not_found', 'Nothing here.');
    return flowResponse(r, await continueAfterCallback(r.svc, r.request, id));
  },
};

const PROVIDER_SIGNUP_RATES: RateRule[] = [
  { setting: 'rate.signup_per_ip_per_day', per: 'ip', windowS: DAY, bucket: 'signup' },
  { setting: 'rate.provider_signup_per_ip_per_hour', per: 'ip', windowS: HOUR, bucket: 'provider_signup' },
];

const providerSignupGet: RouteSpec = {
  method: 'GET', pattern: '/auth/signup/provider', kind: 'page', auth: 'none', stateChanging: false, csrf: 'none', rate: [], rateWhyNot: 'a read of a form from the sealed pending cookie',
  handler: async (r) => {
    const pending = await readPending(r.svc, r.request);
    if (pending === null) return redirect('/signin');
    const label = providerLabel(pending.provider);
    return signupForm(r, {
      action: '/auth/signup/provider',
      askEmail: pending.verifiedEmail === null,
      email: pending.hintEmail ?? '',
      note:
        pending.verifiedEmail === null
          ? `${label} did not give an address we can trust, so we mail a link to the one you enter, and the account exists only after you open it.` +
            (pending.provider === 'apple' ? ' Apple sends your address only once: if you leave this page, you may have to remove this app at appleid.apple.com to be sent it again.' : '')
          : `The address ${label} gave (${pending.verifiedEmail}) will be your account's verified address.`,
    });
  },
};

const providerSignupPost: RouteSpec = {
  method: 'POST', pattern: '/auth/signup/provider', kind: 'page', auth: 'none', stateChanging: true, csrf: 'anon', rate: PROVIDER_SIGNUP_RATES, bodyMax: 'body_max.verification',
  handler: async (r) => {
    const svc = r.svc;
    const pending = await readPending(svc, r.request);
    if (pending === null) throw new ApiError(400, 'bad_request', 'That sign-in expired. Start again.');
    await human(r, 'signup');
    const username = str(r.body.username, 64);
    const verdict = await checkSignupUsername(svc, username);
    if (!verdict.ok) {
      return signupForm(r, { action: '/auth/signup/provider', username, askEmail: pending.verifiedEmail === null, email: str(r.body.email, 300), error: usernameMessage(verdict.reason) });
    }
    if (pending.verifiedEmail !== null) {
      const n = normalizeEmail(pending.verifiedEmail, svc.settings);
      const hash = n === null ? null : await emailHash(svc.env.EMAIL_HMAC_KEY, n);
      if (hash === null || n === null) throw unavailable();
      // a provider sign-up is no way around the disposable-domain list (D170a)
      if (await isDisposable(svc.db, n.domain, svc.settings)) throw new ApiError(400, 'bad_request', 'That email provider cannot be used here.', { fields: ['email'] });
      if ((await accountByEmailHash(svc.db, hash)) === null) {
        // the provider vouched for this mailbox and no account has it: the account is made now
        const made = await createVerifiedProviderAccount(svc, pending, username, verdict.skeleton, verdict.similarTo);
        if (made === null) throw new ApiError(409, 'username_unavailable', 'That username was just taken. Choose another.');
        return recoveryCodesPage(r, made.recoveryCodes, made.csrf, { title: 'Your account is ready', intro: `The account ${username} was created and you are signed in.`, cookies: made.cookies });
      }
      // the address already has an account (and linking by email was off or not allowed): the same mailed link, which signs in to THAT account
      await requestLink(svc, { rawEmail: pending.verifiedEmail, username, pending: { provider: pending.provider, subject: pending.subject }, ipKey: r.ipKey });
    } else {
      await requestLink(svc, { rawEmail: str(r.body.email, 300), username, pending: { provider: pending.provider, subject: pending.subject }, ipKey: r.ipKey });
    }
    r.executionContext.waitUntil(kickMail(svc));
    return checkYourMail(r);
  },
};

// ---- device approval page --------------------------------------------------------------------------------------------------------------------

const deviceGet: RouteSpec = {
  method: 'GET', pattern: '/device', kind: 'page', auth: 'session', stateChanging: false, csrf: 'none',
  // looking a code up is a guess at a code: it counts in the same bucket as the approval
  rate: [{ setting: 'rate.device_approve_per_account_per_hour', per: 'account', windowS: HOUR, bucket: 'device_approve' }],
  handler: async (r) => {
    const c = r.csrf();
    const code = r.url.searchParams.get('code');
    const preview = code === null ? null : await previewDevice(r.svc, code);
    const body =
      preview === null
        ? `<form method="get" action="/device"><label for="code">Code shown by the command</label><input id="code" name="code" autocomplete="off" required maxlength="12"><button>Continue</button></form>` +
          (code === null ? '' : '<p class="err">That code is not open. Check it, or start again from the command.</p>')
        : `<p>The command${preview.label === '' ? '' : ` “${esc(preview.label)}”`} asks for a token with these scopes: <strong>${esc(preview.scopes.join(', '))}</strong>.</p>` +
          `<form method="post" action="/device">${csrfField(c.value)}<input type="hidden" name="code" value="${esc(preview.code)}"><button name="decision" value="approve">Approve</button><button class="secondary" name="decision" value="deny">Deny</button></form>` +
          '<p class="note">Approve only if you started this command yourself.</p>';
    return html(r, 'Approve a command', body, 200, c.cookie === null ? [] : [c.cookie]);
  },
};

const devicePost: RouteSpec = {
  method: 'POST', pattern: '/device', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', bodyMax: 'body_max.device',
  rate: [{ setting: 'rate.device_approve_per_account_per_hour', per: 'account', windowS: HOUR, bucket: 'device_approve' }],
  handler: async (r) => {
    const approve = str(r.body.decision, 10) === 'approve';
    const ok = await decideDevice(r.svc, r.session as NonNullable<Req['session']>, str(r.body.code, 16), approve);
    if (!ok) return html(r, 'Not approved', '<p class="err">That code is not open any more.</p>', 400);
    return html(r, approve ? 'Approved' : 'Denied', `<p>${approve ? 'Approved. You can go back to the command.' : 'Denied.'}</p>`);
  },
};

const appleDomain: RouteSpec = {
  method: 'GET', pattern: '/.well-known/apple-developer-domain-association.txt', kind: 'page', auth: 'none', stateChanging: false, csrf: 'none', rate: [], rateWhyNot: 'a static text read from a setting',
  handler: async (r) => {
    const text = r.svc.settings.get('signin.apple.domain_association');
    if (text === '') throw new ApiError(404, 'not_found', 'Nothing here.');
    return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  },
};

export const WEBSITE_ROUTES: readonly RouteSpec[] = [
  signupGet, signupPost, signinGet, signinPost, linkGet, linkPost, accountGet, signoutPost, signoutAllPost, deletePost, noticesPost, unlinkPost,
  providerSignupGet, providerSignupPost, providerStartGet, providerStartPost, providerCallbackGet, providerCallbackPost, providerContinue,
  deviceGet, devicePost, appleDomain,
];

