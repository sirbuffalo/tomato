// The production `Notifier` of the poller (src/seams/notifier.ts) over stage 5's `noticeStatements()` (src/notices/notify.ts): the decision of
// `decideNotice()`, the `notices` row, the sealed outbox row and the audit row, written in one batch, then a nudge to the mail sender.
//
// Not in the batch of the poller's own change, on purpose: the poller calls the Notifier BEFORE the write that would stop it calling again (the
// stored tag-set hash, the health row), and the Notifier is idempotent by (account, kind, subject, state) through the `notices` row, so a crash
// between the two sends the notice late, never twice and never not at all (8.2, as built).
// A missing `SEAL_KEY` (the outbox cannot be sealed) is logged and the notice dropped: a missing secret must not stop the poller (S5: it fails
// closed for mail, never open). The `signin_url` field some kinds carry is the site's sign-in page, as stage 5's own notices give it.
import { makeSvc } from '../auth/svc';
import type { Deps } from '../deps';
import type { Env } from '../env';
import { ApiError } from '../errors';
import { kickMail } from '../mail/outbox';
import { kindDef } from '../notices/kinds';
import { noticeStatements } from '../notices/notify';
import type { Notifier } from '../seams/notifier';

export function outboxNotifier(env: Env, deps: () => Deps): Notifier {
  return {
    async notify(e) {
      const svc = await makeSvc(env, deps());
      const fields: Record<string, string> = { ...e.fields };
      if (kindDef(e.kind).fields.includes('signin_url')) fields.signin_url = `${svc.settings.get('site_origin')}/signin`;
      let statements: D1PreparedStatement[];
      try {
        ({ statements } = await noticeStatements(svc, { accountId: e.accountId, kind: e.kind, subjectKey: e.subjectKey, stateKey: e.stateKey, fields }));
      } catch (err) {
        if (err instanceof ApiError && err.status === 503) {
          svc.deps.log.log('error', 'notice.unavailable', { kind: e.kind, accountId: e.accountId });
          return;
        }
        throw err;
      }
      if (statements.length === 0) return;
      await svc.db.batch(statements);
      await kickMail(svc);
    },
  };
}
