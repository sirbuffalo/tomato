import { cancelReviewerRecovery, confirmRecoveryMailbox, recoveryVetoUntil } from '../auth/reviewer-recovery';
import { isoDate } from '../auth/dates';
import { ApiError } from '../errors';
import type { Req, RouteSpec } from './guard';
import { html, redirect, str } from './respond';
import { csrfField, esc } from '../web/html';

const HOUR = 3_600;

export async function recoverySection(r: Req, csrf: string): Promise<string> {
  if (r.session === null) return '';
  const until = await recoveryVetoUntil(r.svc, r.session.accountId);
  if (until === null) return '';
  return `<section class="status-panel"><h2>Pending account recovery</h2><p>A reviewer started recovery of this account. You can cancel before ${esc(isoDate(until))}.</p>
<form method="post" action="/account/recovery/cancel">${csrfField(csrf)}<button class="secondary">Cancel the recovery</button></form></section>`;
}

const confirmGet: RouteSpec = {
  method: 'GET', pattern: '/account/recovery/confirm', kind: 'page', auth: 'none', stateChanging: false, csrf: 'none',
  rate: [], rateWhyNot: 'renders a static confirmation form; the POST consumes the token and is limited',
  handler: async (r) => {
    const c = r.csrf();
    const token = str(r.url.searchParams.get('t'), 64);
    const body = `<p>Confirm this mailbox for the account recovery.</p><form method="post" action="/account/recovery/confirm">
${csrfField(c.value)}<input type="hidden" name="t" value="${esc(token)}"><button>Confirm mailbox</button></form>`;
    return html(r, 'Confirm mailbox', body, 200, c.cookie === null ? [] : [c.cookie]);
  },
};

const confirmPost: RouteSpec = {
  method: 'POST', pattern: '/account/recovery/confirm', kind: 'page', auth: 'none', stateChanging: true, csrf: 'anon',
  rate: [{ setting: 'rate.recovery_confirm_per_ip_per_hour', per: 'ip', windowS: HOUR }], bodyMax: 'body_max.device',
  handler: async (r) => {
    if (!(await confirmRecoveryMailbox(r.svc, str(r.body.t, 64)))) throw new ApiError(410, 'not_found', 'This link has expired, was used, or is no longer valid.');
    return html(r, 'Mailbox confirmed', '<p>Once a reviewer completes the recovery, you can sign in by requesting an email link.</p><p><a href="/signin">Sign in</a></p>');
  },
};

const cancelPost: RouteSpec = {
  method: 'POST', pattern: '/account/recovery/cancel', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session',
  rate: [{ setting: 'rate.account_change_per_account_per_hour', per: 'account', windowS: HOUR, bucket: 'account_change' }], bodyMax: 'body_max.device',
  handler: async (r) => {
    if (r.session === null || !(await cancelReviewerRecovery(r.svc, r.session.accountId, { session: r.session }))) {
      throw new ApiError(409, 'recovery_conflict', 'There is no recovery you can cancel now.');
    }
    return redirect('/account');
  },
};

export const RECOVERY_ROUTES: readonly RouteSpec[] = [confirmGet, confirmPost, cancelPost];
