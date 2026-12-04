import { limitOrThrow } from '../abuse/rate';
import type { AppContext } from '../app';
import { makeSvc } from '../auth/svc';
import { base64url } from '../crypto/bytes';
import { constantTimeEqual } from '../crypto/hash';
import { limitCodeFromError } from '../error-codes';
import { ApiError } from '../errors';
import { readBodyText } from '../routes/guard';
import { esc, page, type PageOptions } from '../web/html';
import { accessReviewer, formToken } from './access';
import { decideAdvice, decideReport, missing, reasonFrom, runAdvice, versionSubject, yank } from './actions';
import { auditPage, changeList, changeSetting, denyAdmin, healthPage, listControls, settingsPage } from './operations';
import { accountPage, accountsList, decideAccount, decideName, decideTag, decideVerification, lookalikesList, namePage, namesList, rearmTag, tagPage, tagsList, verificationList, verificationPage } from './queues';
import { back, link, links, releasePage, reportPage, reportsPage, versionPage, versionsPage } from './pages';

const REVIEW_STYLES = `
.shell { width: min(100% - 2rem, 52rem); }
dl { display: grid; grid-template-columns: minmax(7rem, 1fr) minmax(0, 3fr); gap: .25rem 1rem; margin-block: 1.1rem; }
dt { font-weight: 650; color: var(--muted); }
dd { margin: 0; white-space: pre-wrap; }
li + li { margin-top: .5rem; }
details { margin-block: .6rem; }
summary { cursor: pointer; color: var(--accent); font-weight: 650; }
details form { padding: .2rem 1rem 1rem; border: 1px solid var(--line); border-radius: var(--radius-control); margin-top: .5rem; }
select { display: block; padding: .55rem; font: inherit; color: var(--text); background: var(--surface); border-radius: var(--radius-control); }
article { margin-top: 1rem; padding: 1rem; background: var(--canvas); border: 1px solid var(--line); border-radius: var(--radius-control); }
article h3 { margin: 0; }
@media (max-width: 38rem) { dl { grid-template-columns: minmax(0, 1fr); } dd { margin-bottom: .45rem; } }
`;

