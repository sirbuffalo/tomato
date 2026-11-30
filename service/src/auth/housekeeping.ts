// What the account side tidies every five minutes (architecture 8.1's housekeeping tick; stage 3 and 11 add their own steps beside these):
// rows that expired (links, sign-in states, device codes, sessions, old tokens, rate counters), the sealed outbox (erased after its retention),
// the mail that is due, and the digests of folded notices. Each delete is bounded by `housekeeping_delete_batch`, so one run costs a bounded amount.
import { housekeepOutbox, sendDueMail } from '../mail/outbox';
import { applyDueEmailChanges } from './email-change';
import { expireRecoveryClaims } from './reviewer-recovery';
import { queueDigests } from '../notices/notify';
import type { Svc } from './svc';

export async function housekeepAccounts(svc: Svc): Promise<void> {
  const now = svc.now();
  const batch = svc.settings.get('housekeeping_delete_batch');
  const steps: Array<[string, () => Promise<unknown>]> = [
    ['login_links', () => svc.db.prepare('DELETE FROM login_links WHERE id IN (SELECT id FROM login_links WHERE expires_at < ? LIMIT ?)').bind(now, batch).run()],
    ['oauth_used', () => svc.db.prepare('DELETE FROM oauth_used WHERE id IN (SELECT id FROM oauth_used WHERE expires_at < ? LIMIT ?)').bind(now, batch).run()],
    ['device_codes', () => svc.db.prepare('DELETE FROM device_codes WHERE id IN (SELECT id FROM device_codes WHERE expires_at < ? LIMIT ?)').bind(now, batch).run()],
    ['webauthn_challenges', () => svc.db.prepare('DELETE FROM webauthn_challenges WHERE id IN (SELECT id FROM webauthn_challenges WHERE expires_at <= ? LIMIT ?)').bind(now, batch).run()],
    ['sessions', () => svc.db.prepare('DELETE FROM sessions WHERE id IN (SELECT id FROM sessions WHERE expires_at < ? LIMIT ?)').bind(now, batch).run()],
    [
      'api_tokens',
      () =>
        svc.db
          .prepare('DELETE FROM api_tokens WHERE id IN (SELECT id FROM api_tokens WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?)')
          .bind(now - svc.settings.get('token_expired_keep_days') * 86_400, batch)
          .run(),
    ],
    ['rate_counters', () => svc.db.prepare('DELETE FROM rate_counters WHERE id IN (SELECT id FROM rate_counters WHERE window_start < ? LIMIT ?)').bind(now - svc.settings.get('rate_counter_keep_s'), batch).run()],
    ['email_changes', () => applyDueEmailChanges(svc)],
    ['recoveries', () => expireRecoveryClaims(svc)],
    ['outbox_retention', () => housekeepOutbox(svc)],
    ['mail_due', () => sendDueMail(svc)],
    ['digests', () => queueDigests(svc)],
  ];
  for (const [name, step] of steps) {
    try {
      await step();
    } catch (e) {
      // one failing step must not stop the others; the log names the step, never data
      svc.deps.log.log('error', 'housekeeping.step_failed', { step: name, error: e });
    }
  }
}
