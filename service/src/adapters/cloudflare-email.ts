// The Cloudflare Email Service adapter behind `Mailer` (architecture 10.5, D173a). A Worker binding: NO API key in code. The binding is
// `[[send_email]] name = "EMAIL"` in the production configuration (a comment in wrangler.toml shows it; Davis adds it at launch, 26.2).
// Shape read from Cloudflare's Workers API page on 2026-11-30: `env.EMAIL.send({ to, from, subject, html, text, replyTo })` returns
// `{ messageId }`; a failure is an Error with a `code` (E_...); an argument that does not fit the interface is a TypeError with no code.
// It sends exactly: to, from, subject, html, text (and replyTo only when one is set). It NEVER logs or returns the provider's message
// text (it may quote the address): the reason is the code word.
import type { MailMessage, MailResult, Mailer } from '../seams/mailer';

export interface EmailSendResult {
  messageId: string;
}
export interface EmailBinding {
  send(message: { to: string; from: string; subject: string; html: string; text: string; replyTo?: string }): Promise<EmailSendResult>;
}

/** Codes that mean "try again later" (a limit, a service that is not ready, a provider fault). The documentation does not mark them; this is the reading. */
const RETRYABLE = new Set(['E_RATE_LIMIT_EXCEEDED', 'E_DAILY_LIMIT_EXCEEDED', 'E_INTERNAL_SERVER_ERROR', 'E_EMAIL_SENDING_NOT_READY', 'E_DELIVERY_FAILED']);
/** Codes that mean the recipient address cannot receive mail: the account is marked bounced. */
const ADDRESS_BOUNCED = new Set(['E_RECIPIENT_SUPPRESSED']);

export function cloudflareEmailMailer(binding: EmailBinding | undefined): Mailer {
  return {
    async send(m: MailMessage): Promise<MailResult> {
      if (binding === undefined) return { ok: false, retryable: false, reason: 'mail_binding_missing' };
      const message: Parameters<EmailBinding['send']>[0] = { to: m.to, from: m.from, subject: m.subject, html: m.html, text: m.text };
      if (m.replyTo !== undefined && m.replyTo !== '') message.replyTo = m.replyTo;
      try {
        const r = await binding.send(message);
        return typeof r?.messageId === 'string' ? { ok: true, messageId: r.messageId.slice(0, 256) } : { ok: true };
      } catch (e) {
        const code = typeof (e as { code?: unknown })?.code === 'string' ? ((e as { code: string }).code) : null;
        if (code === null) return { ok: false, retryable: false, reason: 'bad_message' };
        const reason = /^E_[A-Z_]{3,60}$/.test(code) ? code.toLowerCase() : 'unknown_error';
        if (ADDRESS_BOUNCED.has(code)) return { ok: false, retryable: false, reason, addressBounced: true };
        return { ok: false, retryable: RETRYABLE.has(code) || !/^E_(VALIDATION|FIELD|TOO_MANY|SENDER|RECIPIENT|ACCOUNT|CONTENT|HEADER)/.test(code), reason };
      }
    },
  };
}
