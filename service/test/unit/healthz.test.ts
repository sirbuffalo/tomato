import { env, exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { handleFetch } from '../../src/app';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { fakeDeps } from '../fakes/deps';

describe('/healthz', () => {
  it('answers ok through the app with fakes, without touching any binding', async () => {
    const { deps } = fakeDeps();
    const ctx = createExecutionContext();
    const res = await handleFetch(new Request('https://seeds.test/healthz'), env, deps, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await res.json()).toEqual({ ok: true, service: 'tomato-seed-registry', environment: 'test' });
  });

  it('answers ok through the real entry point (the fetch handler of src/index.ts)', async () => {
    const res = await exports.default.fetch('https://seeds.test/healthz');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });

  it('answers HEAD with no body', async () => {
    const res = await exports.default.fetch('https://seeds.test/healthz', { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
  });

  it('refuses a POST with 405 and an Allow header, in the API error shape', async () => {
    const res = await exports.default.fetch('https://seeds.test/healthz', { method: 'POST' });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('GET, HEAD');
    expect(await res.json()).toMatchObject({ error: 'method_not_allowed' });
  });

  it('answers an unknown path with 404 and the error shape', async () => {
    const res = await exports.default.fetch('https://seeds.test/nothing-here');
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'not_found', message: expect.any(String) });
  });
});
