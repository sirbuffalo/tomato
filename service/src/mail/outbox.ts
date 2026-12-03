// The outbox (architecture 5 `outbox_mail`, 10.5): mail is QUEUED in the same transaction as the act that causes it, and SENT by the one function
// below, which is the only code that calls the Mailer (a test greps for it). The address and the data (which holds a raw link, for a link mail) are
// SEALED in the row (AES-GCM under a subkey of SEAL_KEY) and ERASED when the mail is sent, when it is given up, and in any case after
// `outbox_retention_days`: so a raw link token is never stored readable, not even for the minutes before it goes.
import { recipientEmailHash } from '../auth/email';
import { sha256Hex } from '../crypto/hash';
import type { Svc } from '../auth/svc';
import { requireSealer } from '../auth/svc';
import { renderBrandedMail, renderMail, type MailTemplateName } from './templates';

interface SealedRecipient {
  to: string;
  requestRef?: string;
  layoutVersion?: 2;
}

export interface QueuedMail {
  /** The account the mail is about (for the per-account bound and to mark a bounce); null for a mail to an address with no account. */
  accountId: number | null;
  /** The address as given. Sealed in the row. */
  to: string;
  template: MailTemplateName;
  /** The fields of the template (a link mail's `link` is the raw one-time link). Sealed in the row. */
  data: Record<string, string>;
  /** Not before this time (a deferred ordinary notice waits for the next day). */
  notBefore?: number;
}

