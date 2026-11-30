// decideNotice(): the pure decision of section 27.5 (D174a). No I/O: the caller passes the existing `notices` row, the
// counters it read, and the settings, and applies the Decision (writes the row, queues the mail, writes the audit row).
//
// What it decides, in this order:
//   - a resolution ("working again") only when an earlier problem notice was sent for that subject (27.2 step 4);
//   - one notice per (account, kind, subject, state): the same problem in the same state is never mailed twice (rule 1);
//     a different state is a new notice;
//   - a reminder only for an unresolved seed-health problem, after notice_reminder_days, at most notice_reminder_max (rule 2);
//   - ordinary notices: preference off -> suppress; bounced address -> suppress; over the account's day -> suppress as
//     throttled; over the global day -> defer to the next day; over the account's hour -> fold into a digest (rule 3);
//   - safety notices: never turned off, digested, throttled or delayed; a bounced address is still tried; past the global
//     safety ceiling they are STILL sent and `alarm` is set (rule 3, 4, 6).
// The audit object (rule 5) holds the account id, kind, subject and a reason code: never an address or the text.

import type { Settings } from '../settings';
import { type NoticeKind, kindDef } from './kinds';

export type NoticeAction = 'send' | 'suppress' | 'digest' | 'remind' | 'defer';
export type NoticeReason =
  | 'duplicate'
  | 'preference'
  | 'throttled'
  | 'bounced'
  | 'not_due'
  | 'reminder_limit'
  | 'no_earlier_notice';

/** The existing `notices` row of (account, kind, subject, state), as stored. */
export interface ExistingNotice {
  firstSentAt: number;
  lastSentAt: number;
  reminders: number;
  resolvedAt: number | null;
}

export interface NoticeRequest {
  accountId: number;
  kind: NoticeKind;
  subjectKey: string;
  /** The state of the problem; a different state is a new notice. */
  stateKey: string;
}

export interface DecideInput {
  notice: NoticeRequest;
  /** Unix seconds. */
  now: number;
  existing: ExistingNotice | null;
  /** For a resolution kind: was a warning or unreachable notice ever sent for this subject? */
  earlierProblemSent: boolean;
  /** accounts.notify_off: the ordinary kinds the owner turned off. Safety kinds named here are ignored. */
  notifyOff: readonly string[];
  /** accounts.bounced_at */
  bouncedAt: number | null;
  counters: {
    accountSentLastHour: number;
    accountSentToday: number;
    globalOrdinaryToday: number;
    globalSafetyToday: number;
  };
  settings: Settings;
}

export interface NoticeAudit {
  action: 'notice.sent' | 'notice.suppressed' | 'notice.digested';
  accountId: number;
  kind: NoticeKind;
  subject: string;
  reason?: NoticeReason;
  /** The number of this reminder (1-based), only for a reminder. */
  reminder?: number;
}

export interface Decision {
  action: NoticeAction;
  reason?: NoticeReason;
  /** A safety notice went out past the global ceiling: an alarm for the reviewers' page, never a silent stop. */
  alarm?: boolean;
  /** For 'remind': the new value of notices.reminders. */
  reminderNumber?: number;
  audit: NoticeAudit;
}

const DAY = 86_400;

export function decideNotice(input: DecideInput): Decision {
  const { notice, now, existing, settings, counters } = input;
  const def = kindDef(notice.kind);
  const base = { accountId: notice.accountId, kind: notice.kind, subject: notice.subjectKey };

  const suppress = (reason: NoticeReason): Decision => ({
    action: 'suppress',
    reason,
    audit: { action: 'notice.suppressed', ...base, reason },
  });

  // A resolution is only sent when a problem notice went out before.
  if (def.resolves.length > 0 && !input.earlierProblemSent) return suppress('no_earlier_notice');

  let reminder: number | undefined;
  if (existing !== null) {
    // The same problem in the same state: never mailed twice, except a gentle reminder of an unresolved health problem.
    if (!def.reminds || existing.resolvedAt !== null) return suppress('duplicate');
    const max = settings.get('notice_reminder_max');
    if (existing.reminders >= max) return suppress('reminder_limit');
    if (now - existing.lastSentAt < settings.get('notice_reminder_days') * DAY) return suppress('not_due');
    reminder = existing.reminders + 1;
  }

  const sent = (alarm: boolean): Decision => {
    const action: NoticeAction = reminder === undefined ? 'send' : 'remind';
    const audit: NoticeAudit = { action: 'notice.sent', ...base };
    if (reminder !== undefined) audit.reminder = reminder;
    const d: Decision = { action, audit };
    if (alarm) d.alarm = true;
    if (reminder !== undefined) d.reminderNumber = reminder;
    return d;
  };

  if (def.class === 'safety') {
    // Never turned off, digested, throttled or delayed. A bounced address is still tried (it may be the only warning).
    const ceiling = settings.get('notice_safety_global_per_day');
    const alarm = notice.kind !== 'safety_ceiling_alarm' && counters.globalSafetyToday >= ceiling;
    return sent(alarm);
  }

  // Ordinary.
  if (input.notifyOff.includes(notice.kind)) return suppress('preference');
  if (input.bouncedAt !== null) return suppress('bounced');
  if (counters.accountSentToday >= settings.get('notice_account_per_day')) return suppress('throttled');
  if (counters.globalOrdinaryToday >= settings.get('notice_global_per_day')) {
    // Waits until the next day: the caller leaves it queued; the audit row says it was held back.
    return { action: 'defer', reason: 'throttled', audit: { action: 'notice.suppressed', ...base, reason: 'throttled' } };
  }
  if (notice.kind !== 'notice_digest' && counters.accountSentLastHour >= settings.get('notice_account_per_hour')) {
    return { action: 'digest', audit: { action: 'notice.digested', ...base } };
  }
  return sent(false);
}
