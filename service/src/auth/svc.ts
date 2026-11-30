// The context every account function receives: the bindings, the dependencies (clock, random, mailer, human check, log) and the settings of
// THIS invocation, loaded once. It is a plain object so a test builds it with fakes (test/fakes) and the entry point with the real ones.
import { Sealer } from '../crypto/seal';
import type { Deps } from '../deps';
import type { Env } from '../env';
import { ApiError } from '../errors';
import type { Settings } from '../settings';

export interface Svc {
  env: Env;
  deps: Deps;
  settings: Settings;
  db: D1Database;
  sealer: Sealer | null;
  now(): number;
}

export async function makeSvc(env: Env, deps: Deps): Promise<Svc> {
  const settings = await deps.loadSettings();
  return { env, deps, settings, db: env.DB, sealer: Sealer.from(env.SEAL_KEY, deps.random), now: () => deps.clock.nowSeconds() };
}

/** A secret the route needs is missing: the service FAILS CLOSED (S5), it never falls back to something weaker. */
export function unavailable(): ApiError {
  return new ApiError(503, 'service_unavailable', 'This is not available right now.', {}, { 'retry-after': '60' });
}

export function requireSealer(svc: Svc): Sealer {
  if (svc.sealer === null) throw unavailable();
  return svc.sealer;
}
