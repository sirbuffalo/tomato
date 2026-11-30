import { env } from 'cloudflare:workers';
import { createExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { handleFetch } from '../../src/app';
import { fakeDeps } from '../fakes/deps';

describe('handleFetch error handling', () => {
  it('turns an unexpected exception into a 500 that leaks nothing, and logs only the error name', async () => {
    const f = fakeDeps();
    // a request whose URL path makes a route throw is not available at stage 0, so break the logger-free path:
    // make the settings loader (not used by /healthz) irrelevant and force the router to throw via a bad executionContext
    const throwing = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === 'ENVIRONMENT') throw new TypeError('secret detail: user@example.com 10.0.0.1');
        return Reflect.get(target, prop, receiver);
      },
    });
    const res = await handleFetch(new Request('https://seeds.test/healthz'), throwing, f.deps, createExecutionContext());
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe('internal');
    expect(JSON.stringify(body)).not.toContain('secret detail');
    const logged = f.log.lines.join('\n');
    expect(logged).toContain('fetch.unhandled');
    expect(logged).not.toContain('secret detail');
    expect(logged).not.toContain('user@example.com');
  });
});
