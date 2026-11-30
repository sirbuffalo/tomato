import { kickMail } from '../mail/outbox';
// The website routes of a change of email address (design 1.6; src/auth/email-change.ts has the rules). Declared like every account route.
import { isoDate } from '../auth/dates';
import { cancelEmailChange, confirmEmailChange, pendingEmailChange, previewEmailChange, requestEmailChange } from '../auth/email-change';
import type { SessionInfo } from '../auth/session';
import { ApiError } from '../errors';
import { csrfField, esc } from '../web/html';
import type { RateRule, Req, RouteSpec } from './guard';
import { html, redirect, str } from './respond';

const HOUR = 3_600;
const DAY = 86_400;
const ACCOUNT_CHANGE: RateRule = { setting: 'rate.account_change_per_account_per_hour', per: 'account', windowS: HOUR, bucket: 'account_change' };
const session = (r: Req): SessionInfo => r.session as SessionInfo;

/** The email part of the account page: the current state of a change, and the form to ask for one. */
export async function emailSection(r: Req, csrf: string): Promise<string> {
  const pending = await pendingEmailChange(r.svc, session(r).accountId);
  const window = r.svc.settings.get('email_change_window_days');
  let state = '';
  if (pending !== null) {
    state =
      pending.status === 'requested'
        ? `<p>A change to <strong>${esc(pending.newAddress ?? 'a new address')}</strong> waits for you to open the link we mailed there.</p>`
        : `<p>The address of your account changes to <strong>${esc(pending.newAddress ?? 'a new address')}</strong> on ${esc(isoDate(pending.applyAt ?? 0))}. Until then the current address keeps working.</p>`;
    state = `<div class="status-panel">${state}<form method="post" action="/account/email/cancel">${csrfField(csrf)}<button class="secondary">Cancel the change</button></form></div>`;
  }
  return (
    `<h2>Email address</h2>${state}` +
    `<form method="post" action="/account/email">${csrfField(csrf)}<label for="newemail">New address</label><input id="newemail" name="email" type="email" required maxlength="254" autocomplete="email"><button>Change the address</button></form>` +
    `<p class="note">The new address is confirmed by a link, and the change then waits ${window} days. The current address is told at each step, and can cancel.</p>`
  );
}

const ask: RouteSpec = {
  method: 'POST', pattern: '/account/email', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', fresh: true, bodyMax: 'body_max.device',
  rate: [ACCOUNT_CHANGE, { setting: 'rate.email_change_per_account_per_day', per: 'account', windowS: DAY, bucket: 'email_change' }],
  handler: async (r) => {
    await requestEmailChange(r.svc, session(r), str(r.body.email, 300));
    r.executionContext.waitUntil(kickMail(r.svc));
    return html(r, 'Check your mail', '<p>If that address can be used, a link is on its way to it. Your current address has been told. Nothing changes until the link is opened, and then not for several days.</p><p><a href="/account">Back to your account</a></p>');
  },
};

const confirmGet: RouteSpec = {
  method: 'GET', pattern: '/account/email/confirm', kind: 'page', auth: 'session', stateChanging: false, csrf: 'none', rate: [], rateWhyNot: 'reads one row of the signed-in account; the POST that confirms is limited',
  handler: async (r) => {
    const token = r.url.searchParams.get('t') ?? '';
    const preview = await previewEmailChange(r.svc, session(r), token);
    if (preview === null) return html(r, 'Confirm the new address', '<p class="err">This link is not for the account you are signed in to, or it has expired or was used. Sign in to the account that asked, and ask for the change again if you need to.</p>', 410);
    const c = r.csrf();
    const body =
      `<form method="post" action="/account/email/confirm">${csrfField(c.value)}<input type="hidden" name="t" value="${esc(token)}">` +
      `<p>Confirm <strong>${esc(preview.newAddress)}</strong> as the new address of the account <strong>${esc(session(r).username)}</strong>.</p>` +
      `<p class="note">The change then waits ${r.svc.settings.get('email_change_window_days')} days, and the current address is told.</p><button type="submit">Confirm</button></form>`;
    return html(r, 'Confirm the new address', body, 200, c.cookie === null ? [] : [c.cookie]);
  },
};

const confirmPost: RouteSpec = {
  method: 'POST', pattern: '/account/email/confirm', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    if (!(await confirmEmailChange(r.svc, session(r), str(r.body.t, 64)))) throw new ApiError(410, 'not_found', 'This link has expired, was used, or is not for this account.');
    r.executionContext.waitUntil(kickMail(r.svc));
    return redirect('/account');
  },
};

const cancelPost: RouteSpec = {
  method: 'POST', pattern: '/account/email/cancel', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session', rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.device',
  handler: async (r) => {
    await cancelEmailChange(r.svc, session(r));
    return redirect('/account');
  },
};

export const EMAIL_ROUTES: readonly RouteSpec[] = [ask, confirmGet, confirmPost, cancelPost];
