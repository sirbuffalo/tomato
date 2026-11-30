import type { JobMessage } from '../../src/jobs/messages';

/** The Queue producer: keeps every message a request sent. */
export class FakeJobs {
  readonly sent: JobMessage[] = [];
  async send(message: JobMessage): Promise<void> {
    this.sent.push(message);
  }
}
