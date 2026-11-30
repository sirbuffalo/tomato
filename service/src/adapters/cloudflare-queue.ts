// The Queue bindings behind `JobQueue` and `DeadLetters` (src/seams/jobs.ts). `sendBatch` takes at most 100 messages (Cloudflare's limit).
import type { JobMessage } from '../jobs/messages';
import type { DeadLetters, JobQueue } from '../seams/jobs';

const BATCH = 100;

export function cloudflareJobQueue(queue: Queue<JobMessage>): JobQueue {
  return {
    async send(messages, opts = {}) {
      for (let i = 0; i < messages.length; i += BATCH) {
        const chunk = messages.slice(i, i + BATCH).map((body) => (opts.delaySeconds ? { body, delaySeconds: opts.delaySeconds } : { body }));
        await queue.sendBatch(chunk);
      }
    },
  };
}

export function cloudflareDeadLetters(queue: Queue<{ message: JobMessage; why: string }>): DeadLetters {
  return {
    async send(message, why) {
      await queue.send({ message, why });
    },
  };
}
