// The JOBS queue as an interface (architecture 8.1): the producer side. Production wraps the Queue binding (src/adapters/cloudflare-queue.ts);
// tests use `test/fakes/fake-jobs.ts`, which keeps the messages so a test runs the consumer itself (a test never lets the simulated Queue deliver
// to the production consumer on its own).
import type { JobMessage } from '../jobs/messages';

export interface JobQueue {
  /** Sends the messages (at most 100 per call, the Queue's batch limit; the adapter splits a longer list). `delaySeconds` delays all of them. */
  send(messages: JobMessage[], opts?: { delaySeconds?: number }): Promise<void>;
}

/** Where a message that kept failing goes (the dead-letter queue): a second queue nobody consumes; a reviewer reads it. */
export interface DeadLetters {
  send(message: JobMessage, why: string): Promise<void>;
}
