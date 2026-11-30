// The `scheduled` entry point's logic. Three Cron Triggers (architecture section 8.1), told apart by their
// cron string, which must equal the one in wrangler.toml (a test checks that the two files agree).
// Stage 3 fills the tick and housekeeping (src/poll/tick.ts); the backup is stage 11's and still a no-op.

import { housekeepAccounts } from './auth/housekeeping';
import { makeSvc } from './auth/svc';
import type { Deps } from './deps';
import type { Env } from './env';
import { housekeeping, pollTick } from './poll/tick';

export const CRON_TICK = '* * * * *';
export const CRON_HOUSEKEEPING = '*/5 * * * *';
export const CRON_BACKUP = '17 3 * * *';

export type CronJob = 'poll_tick' | 'housekeeping' | 'backup';

export function cronJob(cron: string): CronJob | null {
  switch (cron) {
    case CRON_TICK:
      return 'poll_tick';
    case CRON_HOUSEKEEPING:
      return 'housekeeping';
    case CRON_BACKUP:
      return 'backup';
    default:
      return null;
  }
}

export async function handleScheduled(controller: ScheduledController, env: Env, deps: Deps): Promise<void> {
  const job = cronJob(controller.cron);
  if (job === null) {
    deps.log.log('warn', 'cron.unknown', { cron: controller.cron });
    return;
  }
  switch (job) {
    case 'poll_tick': {
      const r = await pollTick(deps, env.DB);
      if (r.sent > 0 || r.queueFull) deps.log.log('info', 'cron.poll_tick', { ...r });
      return;
    }
    case 'housekeeping': {
      // stage 5: the account side's tidying (expired links, sessions, the sealed outbox, mail that is due, digests); stage 3: the poller's
      // (retries that are due, the health sweep, pending seeds past their time, the generate safety net, the storage measure); stage 11 adds its own
      await housekeepAccounts(await makeSvc(env, deps));
      const r = await housekeeping(deps, env);
      deps.log.log('info', 'cron.housekeeping', { retried: r.retried, unreachable: r.unreachable, withdrawn: r.withdrawn, generate: r.generateQueued });
      return;
    }
    case 'backup':
      deps.log.log('debug', 'cron.noop', { job });
      return;
  }
}
