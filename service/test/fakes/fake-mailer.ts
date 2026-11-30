import type { MailMessage, MailResult, Mailer } from '../../src/seams/mailer';

/** Keeps every message in a list the test reads; can be told to fail the next sends. */
export class FakeMailer implements Mailer {
  readonly sent: MailMessage[] = [];
  private failures: MailResult[] = [];
  failNext(result: Extract<MailResult, { ok: false }>, times = 1): void {
    for (let i = 0; i < times; i++) this.failures.push(result);
  }
  async send(message: MailMessage): Promise<MailResult> {
    const failure = this.failures.shift();
    if (failure) return failure;
    this.sent.push(message);
    return { ok: true };
  }
}
