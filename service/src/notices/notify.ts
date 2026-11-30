// The Notifier (architecture 27, D174a; stage 5 owns it): turns "this happened to an account" into the statements that record it, in the SAME batch
// as the change itself, so a change without its notice cannot be committed. It reads what `decideNotice()` needs, asks it (pure), and returns:
//   - the `notices` row (one per problem: never the address or the text),
//   - the `outbox_mail` row (address and data sealed, erased when sent),
//   - the audit row of 27.5 rule 5 (`notice.sent`, `notice.suppressed`, `notice.digested`: the account id, the kind, the subject; NEVER the address or text).
// A notice goes to the account's VERIFIED address only, never to a provider's address.
import { isoDate } from '../auth/dates';
import { auditStatement } from '../db/audit';
import type { Svc } from '../auth/svc';
import { outboxStatement } from '../mail/outbox';
import { decideNotice, type Decision } from './decide';
import { type NoticeKind, isNoticeKind, kindDef } from './kinds';

export interface NoticeInput {
  accountId: number;
  kind: NoticeKind;
  /** What it is about (a seed's owner/name, a token's public id, a provider name). */
  subjectKey: string;
  /** The state of the problem: a different state is a new notice. */
  stateKey: string;
  /** The fields of the template of this kind (and no others). */
  fields: Record<string, string>;
}

const DAY = 86_400;

interface AccountRow {
  email: string | null;
  email_verified_at: number | null;
  status: string;
  notify_off: string;
  bounced_at: number | null;
}

