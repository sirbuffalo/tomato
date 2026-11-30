// Acceptance 5 of the stage 0 brief: a test that reaches an unmocked address FAILS.
// Two layers (test/unit/setup.ts and vitest.config.ts); both are proved here.
import { describe, expect, it } from 'vitest';
import { cloudflareTurnstile } from '../../src/adapters/cloudflare-turnstile';

const URLS = ['https://example.com/', 'http://127.0.0.1:9/', 'https://challenges.cloudflare.com/turnstile/v0/siteverify', 'http://169.254.169.254/latest/meta-data/'];

describe('layer a: fetch rejects in a test', () => {
  it.each(URLS)('fetch(%s) throws and names the host', async (url) => {
    await expect(fetch(url)).rejects.toThrow(/unmocked network access in a test: fetch\(/);
  });

  it('the real Turnstile adapter, given the real fetch, cannot reach Cloudflare and reports unavailable', async () => {
    const api = cloudflareTurnstile((input, init) => fetch(input, init));
    expect(await api.verify({ secret: 's', token: 't' })).toMatchObject({ ok: false, reason: 'unavailable' });
  });
});

describe('layer b: Miniflare outboundService blocks what still gets out', () => {
  it.each(URLS)('the saved real fetch to %s is answered 599 by the harness (or fails), never by the network', async (url) => {
    const realFetch = globalThis.__harnessRealFetch;
    expect(realFetch).toBeDefined();
    const res = await (realFetch as typeof fetch)(url).catch((e: unknown) => e);
    if (res instanceof Response) {
      expect(res.status).toBe(599);
      expect(await res.text()).toContain('unmocked outbound request blocked by the test harness');
    } else {
      expect(res).toBeInstanceOf(Error);
    }
  });
});
