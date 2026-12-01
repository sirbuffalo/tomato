import type { TurnstileApi } from '../seams/turnstile';

/** Cloudflare's documented siteverify endpoint: one of the few cloudflare.com URLs the no-deploy guard allows. */
export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * The real Turnstile adapter. `fetchFn` is injected: production passes `fetch`, tests pass a fake
 * (test/fakes/fake-turnstile.ts). A timeout keeps a stalled verification from holding a request indefinitely.
 */
export function cloudflareTurnstile(fetchFn: FetchLike): TurnstileApi {
  return {
    async verify({ secret, token, remoteIp, idempotencyKey }) {
      const form = new FormData();
      form.set('secret', secret);
      form.set('response', token);
      if (remoteIp !== undefined) form.set('remoteip', remoteIp);
      if (idempotencyKey !== undefined) form.set('idempotency_key', idempotencyKey);
      let res: Response;
      try {
        res = await fetchFn(SITEVERIFY_URL, { method: 'POST', body: form, signal: AbortSignal.timeout(5000) });
      } catch {
        return { ok: false, reason: 'unavailable', errorCodes: ['network'] };
      }
      if (!res.ok) return { ok: false, reason: 'unavailable', errorCodes: [`http_${res.status}`] };
      let body: { success?: unknown; hostname?: unknown; action?: unknown; 'error-codes'?: unknown };
      try {
        body = (await res.json()) as typeof body;
      } catch {
        return { ok: false, reason: 'unavailable', errorCodes: ['bad_json'] };
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return { ok: false, reason: 'unavailable', errorCodes: ['bad_json'] };
      if (body.success === true) return { ok: true, ...(typeof body.hostname === 'string' ? { hostname: body.hostname } : {}), ...(typeof body.action === 'string' ? { action: body.action } : {}) };
      const codes = Array.isArray(body['error-codes']) ? body['error-codes'].filter((c): c is string => typeof c === 'string') : [];
      return { ok: false, reason: codes.includes('timeout-or-duplicate') ? 'replayed' : 'invalid', errorCodes: codes };
    },
  };
}
