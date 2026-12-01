// Mail goes through this interface (architecture sections 5 and 10.5). The ONLY caller is the outbox sender (src/mail/outbox.ts): a
// route queues a row in `outbox_mail` in the transaction of the act that causes it, and the sender renders the template and calls `send`.
// The adapter knows nothing about templates or accounts: it sends one finished message. The real one is Cloudflare Email Service
// (src/adapters/cloudflare-email.ts); the fallback, if that proves unreliable, is one more small adapter with no change to a caller.

export interface MailMessage {
  /** The address as given. Never logged. */
  to: string;
  /** The visible sender (`mail.from`, a setting). */
  from: string;
  /** Optional reply-to (`mail.reply_to`, a setting; none by default). */
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  /** Stable, opaque identifier for retry deduplication where a provider supports it. */
  idempotencyKey?: string;
}

export type MailResult =
  | { ok: true; messageId?: string }
  | {
      ok: false;
      /** True when trying again later may work (a limit, a provider outage); false when this mail can never be sent. */
      retryable: boolean;
      /** A code word, never the provider's text (it may quote the address). */
      reason: string;
      /** True when the provider says the ADDRESS cannot receive mail (suppressed, bounced): the account is marked `bounced_at`. */
      addressBounced?: boolean;
    };

export interface Mailer {
  send(message: MailMessage): Promise<MailResult>;
}
