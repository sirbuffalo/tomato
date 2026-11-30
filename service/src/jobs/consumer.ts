// The `queue` entry point's logic: one message is one job (architecture section 8.1).
//   poll      src/poll/poll.ts      (the tag rules of 4.4, the schedule of 8.3, health of 27.2)
//   verify    src/poll/verify-job.ts (stage 2's verifier, and what the poller owes around it)
//   generate  src/registry/generate.ts
//   mail      stage 5: the outbox sender
// A send event of the mail provider (a bounce, a complaint) arrives on the same consumer (stage 5, 10.5) and is handled first.
// A message nobody can ever process is acknowledged and logged (a retry would not fix it). A job that THROWS is retried by the Queue with a
// growing delay (`queue_retry_base_s`, doubled), and after `queue_max_retries` retries it is put on the dead-letter queue and acknowledged (the
// Queue's own `max_retries` in wrangler.toml is a backstop above the setting). A job's ordinary outcomes (a failed read, a rejected tag) are
// not throws: they are recorded in D1 and acknowledged.
import type { Deps } from '../deps';
import type { Env } from '../env';
import { isErrorCode } from '../error-codes';
import { ApiError } from '../errors';
import { makeSvc } from '../auth/svc';
import { handleMailEvent, isMailEvent } from '../mail/events';
import { sendDueMail } from '../mail/outbox';
import { pollSeed } from '../poll/poll';
import { generate } from '../registry/generate';
import { verifyJob } from '../poll/verify-job';
import { type JobMessage, parseJobMessage } from './messages';

/** One job. `env` needs DB and INDEX for the poller's jobs; the mail job needs the rest of Env (the sealing key). */
export async function runJob(job: JobMessage, env: Pick<Env, 'DB' | 'INDEX'> & Partial<Env>, deps: Deps): Promise<unknown> {
  switch (job.kind) {
    case 'poll':
      return pollSeed(deps, env.DB, job.want === undefined ? { seedId: job.seedId, lease: job.lease, reason: job.reason } : { seedId: job.seedId, lease: job.lease, reason: job.reason, want: job.want });
    case 'verify':
      return verifyJob(deps, { DB: env.DB, INDEX: env.INDEX }, { seedId: job.seedId, tag: job.tag, tagOid: job.tagOid });
    case 'generate':
      return generate(env, deps);
    case 'mail':
      // the only code that sends mail: what is due in the outbox (the 5-minute housekeeping sweeps too)
      return sendDueMail(await makeSvc(env as Env, deps));
  }
}

export async function handleQueue(batch: MessageBatch<unknown>, env: Env, deps: Deps): Promise<void> {
  for (const message of batch.messages) {
    // a send event of the mail provider (bounce, complaint): the queue of the event subscription (10.5)
    if (isMailEvent(message.body)) {
      try {
        await handleMailEvent(await makeSvc(env, deps), message.body);
        message.ack();
      } catch (e) {
        deps.log.log('error', 'queue.mail_event_failed', { error: e });
        message.retry();
      }
      continue;
    }
    const job = parseJobMessage(message.body);
    if (job === null) {
      deps.log.log('error', 'queue.message_invalid', { queue: batch.queue, attempts: message.attempts });
      message.ack();
      continue;
    }
    try {
      await runJob(job, env, deps);
      message.ack();
    } catch (e) {
      const settings = await deps.loadSettings();
      const retries = message.attempts - 1;
      const why = e instanceof ApiError && isErrorCode(e.code) ? e.code : e instanceof Error ? e.name : 'unknown';
      deps.log.log('error', 'queue.job_failed', { kind: job.kind, attempts: message.attempts, error: why });
      if (retries >= settings.get('queue_max_retries')) {
        await deps.deadLetters.send(job, why);
        message.ack();
      } else {
        message.retry({ delaySeconds: Math.min(43_200, settings.get('queue_retry_base_s') * 2 ** retries) });
      }
    }
  }
}