export async function reviewRoute(request: Request, url: URL, ctx: AppContext): Promise<Response> {
  const svc = await makeSvc(ctx.env, ctx.deps);
  const nonce = base64url(ctx.deps.random.bytes(18));
  // Chromium sends Origin: null for form navigations under no-referrer.
  // Same-origin keeps the form assertion and omits referrers to other origins.
  const render = (title: string, body: string, opts: PageOptions = {}) => page(nonce, title, body, {
    ...opts, url, siteOrigin: svc.settings.get('site_origin'),
    styles: REVIEW_STYLES, headers: { ...opts.headers, 'referrer-policy': 'same-origin' },
  });
  const access = await accessReviewer(svc, request);
  if (!access) return render('Reviewer access required', '<p>Sign in to the registry’s Cloudflare Access application with an authorized reviewer identity.</p>', { status: 403 });
  const token = (path: string) => formToken(svc, access.binding, path);
  const path = url.pathname;
  const parts = path.split('/').slice(2);
  const [queue, item, operation] = parts;
  const id = item && /^[1-9]\d{0,15}$/.test(item) ? Number(item) : 0;
  try {
    if (request.method === 'GET' || request.method === 'HEAD') {
      const body = await (async () => {
        const groups = {
          reports: 'Reports', tags: 'Tag events and rejections', versions: 'Find a release or emergency yank',
          verification: 'Verification requests', names: 'Short-name requests', lookalikes: 'Flagged signups',
          accounts: 'Accounts', health: 'Poll health', lists: 'Reserved words and disposable domains', audit: 'Audit log',
          ...(access.actor.role === 'admin' ? { settings: 'Operational settings' } : {}),
        };
        const after = Number(url.searchParams.get('after')) || 0;
        if (path === '/admin' || path === '/admin/') return ['Review queues',
          links(Object.entries(groups).map(([key, title]) => link('/admin/' + key, title)))];
        if (parts.length === 1) {
          if (queue === 'reports') return [groups.reports, await reportsPage(svc, after)];
          if (queue === 'tags') return [groups.tags, await tagsList(svc, after, Number(url.searchParams.get('rejectedAfter')) || 0)];
          if (queue === 'versions') return [groups.versions, await versionsPage(svc, url)];
          if (queue === 'verification') return [groups.verification, await verificationList(svc, after)];
          if (queue === 'names') return [groups.names, await namesList(svc, after)];
          if (queue === 'lookalikes') return [groups.lookalikes, await lookalikesList(svc, after)];
          if (queue === 'accounts') return [groups.accounts, await accountsList(svc, token)];
          if (queue === 'health') return [groups.health, await healthPage(svc)];
          if (queue === 'audit') return [groups.audit, await auditPage(svc, url)];
          if (queue === 'lists') return [groups.lists, await listControls(svc, token, access.actor.role === 'admin')];
          if (queue === 'settings') {
            if (access.actor.role !== 'admin') throw denyAdmin();
            return ['Operational settings', await settingsPage(svc, token)];
          }
        }
        if (parts.length !== 2 || !id || !Number.isSafeInteger(id)) throw missing();
        if (queue === 'reports') return ['Report', await reportPage(svc, id, token)];
        if (queue === 'tags') return ['Tag event', await tagPage(svc, id, token)];
        if (queue === 'verification') return ['Verification request', await verificationPage(svc, id, token)];
        if (queue === 'names') return ['Short-name request', await namePage(svc, id, token)];
        if (queue === 'accounts') return ['Account review', await accountPage(svc, id, token)];
        if (queue === 'versions') return ['Emergency yank', await versionPage(svc, id, token)];
        if (queue === 'releases') return ['Release review', await releasePage(svc, id, token, Number(url.searchParams.get('before')) || undefined)];
        throw missing();
      })();
      const response = render(body[0]!, body[1]!);
      return request.method === 'HEAD' ? new Response(null, response) : response;
    }
    if (request.method !== 'POST') throw new ApiError(405, 'method_not_allowed', 'Use a review form for this action.');
    if (request.headers.get('origin') !== svc.settings.get('site_origin') ||
        request.headers.get('origin') !== url.origin ||
        request.headers.get('content-type')?.split(';', 1)[0] !== 'application/x-www-form-urlencoded') {
      throw new ApiError(403, 'csrf_failed', 'Open a new review form and try again.');
    }
    const form = new URLSearchParams(await readBodyText(request, 4096));
    if (form.getAll('csrf').length !== 1 || !constantTimeEqual(form.get('csrf') ?? '', await token(path))) {
      throw new ApiError(403, 'csrf_failed', 'Open a new review form and try again.');
    }
    if (access.actor.role !== 'admin' && (queue === 'settings' || queue === 'lists')) throw denyAdmin();
    await limitOrThrow(svc.db, 'review:forms:' + access.actor.id, 60, 60, svc.now());
    if (path === '/admin/accounts/search') {
      const query = form.get('query')?.trim();
      if (!query || query.length > 254) throw new ApiError(400, 'bad_request', 'Enter a username or email.');
      return render('Accounts', await accountsList(svc, token, query));
    }
    const action = { svc, actor: access.actor, executionContext: ctx.executionContext, form, reason: reasonFrom(form) };
    let location = `/admin/${queue}/${id}`;
    if (parts.length === 2 && item && (queue === 'settings' || queue === 'lists')) {
      if (queue === 'settings') await changeSetting(action, item);
      else await changeList(action, item);
      location = '/admin/' + queue;
    } else {
      if (parts.length !== 3 || !id || !Number.isSafeInteger(id) || !operation) throw missing();
      if (queue === 'reports') await decideReport(action, id, operation);
      else if (queue === 'releases' && operation === 'check') await runAdvice(action, id);
      else if (queue === 'releases' && operation === 'rearm') await rearmTag(action, id);
      else if (queue === 'advice') location = '/admin/releases/' + await decideAdvice(action, id, operation);
      else if (queue === 'verification') await decideVerification(action, id, operation);
      else if (queue === 'names') await decideName(action, id, operation);
      else if (queue === 'tags') await decideTag(action, id, operation);
      else if (queue === 'accounts') {
        const revealed = await decideAccount(action, id, operation);
        if (revealed) return render('Account review', await accountPage(svc, id, token, revealed));
      } else if (queue === 'versions' && ['yank', 'unyank'].includes(operation)) {
        const version = await versionSubject(svc, id);
        if (!version) throw missing();
        await yank(action, version, operation === 'unyank');
      } else throw missing();
    }
    return new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store' } });
  } catch (error) {
    if (error instanceof ApiError) {
      return render('Review action refused', '<p>' + esc(error.message) + '</p>' + back(), { status: error.status, headers: error.headers });
    }
    if (limitCodeFromError(error) || (error instanceof Error && error.message.includes('limit:review_history_full'))) return render('Review limit reached', '<p>The service has reached a storage or activity limit.</p>' + back(), { status: 409 });
    throw error;
  }
}
