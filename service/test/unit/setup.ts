// Runs in workerd before each test file.
//
// 1. Each file has its own isolated storage; the real migrations (service/migrations/) are applied to the
//    simulated D1, so the schema under test is the real one.
// 2. NO NETWORK (architecture section 19). Two layers:
//    a. here, `fetch` is replaced by a function that REJECTS, so a test that reaches an unmocked address fails
//       at once with a message that names the host;
//    b. vitest.config.ts sets Miniflare's `outboundService`, which answers 599 to anything that still gets out
//       (a saved reference to the real fetch, for instance).
//    A test that needs "a server" gives the code a fake interface (test/fakes), never a real address.
import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { beforeAll } from 'vitest';

declare global {
  // eslint-disable-next-line no-var
  var __harnessRealFetch: typeof fetch | undefined;
}

globalThis.__harnessRealFetch ??= globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  let host = url;
  try {
    host = new URL(url, 'http://invalid.test').host;
  } catch {
    // keep the raw text
  }
  void init;
  throw new Error(`unmocked network access in a test: fetch(${host}). Use a fake interface from test/fakes.`);
}) as typeof fetch;

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
