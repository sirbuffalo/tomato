// The owner's notice preferences (architecture 27.1): an ORDINARY notice kind can be turned off, a SAFETY kind cannot (it is refused here, and
// `decideNotice()` ignores one that is somehow named). Stage 9 draws the page; this is the data side.
import { ApiError } from '../errors';
import { NOTICE_KINDS, isNoticeKind, kindDef } from '../notices/kinds';
import type { Svc } from './svc';

export function turnOffableKinds(): string[] {
  return NOTICE_KINDS.filter((k) => kindDef(k).class === 'ordinary' && kindDef(k).group !== 'system');
}

export function parseNoticePreferences(text: string): string[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((kind): kind is string => typeof kind === 'string') : [];
  } catch {
    return [];
  }
}

export async function setNotifyOff(svc: Svc, accountId: number, kinds: unknown): Promise<string[]> {
  if (!Array.isArray(kinds) || kinds.length > NOTICE_KINDS.length) throw new ApiError(400, 'bad_request', 'off is a list of notice kinds.', { fields: ['off'] });
  const clean: string[] = [];
  for (const k of kinds) {
    if (typeof k !== 'string' || !isNoticeKind(k)) throw new ApiError(400, 'bad_request', 'That is not a notice kind.', { fields: ['off'] });
    if (kindDef(k).class === 'safety') throw new ApiError(400, 'bad_request', 'Safety notices cannot be turned off.', { fields: ['off'], kind: k });
    if (!clean.includes(k)) clean.push(k);
  }
  await svc.db.prepare('UPDATE accounts SET notify_off = ? WHERE id = ?').bind(JSON.stringify(clean), accountId).run();
  return clean;
}
