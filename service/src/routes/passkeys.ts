import { kickMail } from '../mail/outbox';
// The website routes of passkeys and recovery codes (architecture 7 "Website routes", 10), declared like every account route (src/routes/guard.ts enforces
// who may call each, its CSRF value and its limits). A ceremony is two POSTs: the first makes the challenge and answers a page with the options and a
// button; the script of that page calls the browser's WebAuthn API and submits the result as an ordinary form.
import { isoDate } from '../auth/dates';
import { beginRegistration, beginSignIn, cleanLabel, finishRegistration, finishSignIn, listPasskeys, removePasskey } from '../auth/passkeys';
import { recoveryCodesLeft, replaceRecoveryCodes, signInWithRecoveryCode } from '../auth/recovery-codes';
import type { SessionInfo } from '../auth/session';
import { apiError } from '../error-codes';
import { csrfField, esc } from '../web/html';
import { CREATE_SCRIPT, GET_SCRIPT, jsonBlock } from '../web/passkey-js';
import type { RateRule, Req, RouteSpec } from './guard';
import { html, redirect, str } from './respond';

const HOUR = 3_600;
const SIGN_IN_REFUSED = 'That sign-in could not be completed. Start again from the sign-in page.';

const ACCOUNT_CHANGE: RateRule = { setting: 'rate.account_change_per_account_per_hour', per: 'account', windowS: HOUR, bucket: 'account_change' };

const session = (r: Req): SessionInfo => r.session as SessionInfo;

/** The button page of a ceremony: the options as data, the form the answer goes in, and the fixed script with the page's nonce. */
function ceremony(r: Req, opts: { title: string; intro: string; action: string; button: string; options: unknown; script: string; extraFields?: string }): Response {
  const c = r.csrf();
  const body =
    `<p>${esc(opts.intro)}</p>` +
    jsonBlock('passkey-options', opts.options) +
    `<form id="passkey-form" method="post" action="${esc(opts.action)}">${csrfField(c.value)}<input type="hidden" name="response" value="">${opts.extraFields ?? ''}` +
    `<button type="button" id="passkey-go">${esc(opts.button)}</button></form>` +
    '<p id="passkey-message" class="err" role="alert" hidden></p><noscript><p class="err">A passkey needs JavaScript. You can sign in with an email link instead.</p></noscript>' +
    `<p><a href="/signin">Back</a></p><script nonce="${r.nonce}">${opts.script}</script>`;
  return html(r, opts.title, body, 200, c.cookie === null ? [] : [c.cookie]);
}

/** The one page that shows recovery codes, right after they are made. `csrf` is the value of the session the response sets or the request carries. */
export function recoveryCodesPage(r: Req, codes: readonly string[], csrf: string, opts: { title: string; intro: string; cookies?: string[] }): Response {
  const body =
    `<p>${esc(opts.intro)}</p><p><strong>These codes are shown only now.</strong> Keep them somewhere safe, away from this device. Each works once, and signs you in if you lose your passkey and your email.</p>` +
    `<ul class="codes" role="list">${codes.map((c) => `<li><code>${esc(c)}</code></li>`).join('')}</ul>` +
    `<form method="post" action="/account/passkeys/new">${csrfField(csrf)}<button>Add a passkey</button></form>` +
    '<p><a href="/account">Continue to your account</a></p>';
  return html(r, opts.title, body, 200, opts.cookies ?? []);
}

/** The passkey and recovery-code parts of the account page. */
export async function passkeySections(r: Req, csrf: string): Promise<string> {
  const keys = await listPasskeys(r.svc, session(r).accountId);
  const left = await recoveryCodesLeft(r.svc, session(r).accountId);
  const rows = keys
    .map(
      (k) =>
        `<li>${esc(k.label)} <span class="note">added ${esc(isoDate(k.createdAt))}${k.lastUsedAt === null ? ', never used' : `, last used ${esc(isoDate(k.lastUsedAt))}`}</span> ` +
        `<form method="post" action="/account/passkeys/remove" class="inline-form">${csrfField(csrf)}<input type="hidden" name="id" value="${esc(k.id)}"><button class="secondary">Remove</button></form></li>`,
    )
    .join('');
  return (
    `<h2>Passkeys</h2>${keys.length === 0 ? '<p>No passkey yet.</p>' : `<ul class="settings-list" role="list">${rows}</ul>`}` +
    `<form method="post" action="/account/passkeys/new">${csrfField(csrf)}<button>Add a passkey</button></form>` +
    `<h2>Recovery codes</h2><p>${left} unused.</p><form method="post" action="/account/recovery-codes">${csrfField(csrf)}<button>Make new codes</button></form>` +
    '<p class="note">Changing sign-in methods needs a sign-in within the last few minutes.</p>'
  );
}

// ---- registration -------------------------------------------------------------------------------------------------------------------------------

const registerBegin: RouteSpec = {
  method: 'POST', pattern: '/account/passkeys/new', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', fresh: true, rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    const options = await beginRegistration(r.svc, session(r));
    const max = r.svc.settings.get('passkey_label_max_chars');
    return ceremony(r, {
      title: 'Add a passkey',
      intro: 'Your device or security key will ask you to confirm. The registry keeps only the public half of the passkey.',
      action: '/account/passkeys',
      button: 'Create the passkey',
      options,
      script: CREATE_SCRIPT,
      extraFields: `<label for="label">A name for this passkey</label><input id="label" name="label" maxlength="${max}" autocomplete="off" placeholder="Laptop">`,
    });
  },
};