/** The statement that queues one mail. Put it in the batch of the act that causes it. */
export async function outboxStatement(svc: Svc, mail: QueuedMail): Promise<D1PreparedStatement> {
  const sealer = requireSealer(svc);
  const now = svc.now();
  // A row keeps its renderer and public reference for its lifetime, including retries after an upgrade.
  const recipient: SealedRecipient = { to: mail.to, requestRef: svc.deps.random.hex(8), layoutVersion: 2 };
  return svc.db
    .prepare('INSERT INTO outbox_mail (account_id, to_sealed, template, data_sealed, status, next_attempt_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(mail.accountId, await sealer.seal('outbox', recipient), mail.template, await sealer.seal('outbox', mail.data), 'queued', mail.notBefore ?? 0, now);
}

/** Asks the queue to run the sender soon. Never fails the caller: the 5-minute housekeeping run sweeps what a lost message left. */
export async function kickMail(svc: Svc): Promise<void> {
  try {
    await svc.deps.jobs.send([{ kind: 'mail' }]);
  } catch (e) {
    svc.deps.log.log('warn', 'mail.kick_failed', { error: e });
  }
}

export interface SendSummary {
  sent: number;
  retry: number;
  dead: number;
}

interface Claimed {
  id: number;
  account_id: number | null;
  to_sealed: string | null;
  data_sealed: string | null;
  template: string;
  attempts: number;
}

/** Sends what is due, at most `outbox_send_batch` mails. Safe to run twice at once: a mail is CLAIMED by one conditional UPDATE. */
export async function sendDueMail(svc: Svc): Promise<SendSummary> {
  const now = svc.now();
  const s = svc.settings;
  const summary: SendSummary = { sent: 0, retry: 0, dead: 0 };
  const due = await svc.db
    .prepare("SELECT id FROM outbox_mail WHERE status IN ('queued', 'failed', 'sending') AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?")
    .bind(now, s.get('outbox_send_batch'))
    .all<{ id: number }>();
  if (due.results.length === 0) return summary;
  const sealer = requireSealer(svc);
  for (const { id } of due.results) {
    // the claim: only one runner wins a row; a mail left "sending" past the lease is claimed again
    const row = await svc.db
      .prepare(
        "UPDATE outbox_mail SET status = 'sending', attempts = attempts + 1, next_attempt_at = ? WHERE id = ? AND status IN ('queued', 'failed', 'sending') AND next_attempt_at <= ? RETURNING id, account_id, to_sealed, data_sealed, template, attempts",
      )
      .bind(now + s.get('outbox_lease_s'), id, now)
      .first<Claimed>();
    if (row === null) continue;
    const dead = async (): Promise<void> => {
      await svc.db.prepare("UPDATE outbox_mail SET status = 'dead', to_sealed = NULL, data_sealed = NULL WHERE id = ? AND data_sealed IS ? AND attempts = ?").bind(row.id, row.data_sealed, row.attempts).run();
      summary.dead++;
    };
    const to = row.to_sealed === null ? null : await sealer.open<SealedRecipient>('outbox', row.to_sealed);
    const data = row.data_sealed === null ? null : await sealer.open<Record<string, string>>('outbox', row.data_sealed);
    if (to === null || data === null || typeof to.to !== 'string') {
      svc.deps.log.log('error', 'mail.unreadable', { id: row.id });
      await dead();
      continue;
    }
    let rendered;
    try {
      rendered = to.layoutVersion === 2 ? renderBrandedMail(row.template, data, to.requestRef) : renderMail(row.template, data, to.requestRef);
    } catch (e) {
      svc.deps.log.log('error', 'mail.template_refused', { id: row.id, template: row.template, error: e });
      await dead();
      continue;
    }
    const replyTo = s.get('mail.reply_to');
    const result = await svc.deps.mailer.send({
      to: to.to,
      from: s.get('mail.from'),
      ...(replyTo === '' ? {} : { replyTo }),
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
      // Both sealed values have random nonces; this stays stable for retries without exposing an address or link.
      idempotencyKey: `outbox/${await sha256Hex(`${row.id}:${row.to_sealed}:${row.data_sealed}`)}`,
    });
    if (result.ok) {
      await svc.db
        .prepare("UPDATE outbox_mail SET status = 'sent', sent_at = ?, message_id = ?, to_sealed = NULL, data_sealed = NULL WHERE id = ? AND data_sealed IS ? AND attempts = ?")
        .bind(now, result.messageId ?? null, row.id, row.data_sealed, row.attempts)
        .run();
      summary.sent++;
      continue;
    }
    svc.deps.log.log('warn', 'mail.send_failed', { id: row.id, reason: result.reason, retryable: result.retryable });
    if (result.addressBounced === true && row.account_id !== null) {
      const hash = await recipientEmailHash(svc.env, s, to.to);
      if (hash !== null) await svc.db.prepare('UPDATE accounts SET bounced_at = ? WHERE id = ? AND email_hash = ? AND bounced_at IS NULL').bind(now, row.account_id, hash).run();
    }
    if (result.retryable && row.attempts < s.get('outbox_max_attempts')) {
      const wait = s.get('outbox_retry_base_s') * 2 ** (row.attempts - 1);
      await svc.db.prepare("UPDATE outbox_mail SET status = 'failed', next_attempt_at = ? WHERE id = ? AND data_sealed IS ? AND attempts = ?").bind(now + wait, row.id, row.data_sealed, row.attempts).run();
      summary.retry++;
    } else {
      await dead();
    }
  }
  return summary;
}

/** Housekeeping: erase the sealed address and data of anything older than `outbox_retention_days`, then delete finished rows older than that. */
export async function housekeepOutbox(svc: Svc): Promise<void> {
  const cutoff = svc.now() - svc.settings.get('outbox_retention_days') * 86_400;
  await svc.db
    .prepare("UPDATE outbox_mail SET to_sealed = NULL, data_sealed = NULL, status = CASE WHEN status IN ('sent', 'dead') THEN status ELSE 'dead' END WHERE id IN (SELECT id FROM outbox_mail WHERE created_at < ? AND (to_sealed IS NOT NULL OR data_sealed IS NOT NULL) ORDER BY id LIMIT ?)")
    .bind(cutoff, svc.settings.get('housekeeping_delete_batch'))
    .run();
  await svc.db
    .prepare("DELETE FROM outbox_mail WHERE id IN (SELECT id FROM outbox_mail WHERE created_at < ? AND status IN ('sent', 'dead') ORDER BY id LIMIT ?)")
    .bind(cutoff, svc.settings.get('housekeeping_delete_batch'))
    .run();
}
