import { environmentName } from '../env';
import { json } from '../errors';
import type { Handler } from '../router';
import type { AppContext } from '../app';

/**
 * `GET /healthz`: the process is up and routing. It reads no binding (a public route must not cost a D1 query),
 * says nothing about versions or secrets, and is never cached.
 */
export const healthz: Handler<AppContext> = ({ ctx }) =>
  json({ ok: true, service: 'tomato-seed-registry', environment: environmentName(ctx.env) }, 200, {
    'cache-control': 'no-store',
  });