function parseOff(text: string): string[] {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** The statements for one notice (possibly none: a deleted account has no address). The decision is returned for tests and for callers that want it. */
export async function noticeStatements(svc: Svc, input: NoticeInput): Promise<{ statements: D1PreparedStatement[]; decision: Decision | null }> {
  const now = svc.now();
  const acct = await svc.db
    .prepare('SELECT email, email_verified_at, status, notify_off, bounced_at FROM accounts WHERE id = ?')
    .bind(input.accountId)
    .first<AccountRow>();
  if (acct === null || acct.email === null || acct.status === 'deleted') return { statements: [], decision: null };
  const def = kindDef(input.kind);
  const existing = await svc.db
    .prepare('SELECT first_sent_at, last_sent_at, reminders, resolved_at FROM notices WHERE account_id = ? AND kind = ? AND subject_key = ? AND state_key = ?')
    .bind(input.accountId, input.kind, input.subjectKey, input.stateKey)
    .first<{ first_sent_at: number; last_sent_at: number; reminders: number; resolved_at: number | null }>();
  let earlier = false;
  if (def.resolves.length > 0) {
    for (const k of def.resolves) {
      const r = await svc.db.prepare("SELECT 1 AS x FROM notices WHERE account_id = ? AND kind = ? AND subject_key = ? AND status = 'sent' LIMIT 1").bind(input.accountId, k, input.subjectKey).first();
      if (r !== null) earlier = true;
    }
  }
  const hourAgo = now - 3600;
  const dayStart = now - (now % DAY);
  const sentSince = async (since: number): Promise<number> =>
    (await svc.db.prepare("SELECT COUNT(*) AS n FROM notices WHERE account_id = ? AND status = 'sent' AND last_sent_at > ?").bind(input.accountId, since).first<{ n: number }>())?.n ?? 0;
  const counters = {
    accountSentLastHour: await sentSince(hourAgo),
    accountSentToday: await sentSince(dayStart),
    globalOrdinaryToday: await countGlobal(svc, now, 'ordinary'),
    globalSafetyToday: await countGlobal(svc, now, 'safety'),
  };
  const decision = decideNotice({
    notice: { accountId: input.accountId, kind: input.kind, subjectKey: input.subjectKey, stateKey: input.stateKey },
    now,
    existing: existing === null ? null : { firstSentAt: existing.first_sent_at, lastSentAt: existing.last_sent_at, reminders: existing.reminders, resolvedAt: existing.resolved_at },
    earlierProblemSent: earlier,
    notifyOff: parseOff(acct.notify_off),
    bouncedAt: acct.bounced_at,
    counters,
    settings: svc.settings,
  });
  const statements: D1PreparedStatement[] = [];
  const upsert = (status: 'sent' | 'suppressed' | 'digested'): D1PreparedStatement =>
    svc.db
      .prepare(
        'INSERT INTO notices (account_id, kind, subject_key, state_key, first_sent_at, last_sent_at, reminders, status) VALUES (?, ?, ?, ?, ?, ?, 0, ?) ON CONFLICT (account_id, kind, subject_key, state_key) DO NOTHING',
      )
      .bind(input.accountId, input.kind, input.subjectKey, input.stateKey, now, now, status);
  const mail = (notBefore?: number) => outboxStatement(svc, { accountId: input.accountId, to: acct.email as string, template: input.kind, data: input.fields, ...(notBefore === undefined ? {} : { notBefore }) });

  switch (decision.action) {
    case 'send':
      statements.push(upsert('sent'), await mail());
      break;
    case 'remind':
      statements.push(
        svc.db
          .prepare('UPDATE notices SET last_sent_at = ?, reminders = ? WHERE account_id = ? AND kind = ? AND subject_key = ? AND state_key = ?')
          .bind(now, decision.reminderNumber ?? 1, input.accountId, input.kind, input.subjectKey, input.stateKey),
        await mail(),
      );
      break;
    case 'digest':
      statements.push(upsert('digested'));
      break;
    case 'defer':
      statements.push(upsert('sent'), await mail(now - (now % DAY) + DAY));
      break;
    case 'suppress':
      // a suppressed notice of a kind the owner turned off, a bounced address or a day's throttle is remembered (so it is not retried
      // as new); a duplicate, a reminder not due and the like already have their row
      if (existing === null && decision.reason !== 'no_earlier_notice') statements.push(upsert('suppressed'));
      break;
  }
  statements.push(
    auditStatement(svc.db, {
      at: now,
      actorKind: 'system',
      actorId: null,
      action: decision.audit.action,
      target: `account:${input.accountId}`,
      detail: { kind: decision.audit.kind, subject: decision.audit.subject, ...(decision.audit.reason === undefined ? {} : { reason: decision.audit.reason }), ...(decision.alarm === true ? { alarm: 'safety_ceiling' } : {}) },
    }),
  );
  return { statements, decision };
}

async function countGlobal(svc: Svc, now: number, cls: 'ordinary' | 'safety'): Promise<number> {
  // the notices of today, by kind (one grouped query); the class of each kind is known in code, the table holds only kind names
  const rows = await svc.db
    .prepare("SELECT kind, COUNT(*) AS n FROM notices WHERE status = 'sent' AND last_sent_at > ? GROUP BY kind")
    .bind(now - (now % DAY))
    .all<{ kind: string; n: number }>();
  let n = 0;
  for (const r of rows.results) if (isNoticeKind(r.kind) && kindDef(r.kind).class === cls) n += r.n;
  return n;
}

/**
 * Folds the notices an account had held back (`digested`, over the hour's limit) into ONE digest mail, once `notice_digest_gap_s` has passed since
 * the oldest. Returns how many digests were queued. Called by the housekeeping run.
 */
export async function queueDigests(svc: Svc): Promise<number> {
  const now = svc.now();
  const gap = svc.settings.get('notice_digest_gap_s');
  const accounts = await svc.db
    .prepare("SELECT account_id, MIN(first_sent_at) AS oldest, COUNT(*) AS n FROM notices WHERE status = 'digested' AND digest_sent_at IS NULL GROUP BY account_id HAVING MIN(first_sent_at) <= ? LIMIT ?")
    .bind(now - gap, svc.settings.get('housekeeping_delete_batch'))
    .all<{ account_id: number; oldest: number; n: number }>();
  let queued = 0;
  for (const a of accounts.results) {
    const rows = await svc.db
      .prepare("SELECT kind, subject_key FROM notices WHERE account_id = ? AND status = 'digested' AND digest_sent_at IS NULL ORDER BY id LIMIT 50")
      .bind(a.account_id)
      .all<{ kind: string; subject_key: string }>();
    const summary = rows.results.map((r) => `${r.kind}: ${r.subject_key}`).join('; ');
    const date = isoDate(now);
    const n = noticeStatements(svc, {
      accountId: a.account_id,
      kind: 'notice_digest',
      subjectKey: 'digest',
      stateKey: String(now),
      fields: { count: String(a.n), summary, date },
    });
    const { statements } = await n;
    if (statements.length === 0) continue;
    await svc.db.batch([
      ...statements,
      svc.db.prepare("UPDATE notices SET digest_sent_at = ? WHERE account_id = ? AND status = 'digested' AND digest_sent_at IS NULL").bind(now, a.account_id),
    ]);
    queued++;
  }
  return queued;
}
