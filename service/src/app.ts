// The `fetch` entry point's logic: the router, the error shape, the headers every answer carries.
// Stage 0 has one route (/healthz); each later stage adds its routes in its own module under src/routes/.

import { ApiError, errorResponse, json } from './errors';
import type { Deps } from './deps';
import type { Env } from './env';
import { Router } from './router';
import { healthz } from './routes/healthz';

export interface AppContext {
  env: Env;
  deps: Deps;
  executionContext: ExecutionContext;
}

export function buildRouter(): Router<AppContext> {
  return new Router<AppContext>().get('/healthz', healthz);
}

const router = buildRouter();

/** Headers on every answer, success or error. A page-rendering stage adds its own CSP (stage 9). */
const COMMON_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export async function handleFetch(request: Request, env: Env, deps: Deps, executionContext: ExecutionContext): Promise<Response> {
  let response: Response;
  try {
    response = await router.dispatch(request, { env, deps, executionContext });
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
