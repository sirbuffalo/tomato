// The `fetch` entry point's logic: the router, the error shape, the headers every answer carries.
// Stage 0 has one route (/healthz); each later stage adds its routes in its own module under src/routes/.

import { ApiError, errorResponse, json } from './errors';
import type { Deps } from './deps';
import type { Env } from './env';
import { serveIndex } from './registry/serve';
import { Router } from './router';
import { REGISTRY_ROUTES } from './routes/api-registry';
import { API_ROUTES } from './routes/api-account';
import { EMAIL_ROUTES } from './routes/account-email';
import { RECOVERY_ROUTES } from './routes/account-recovery';
import { WEBSITE_ROUTES } from './routes/auth';
import { mountRoutes } from './routes/guard';
import { PASSKEY_ROUTES } from './routes/passkeys';
import { mountSeedSite } from './routes/seeds-site';
import { healthz } from './routes/healthz';
import { environmentName } from './env';
import { reviewRoute } from './review/routes';
import { QUICKSAND_PATH, serveQuicksand } from './web/quicksand';

export interface AppContext {
  env: Env;
  deps: Deps;
  executionContext: ExecutionContext;
}

/** Every route of the account side, declared with its auth, CSRF mode and limits (src/routes/guard.ts). Exported for the tests that walk the table (S7, S8). */
export const ACCOUNT_ROUTES = [...WEBSITE_ROUTES, ...PASSKEY_ROUTES, ...EMAIL_ROUTES, ...RECOVERY_ROUTES, ...API_ROUTES];

export function buildRouter(): Router<AppContext> {
  const router = new Router<AppContext>().get('/healthz', healthz).get(QUICKSAND_PATH, serveQuicksand);
  mountSeedSite(router);
  mountRoutes(router, ACCOUNT_ROUTES);
  mountRoutes(router, REGISTRY_ROUTES);
  return router;
}

const router = buildRouter();

/** Headers on every answer, success or error. A page-rendering stage adds its own CSP (stage 9). */
const COMMON_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // HSTS on every response (25.2 rule 6): a year, includeSubDomains; `preload` only if Davis decides
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
};

export async function handleFetch(request: Request, env: Env, deps: Deps, executionContext: ExecutionContext): Promise<Response> {
  let response: Response;
  try {
    // HTTPS only (25.2 rule 6): over plain HTTP the Worker answers with nothing but a redirect. Local development and the tests are exempt.
    const name = environmentName(env);
    const url = new URL(request.url);
    if (name !== 'development' && name !== 'test' && url.protocol === 'http:') {
      url.protocol = 'https:';
      response = new Response(null, { status: 308, headers: { location: url.toString() } });
    } else {
      const ctx = { env, deps, executionContext };
      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) response = await reviewRoute(request, url, ctx);
      else response = url.pathname.startsWith('/index/') ? await serveIndex(request, url, ctx) : await router.dispatch(request, ctx);
    }
  } catch (e) {
    if (e instanceof ApiError) {
      response = errorResponse(e);
    } else {
      // Never put the exception's text in the answer or the log: it may quote a request.
      deps.log.log('error', 'fetch.unhandled', { error: e });
      response = json({ error: 'internal', message: 'Something went wrong on the server.' }, 500);
    }
  }
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(COMMON_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}
