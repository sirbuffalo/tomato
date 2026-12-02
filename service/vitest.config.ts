import path from 'node:path';
import { readFileSync } from 'node:fs';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Four projects (architecture section 19):
//   unit        runs in workerd, with simulated D1, R2 and Queues on the local disk. `npm test`.
//   static      plain Node, reads files only: the no-deploy guard, the settings table against the doc. `npm test`.
//   integration plain Node, real `git` on 127.0.0.1 (stage 2 onwards). `npm run test:integration`.
//   interop     plain Node, the repository's own `tomato` client against the service (stage 4 onwards). `npm run test:interop`.
//
// No test may reach a network address: the unit project replaces every outbound fetch of the Worker with a
// function that fails (see `outboundService` below and test/unit/no-network.test.ts).

const migrations = await readD1Migrations(path.join(import.meta.dirname, 'migrations'));

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: './wrangler.toml' },
            miniflare: {
              bindings: { TEST_MIGRATIONS: migrations, ENVIRONMENT: 'test' },
              // Every outbound request of the Worker (and of the tests, which run in the same isolate) lands here.
              // Nothing is allowed through: a test that needs a "server" gives the code a fake interface instead.
              outboundService: (request: Request) =>
                new Response(`unmocked outbound request blocked by the test harness: ${new URL(request.url).host}`, {
                  status: 599,
                }),
            },
          }),
        ],
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
          setupFiles: ['./test/unit/setup.ts'],
        },
      },
      {
        test: { name: 'static', include: ['test/node/static/**/*.test.ts'], environment: 'node' },
      },
      {
        // Match the origin's esbuild binary loader when Node runs the unbundled origin tests.
        plugins: [{
          name: 'woff2-binary',
          enforce: 'pre',
          load(id) {
            if (!id.endsWith('.woff2')) return;
            return `export default Uint8Array.from(Buffer.from(${JSON.stringify(readFileSync(id).toString('base64'))}, 'base64'));`;
          },
        }],
        test: { name: 'integration', include: ['test/node/integration/**/*.test.ts'], environment: 'node', testTimeout: 60_000 },
      },
      {
        test: { name: 'interop', include: ['test/node/interop/**/*.test.ts'], environment: 'node', testTimeout: 120_000 },
      },
    ],
  },
});
