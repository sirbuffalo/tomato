// The `queue` entry point's logic: one message is one job (architecture section 8.1). Stage 0 parses and
// acknowledges and does nothing else; stage 3 (poll, verify) and stage 4 (generate) fill the cases in.
// A message nobody can ever process is acknowledged and logged (a retry would not fix it); a failure of a
// real job is a `retry()` (stages 3 and 4), and the Queue's dead-letter queue catches what keeps failing.

import type { Deps } from '../deps';
import type { Env } from '../env';
import { parseJobMessage } from './messages';

export async function handleQueue(batch: MessageBatch<unknown>, _env: Env, deps: Deps): Promise<void> {
  for (const message of batch.messages) {
    const job = parseJobMessage(message.body);
    if (job === null) {
      deps.log.log('error', 'queue.message_invalid', { queue: batch.queue, attempts: message.attempts });
      message.ack();
      continue;
    }
    deps.log.log('debug', 'queue.noop', { kind: job.kind });
    message.ack();
  }
}
