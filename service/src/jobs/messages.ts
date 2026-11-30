// The messages on the JOBS queue (architecture section 3: poll, verify, generate).
// DRAFT for stage 0: stage 3 owns the final shape. Jobs are idempotent, so a message carries only ids.

export type JobMessage =
  | { kind: 'poll'; seedId: number }
  | { kind: 'verify'; seedId: number; tag: string; commit: string }
  | { kind: 'generate' }
  | { kind: 'mail' }; // stage 5: send what is due in `outbox_mail` (the only code that calls the Mailer)

export type JobKind = JobMessage['kind'];

function isId(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}
function isText(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

/** Returns the message when it has a known shape, otherwise null. Never throws. */
export function parseJobMessage(body: unknown): JobMessage | null {
  if (typeof body !== 'object' || body === null) return null;
  const m = body as Record<string, unknown>;
  switch (m.kind) {
    case 'poll':
      return isId(m.seedId) ? { kind: 'poll', seedId: m.seedId } : null;
    case 'verify':
      return isId(m.seedId) && isText(m.tag) && isText(m.commit)
        ? { kind: 'verify', seedId: m.seedId, tag: m.tag, commit: m.commit }
        : null;
    case 'generate':
      return { kind: 'generate' };
    case 'mail':
      return { kind: 'mail' };
    default:
      return null;
  }
}
