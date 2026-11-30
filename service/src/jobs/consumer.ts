// The `queue` entry point's logic: one message is one job (architecture section 8.1). Stage 0 parses and
// acknowledges and does nothing else; stage 3 (poll, verify) and stage 4 (generate) fill the cases in.
// A message nobody can ever process is acknowledged and logged (a retry would not fix it); a failure of a
// real job is a `retry()` (stages 3 and 4), and the Queue's dead-letter queue catches what keeps failing.

import type { Deps } from '../deps';
import type { Env } from '../env';
import { makeSvc } from '../auth/svc';
import { handleMailEvent, isMailEvent } from '../mail/events';
import { sendDueMail } from '../mail/outbox';
import { parseJobMessage } from './messages';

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
    if (job.kind === 'mail') {
      // the only code that sends mail: what is due in the outbox (a failure is retried by the Queue, and the 5-minute housekeeping sweeps too)
      try {
        await sendDueMail(await makeSvc(env, deps));
        message.ack();
      } catch (e) {
        deps.log.log('error', 'queue.mail_failed', { error: e });
        message.retry();
      }
      continue;
    }
    deps.log.log('debug', 'queue.noop', { kind: job.kind });
    message.ack();
  }
}
