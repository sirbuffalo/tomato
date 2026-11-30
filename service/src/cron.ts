// The `scheduled` entry point's logic. Three Cron Triggers (architecture section 8.1), told apart by their
// cron string, which must equal the one in wrangler.toml (a test checks that the two files agree).
// Stage 0: each job is a no-op that logs; stage 3 (tick, housekeeping) and stage 11 (backup) fill them.

import { housekeepAccounts } from './auth/housekeeping';
import { makeSvc } from './auth/svc';
import type { Deps } from './deps';
import type { Env } from './env';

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
  if (job === 'housekeeping') {
    // stage 5: the account side's tidying (expired links, sessions, the sealed outbox, mail that is due, digests); stages 3 and 11 add theirs
    await housekeepAccounts(await makeSvc(env, deps));
    deps.log.log('debug', 'cron.housekeeping_done', { job });
    return;
  }
  deps.log.log('debug', 'cron.noop', { job });
}
