import { SITEVERIFY_URL } from '../../src/adapters/cloudflare-turnstile';

/**
 * Cloudflare's published Turnstile TEST secrets (https://developers.cloudflare.com/turnstile/troubleshooting/testing/).
 * They are public and are named TEST so nobody mistakes them for secrets.
 */
export const TURNSTILE_TEST_SITEKEY_PASS = '1x00000000000000000000AA';
export const TURNSTILE_TEST_SITEKEY_FAIL = '2x00000000000000000000AB';
export const TURNSTILE_TEST_SECRET_PASS = '1x0000000000000000000000000000000AA';
export const TURNSTILE_TEST_SECRET_FAIL = '2x0000000000000000000000000000000AA';
export const TURNSTILE_TEST_SECRET_SPENT = '3x0000000000000000000000000000000AA';

export type FakeSiteverify = {
  (input: string, init: RequestInit): Promise<Response>;
  /** Every request seen, as [url, form fields]. */
  calls: { url: string; fields: Record<string, string> }[];
  /** Make the next calls fail as the network does, or answer with an HTTP status. */
  mode: 'normal' | 'network_error' | 'http_500' | 'not_json';
};

/** A fake `fetch` that behaves as siteverify does for the test secrets, and refuses any other URL. */
export function fakeSiteverify(): FakeSiteverify {
  const fn = (async (input: string, init: RequestInit): Promise<Response> => {
    if (input !== SITEVERIFY_URL) throw new Error('fakeSiteverify: unexpected URL ' + input);
    const form = init.body as FormData;
    const fields: Record<string, string> = {};
    form.forEach((v, k) => {
      fields[k] = String(v);
    });
    fn.calls.push({ url: input, fields });
    if (fn.mode === 'network_error') throw new TypeError('network down');
    if (fn.mode === 'http_500') return new Response('boom', { status: 500 });
    if (fn.mode === 'not_json') return new Response('<html>', { status: 200 });
    const secret = fields.secret;
    const body =
      secret === TURNSTILE_TEST_SECRET_PASS
        ? { success: true, 'error-codes': [] }
        : secret === TURNSTILE_TEST_SECRET_SPENT
          ? { success: false, 'error-codes': ['timeout-or-duplicate'] }
          : { success: false, 'error-codes': ['invalid-input-response'] };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as FakeSiteverify;
  fn.calls = [];
  fn.mode = 'normal';
  return fn;
}
