// The Worker: one project, one deployment, three entry points (architecture section 3).
// Each dispatches to a module that takes its dependencies as an argument, so tests call the modules with
// fakes (test/fakes) and the entry points only wire the real ones.

import { handleFetch } from './app';
import { handleScheduled } from './cron';
import { productionDeps } from './deps';
import type { Env } from './env';
import { handleQueue } from './jobs/consumer';

export default {
  fetch(request, env, ctx) {
    return handleFetch(request, env, productionDeps(env), ctx);
  },
  queue(batch, env) {
    return handleQueue(batch, env, productionDeps(env));
  },
  scheduled(controller, env) {
    return handleScheduled(controller, env, productionDeps(env));
  },
} satisfies ExportedHandler<Env>;
