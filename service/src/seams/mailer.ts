// Mail goes through this interface (architecture sections 5 and 10). The real adapter (one HTTP API of
// the chosen provider, open question 5) is stage 5; stage 0 has only the interface, a fake and an
// "unconfigured" production default that refuses to send.
//
// Stage 5 sends from the `outbox_mail` table; this is the shape of one send.

export interface MailMessage {
  /** The address as given. Never logged. */
  to: string;
  /** A template name (a code, e.g. "signup_link"); the text lives in the adapter, not in the caller. */
  template: string;
  /** Template data (links, names). Never logged. */
  data: Record<string, string>;
}

export type MailResult = { ok: true } | { ok: false; retryable: boolean; reason: string };

export interface Mailer {
  send(message: MailMessage): Promise<MailResult>;
}
