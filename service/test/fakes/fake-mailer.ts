import type { MailMessage, MailResult, Mailer } from '../../src/seams/mailer';

/** The Cloudflare Email Service event of a hard bounce (shape read from its documentation, 2026-11-30), to give to the mail-event handler. */
export function bounceEvent(recipient: string, kind: 'hard' | 'complaint' | 'soft' = 'hard'): Record<string, unknown> {
  const base = { source: { type: 'email.sending', zoneId: 'test-zone', domain: 'mail.example.test' }, metadata: { eventSchemaVersion: 1 } };
  if (kind === 'complaint') {
    return { ...base, type: 'cf.email.sending.message.complained', payload: { messageId: 'm1', recipient, delivery: { status: 'complained' }, complaint: { type: 'abuse' } } };
  }
  if (kind === 'soft') {
    return { ...base, type: 'cf.email.sending.message.deferred', payload: { messageId: 'm1', recipient, terminal: false, bounce: { type: 'soft', classification: 'temporary_failure' } } };
  }
  return { ...base, type: 'cf.email.sending.message.bounced', payload: { messageId: 'm1', recipient, terminal: true, bounce: { type: 'hard', classification: 'permanent_failure' } } };
}

/** Keeps every message in a list the test reads; can be told to fail the next sends; can make a bounce event for an address. */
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
    return { ok: true, messageId: `fake-${this.sent.length}` };
  }
  /** The messages sent to one address. */
  to(address: string): MailMessage[] {
    return this.sent.filter((m) => m.to === address);
  }
  /** The first link (`https://...`) in the text of the last mail to an address. */
  lastLink(address: string): string {
    const m = this.to(address).at(-1);
    const link = m === undefined ? null : /https?:\/\/\S+/.exec(m.text);
    if (link === null) throw new Error('FakeMailer: no link in a mail to that address');
    return link[0];
  }
  /** A bounce event for an address, as the provider's queue would deliver it. */
  bounce(recipient: string, kind: 'hard' | 'complaint' | 'soft' = 'hard'): Record<string, unknown> {
    return bounceEvent(recipient, kind);
  }
}
