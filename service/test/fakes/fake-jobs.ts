// The JOBS queue and the dead-letter queue for tests: messages are kept in order, with their delay, and the test runs the consumer on them itself
// (`drain` in test/unit/poll-helpers.ts). Nothing is delivered on its own.
import type { JobMessage } from '../../src/jobs/messages';
import type { DeadLetters, JobQueue } from '../../src/seams/jobs';

export interface Queued {
  body: JobMessage;
  delaySeconds: number;
}

export class FakeJobs implements JobQueue {
  /** Every message ever sent, in order (never emptied). */
  readonly sent: JobMessage[] = [];
  /** The same, with each message's delay (never emptied). */
  readonly history: Queued[] = [];
  /** What has not been delivered yet (`take` empties it). */
  private readonly pending: Queued[] = [];
  private failures = 0;
  /** The next `n` sends throw (a queue that is down). */
  failNext(n = 1): void {
    this.failures += n;
  }
  async send(messages: JobMessage[], opts: { delaySeconds?: number } = {}): Promise<void> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error('fake queue failure');
    }
    for (const body of messages) {
      const q = { body: structuredClone(body), delaySeconds: opts.delaySeconds ?? 0 };
      this.sent.push(q.body);
      this.history.push(q);
      this.pending.push(q);
    }
  }
  /** Takes every message not yet delivered (the test delivers them). */
  take(): JobMessage[] {
    return this.pending.splice(0).map((q) => q.body);
  }
  count(kind: JobMessage['kind']): number {
    return this.history.filter((q) => q.body.kind === kind).length;
  }
}

export class FakeDeadLetters implements DeadLetters {
  readonly sent: { message: JobMessage; why: string }[] = [];
  async send(message: JobMessage, why: string): Promise<void> {
    this.sent.push({ message, why });
  }
}
