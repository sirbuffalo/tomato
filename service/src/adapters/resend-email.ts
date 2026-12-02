import type { Mailer } from '../seams/mailer';

const RESEND_EMAIL_URL = 'https://api.resend.com/emails';
type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Resend's API behind the same outbox seam. Never return provider text or credentials. */
export function resendMailer(key: string | undefined, domain: string, fetchFn: FetchLike): Mailer {
  return {
    async send(m) {
      const senderDomain = m.from.slice(m.from.lastIndexOf('@') + 1).toLowerCase();
      if (!key || !domain || !/^[^@\s<>]+@[^@\s<>]+$/.test(m.from) || senderDomain !== domain.toLowerCase()) {
        return { ok: false, retryable: false, reason: 'mail_configuration_invalid' };
      }
      let response: Response;
      try {
        response = await fetchFn(RESEND_EMAIL_URL, {
          // Manual is supported on older Workers compatibility dates too, and never forwards credentials to a redirect target.
          method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000),
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(m.idempotencyKey === undefined ? {} : { 'Idempotency-Key': m.idempotencyKey }) },
          body: JSON.stringify({ from: `Tomato Seeds <${m.from}>`, to: [m.to], subject: m.subject, text: m.text, html: m.html, ...(m.replyTo === undefined ? {} : { reply_to: m.replyTo }) }),
        });
      } catch {
        return { ok: false, retryable: true, reason: 'resend_unavailable' };
      }
      if (!response.ok) {
        let concurrent = false;
        if (response.status === 409) {
          try { const body: unknown = await response.json(); concurrent = typeof body === 'object' && body !== null && (body as { name?: unknown }).name === 'concurrent_idempotent_requests'; } catch { /* fail closed */ }
        }
        return { ok: false, retryable: concurrent || response.status === 408 || response.status === 429 || response.status >= 500, reason: `resend_http_${response.status}` };
      }
      try {
        const body: unknown = await response.json();
        const id = typeof body === 'object' && body !== null ? (body as { id?: unknown }).id : undefined;
        if (typeof id === 'string' && id.length > 0 && id.length <= 256) return { ok: true, messageId: id };
      } catch { /* provider may have accepted the message; retry with the same idempotency key */ }
      return { ok: false, retryable: true, reason: 'resend_invalid_response' };
    },
  };
}
