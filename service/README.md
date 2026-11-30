# service/: the seed registry service

A Cloudflare Worker (TypeScript, D1, R2, one Queue, three Cron Triggers). **Read `docs/seed-registry-architecture.md` first**; this folder is built in the
stages of its section 20, each from its brief in section 21. This is **stage 0: the scaffold and the test harness**. Nothing here is deployed, nothing exists on
Cloudflare, and nothing in this folder is part of `dev/test.tom` or of any release.

## Rules of this folder

- **No deploy.** There is no `deploy` script, no `account_id`, no real resource id, no route. `test/node/static/no-deploy.test.ts` fails if one appears. Davis does the
  launch (stage 13).
- **No network in any test.** `npm ci` from the public npm registry is the only networked step; after it everything runs offline.
- **No secret in the repository.** Secrets are named in `src/env.ts` and never given a value. Never run `wrangler login`; never set `CLOUDFLARE_API_TOKEN`.
- **Every number is a setting** (`src/settings.ts`). **Every outside call goes through an interface** (`src/seams/`) **with a fake** (`test/fakes/`).

## Use

```sh
export PATH=$HOME/tools/node-v22.11.0-linux-x64/bin:$PATH   # Node 22 on the build machines
export WRANGLER_SEND_METRICS=false                          # no telemetry
cd service
npm ci                    # the one networked step (public npm registry only)
npm test                  # unit tests in workerd (simulated D1, R2, Queues) + static checks; offline
npm run typecheck         # tsc, strict
npm run lint              # tools/lint.mjs: the rules the type checker cannot see
npm run test:integration  # real git on 127.0.0.1 (grows in stage 2)
npm run test:interop      # the repository's own `tomato` client against the service (grows in stage 4)
npm run dev               # wrangler dev --local on 127.0.0.1:8787, state in .wrangler/state; GET /healthz
```

`API.md` is the contract of the write API (section 7). `NOTES.md` records what each stage decided and could not verify.

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | the Worker: `fetch`, `queue`, `scheduled` entry points that only wire real dependencies |
| `src/app.ts`, `src/router.ts`, `src/routes/` | the `fetch` logic, a small router, one module per route group |
| `src/cron.ts`, `src/jobs/` | the `scheduled` and `queue` logic (no-ops in stage 0) |
| `src/seams/` | the interfaces: `Clock`, `Random`, `Mailer`, `Human`, `TagSource`, `GitFetcher`, `TurnstileApi` |
| `src/adapters/` | the real implementations that exist so far (system clock and random, Turnstile) |
| `src/settings.ts` | every setting with its default in code; the reader |
| `src/log.ts` | structured logging that keeps personal data out |
| `migrations/` | D1 migrations (stage 0: only the `settings` table; stage 1 owns the schema) |
| `test/unit/` | tests that run in workerd; `test/fakes/` the fakes; `test/node/` the Node-side tests (static checks, integration, interop) |
| `tools/` | `no-deploy.mjs` (the guard) and `lint.mjs` |
