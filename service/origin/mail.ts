import type { DatabaseSync } from 'node:sqlite';
import type { Mailer } from '../src/seams/mailer';
import { transaction } from './database';

const DAILY = 90;
const MONTHLY = 2_700;

/** Reserve an attempt durably before calling Resend. Ambiguous outcomes consume budget too. */
export function budgetedMail(db: DatabaseSync, inner: Mailer, nowMs: () => number): Mailer {
  return {
    async send(message) {
      const day = new Date(nowMs()).toISOString().slice(0, 10);
      const month = day.slice(0, 7);
      const reserved = transaction(db, () => {
        const count = db.prepare('SELECT attempts FROM origin_mail_budget WHERE period = ?');
        if (Number(count.get(day)?.attempts ?? 0) >= DAILY || Number(count.get(month)?.attempts ?? 0) >= MONTHLY) return false;
        const add = db.prepare(`INSERT INTO origin_mail_budget VALUES (?, 1)
          ON CONFLICT(period) DO UPDATE SET attempts = attempts + 1`);
        add.run(day);
        add.run(month);
        db.prepare('DELETE FROM origin_mail_budget WHERE period < ?').run(month);
        return true;
      });
      if (!reserved) return { ok: false, retryable: false, reason: 'local_mail_budget' };
      return inner.send(message);
    },
  };
}