const registerFinish: RouteSpec = {
  method: 'POST', pattern: '/account/passkeys', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.verification',
  handler: async (r) => {
    const label = cleanLabel(r.svc, r.body.label);
    if (label === null) throw apiError('passkey_refused', 'That name is too long or has a character that cannot be used. Start again.');
    const res = await finishRegistration(r.svc, session(r), typeof r.body.response === 'string' ? r.body.response : '', label);
    if (!res.ok) {
      r.svc.deps.log.log('warn', 'passkey.register_refused', { reason: res.reason });
      throw apiError('passkey_refused', 'That passkey could not be added. Start again from your account page.');
    }
    r.executionContext.waitUntil(kickMail(r.svc));
    return redirect('/account');
  },
};

const removePost: RouteSpec = {
  method: 'POST', pattern: '/account/passkeys/remove', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', fresh: true, rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    await removePasskey(r.svc, session(r), str(r.body.id, 32));
    r.executionContext.waitUntil(kickMail(r.svc));
    return redirect('/account');
  },
};

// ---- sign-in ------------------------------------------------------------------------------------------------------------------------------------

const signInBegin: RouteSpec = {
  method: 'POST', pattern: '/auth/passkey/options', kind: 'page', auth: 'none', stateChanging: true, csrf: 'anon',
  rate: [{ setting: 'rate.passkey_options_per_ip_per_hour', per: 'ip', windowS: HOUR }], bodyMax: 'body_max.device',
  handler: async (r) =>
    ceremony(r, {
      title: 'Sign in with a passkey',
      intro: 'Your device or security key will ask you to confirm.',
      action: '/auth/passkey',
      button: 'Use my passkey',
      options: await beginSignIn(r.svc),
      script: GET_SCRIPT,
    }),
};

const signInFinish: RouteSpec = {
  method: 'POST', pattern: '/auth/passkey', kind: 'page', auth: 'none', stateChanging: true, csrf: 'anon',
  rate: [{ setting: 'rate.passkey_signin_per_ip_per_hour', per: 'ip', windowS: HOUR }], bodyMax: 'body_max.verification',
  handler: async (r) => {
    const res = await finishSignIn(r.svc, typeof r.body.response === 'string' ? r.body.response : '');
    if (!res.ok) {
      // ONE answer for every reason (an unknown credential, a bad signature, a suspended account): the reason is only in the log
      r.svc.deps.log.log('warn', 'passkey.signin_refused', { reason: res.reason });
      return html(r, 'Sign in', `<p class="err">${esc(SIGN_IN_REFUSED)}</p><p><a href="/signin">Sign in</a></p>`, 403);
    }
    return redirect('/account', res.cookies);
  },
};

// ---- recovery codes -----------------------------------------------------------------------------------------------------------------------------

const recoveryForm: RouteSpec = {
  method: 'GET', pattern: '/signin/recovery', kind: 'page', auth: 'none', stateChanging: false, csrf: 'none', rate: [], rateWhyNot: 'a read of a static form',
  handler: async (r) => {
    const c = r.csrf();
    const body =
      `<form method="post" action="/signin/recovery">${csrfField(c.value)}<label for="code">Recovery code</label>` +
      '<input id="code" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="120"><button type="submit">Sign in</button></form>' +
      '<p class="note">Each code works once. After signing in, add a new passkey, or change your email address.</p>';
    return html(r, 'Use a recovery code', body, 200, c.cookie === null ? [] : [c.cookie]);
  },
};

const recoverySignIn: RouteSpec = {
  method: 'POST', pattern: '/signin/recovery', kind: 'page', auth: 'none', stateChanging: true, csrf: 'anon',
  rate: [{ setting: 'rate.recovery_code_per_ip_per_hour', per: 'ip', windowS: HOUR }], bodyMax: 'body_max.device',
  handler: async (r) => {
    const res = await signInWithRecoveryCode(r.svc, str(r.body.code, 120));
    if (!res.ok) {
      r.svc.deps.log.log('warn', 'recovery.signin_refused', { reason: res.reason });
      return html(r, 'Sign in', `<p class="err">${esc(SIGN_IN_REFUSED)}</p><p><a href="/signin/recovery">Try another code</a></p>`, 403);
    }
    r.executionContext.waitUntil(kickMail(r.svc));
    return redirect('/account', res.cookies);
  },
};

const replaceCodes: RouteSpec = {
  method: 'POST', pattern: '/account/recovery-codes', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', fresh: true, rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    const codes = await replaceRecoveryCodes(r.svc, session(r));
    // the CSRF value of this session is the one the request just proved it holds
    r.executionContext.waitUntil(kickMail(r.svc));
    return recoveryCodesPage(r, codes, r.csrf().value, { title: 'Your new recovery codes', intro: 'The old codes no longer work.' });
  },
};

export const PASSKEY_ROUTES: readonly RouteSpec[] = [registerBegin, registerFinish, removePost, signInBegin, signInFinish, recoveryForm, recoverySignIn, replaceCodes];
