// Bounces and complaints (architecture 10.5): Cloudflare Email Service publishes send events through a Queues event subscription. The event of a
// HARD bounce, a complaint, or a rejection because the address is suppressed marks the account `bounced_at`: ordinary notices stop, safety notices are
// still attempted (27.5 rule 6), and the account page shows a banner asking for a working address. A soft bounce (`deferred`) changes nothing.
// Event shapes read from Cloudflare's event-subscription page on 2026-11-30; the page does not say whether the Queue message body is exactly this
// object, so anything that does not parse is IGNORED and logged by type only. The address is looked up by its keyed hash and is never logged.
import { auditStatement } from '../db/audit';
import { emailHash, normalizeEmail } from '../auth/email';
import { unavailable, type Svc } from '../auth/svc';

export type MailEventResult = 'ignored' | 'marked' | 'no_such_account';

const EVENT_PREFIX = 'cf.email.sending.message.';

export function isMailEvent(body: unknown): boolean {
  return typeof body === 'object' && body !== null && typeof (body as { type?: unknown }).type === 'string' && ((body as { type: string }).type).startsWith(EVENT_PREFIX);
}

function terminalKind(body: Record<string, unknown>): 'hard_bounce' | 'complaint' | 'suppressed' | null {
  const payload = typeof body.payload === 'object' && body.payload !== null ? (body.payload as Record<string, unknown>) : {};
  switch (body.type) {
    case `${EVENT_PREFIX}bounced`: {
      const bounce = typeof payload.bounce === 'object' && payload.bounce !== null ? (payload.bounce as Record<string, unknown>) : {};
      return bounce.type === 'hard' || payload.terminal === true ? 'hard_bounce' : null;
    }
    case `${EVENT_PREFIX}complained`:
      return 'complaint';
    case `${EVENT_PREFIX}rejected`: {
      const rej = typeof payload.rejection === 'object' && payload.rejection !== null ? (payload.rejection as Record<string, unknown>) : {};
      return rej.reason === 'suppressed' ? 'suppressed' : null;
    }
    default:
      return null;
  }
}

export async function handleMailEvent(svc: Svc, body: unknown): Promise<MailEventResult> {
  if (typeof body !== 'object' || body === null) return 'ignored';
  const event = body as Record<string, unknown>;
  const kind = terminalKind(event);
  const recipient = typeof event.payload === 'object' && event.payload !== null ? (event.payload as { recipient?: unknown }).recipient : undefined;
  if (kind === null || typeof recipient !== 'string') {
    svc.deps.log.log('debug', 'mail.event_ignored', { eventType: typeof event.type === 'string' ? event.type.slice(0, 64) : 'unknown' });
    return 'ignored';
  }
  const n = normalizeEmail(recipient, svc.settings);
  const hash = n === null ? null : await emailHash(svc.env.EMAIL_HMAC_KEY, n);
  if (n === null) return 'ignored';
  if (hash === null) throw unavailable();
  const now = svc.now();
  const row = await svc.db.prepare('UPDATE accounts SET bounced_at = ? WHERE email_hash = ? AND bounced_at IS NULL RETURNING id').bind(now, hash).first<{ id: number }>();
  if (row === null) return 'no_such_account';
  await auditStatement(svc.db, { at: now, actorKind: 'system', actorId: null, action: 'mail.bounced', target: `account:${row.id}`, detail: { kind } }).run();
  return 'marked';
}
