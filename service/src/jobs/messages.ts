// The messages on the JOBS queue (architecture section 3: poll, verify, generate). Stage 3 owns the shape. Jobs are idempotent, so a message
// carries only ids and the few facts the job checks against D1 (a message that no longer agrees with D1 is dropped, never acted on).
//
//   poll      read the tags of one seed. `lease` is the `seeds.lease_until` the producer took (the consumer proceeds only while the seed's lease
//             is still that value or has run out, so two messages for one seed never read it twice at once); `reason` says which trigger sent it
//             (8.3, 8.4); `want` is a version a user asked for (`ask`): it is verified first even when it is older than the backfill cap.
//   verify    check one tag: `tagOid` is the object the ref advertised (what `tags.tag_oid` holds and the fetch wants).
//   generate  write the index (stage 4).
//   mail      send what is due in the outbox (stage 5: the only code that calls the Mailer).

export const POLL_REASONS = ['schedule', 'refresh', 'publish', 'ask', 'view'] as const;
export type PollReason = (typeof POLL_REASONS)[number];

export type JobMessage =
  | { kind: 'poll'; seedId: number; lease: number; reason: PollReason; want?: string }
  | { kind: 'verify'; seedId: number; tag: string; tagOid: string }
  | { kind: 'generate' }
  | { kind: 'mail' }; // stage 5: send what is due in `outbox_mail` (the only code that calls the Mailer)

export type JobKind = JobMessage['kind'];

function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
function isText(v: unknown, max = 64): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= max;
}
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Returns the message when it has a known shape, otherwise null. Never throws. */
export function parseJobMessage(body: unknown): JobMessage | null {
  if (typeof body !== 'object' || body === null) return null;
  const m = body as Record<string, unknown>;
  switch (m.kind) {
    case 'poll': {
      if (!isId(m.seedId)) return null;
      const lease = m.lease === undefined ? 0 : m.lease;
      if (typeof lease !== 'number' || !Number.isSafeInteger(lease) || lease < 0) return null;
      const reason = m.reason === undefined ? 'schedule' : m.reason;
      if (!(POLL_REASONS as readonly unknown[]).includes(reason)) return null;
      const out: JobMessage = { kind: 'poll', seedId: m.seedId, lease, reason: reason as PollReason };
      if (m.want !== undefined) {
        if (!isText(m.want)) return null;
        out.want = m.want;
      }
      return out;
    }
    case 'verify':
      return isId(m.seedId) && isText(m.tag) && typeof m.tagOid === 'string' && OID.test(m.tagOid)
        ? { kind: 'verify', seedId: m.seedId, tag: m.tag, tagOid: m.tagOid }
        : null;
    case 'generate':
      return { kind: 'generate' };
    case 'mail':
      return { kind: 'mail' };
    default:
      return null;
  }
}
