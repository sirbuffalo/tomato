// Owner notices (architecture section 27): the poller (stage 3) and later stages say WHAT happened; the Notifier decides whether a mail goes out
// (stage 1's `decideNotice()`: one notice per problem, reminders, digests, ceilings) and writes the outbox. Stage 5 builds the real one (it owns the
// `notices` rows and the outbox); until it is wired, production logs and drops (src/deps.ts), and tests use `test/fakes/fake-notifier.ts`.
//
// A call is IDEMPOTENT by (account, kind, subject, state): the poller may call again for the same problem on every read (so a notice lost to a
// crash between the poll's batch and the call is sent by the next read), and the Notifier mails it once. A changed state is a new notice.
// The fields are the template's (src/notices/kinds.ts lists them per kind): never an address, a token or a code.
import type { NoticeKind } from '../notices/kinds';

export interface NoticeEvent {
  accountId: number;
  kind: NoticeKind;
  /** What the problem is about: a seed (`owner/name`) or a tag (`owner/name tag`). */
  subjectKey: string;
  /** The state of the problem: a different state is a new notice (27.5 rule 1). */
  stateKey: string;
  /** The template's fields, as text. */
  fields: Record<string, string>;
  /** Unix seconds. */
  at: number;
}

export interface Notifier {
  /** Records the event and, if `decideNotice()` says so, queues the mail. Throws only when nothing could be recorded (the caller retries). */
  notify(event: NoticeEvent): Promise<void>;
}
