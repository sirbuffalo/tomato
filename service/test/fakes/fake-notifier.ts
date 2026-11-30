// A Notifier for tests (stage 5 builds the real one over the `notices` table and the outbox). It applies the SAME decision as the real one will,
// stage 1's `decideNotice()`, against an in-memory ledger keyed like `notices` (account, kind, subject, state), and renders the template, so a test
// can say "mailed once", "mailed again for a new state", "a reminder after 30 days, at most three". It adds what only the real Notifier knows
// (the sign-in page) and throws on a field the template does not allow (renderTemplate does).
import { decideNotice, type Decision, type ExistingNotice, kindDef } from '../../src/notices';
import { renderTemplate, type RenderedMail } from '../../src/mail/templates';
import type { NoticeEvent, Notifier } from '../../src/seams/notifier';
import type { Settings } from '../../src/settings';

export interface FakeMail {
  event: NoticeEvent;
  decision: Decision;
  mail: RenderedMail;
}

export class FakeNotifier implements Notifier {
  readonly events: NoticeEvent[] = [];
  readonly decisions: Decision[] = [];
  readonly mails: FakeMail[] = [];
  private readonly ledger = new Map<string, ExistingNotice>();
  /** account|subject -> a health problem notice was sent */
  private readonly problemSent = new Set<string>();
  private failures = 0;

  constructor(private readonly settings: () => Promise<Settings>) {}

  /** The next `n` calls throw (the poller must not lose the notice: it calls again on the next read). */
  failNext(n = 1): void {
    this.failures += n;
  }

  async notify(event: NoticeEvent): Promise<void> {
    if (this.failures > 0) {
      this.failures--;
      throw new Error('fake notifier failure');
    }
    this.events.push(event);
    const key = `${event.accountId}|${event.kind}|${event.subjectKey}|${event.stateKey}`;
    const sentToAccount = this.mails.filter((m) => m.event.accountId === event.accountId);
    const decision = decideNotice({
      notice: { accountId: event.accountId, kind: event.kind, subjectKey: event.subjectKey, stateKey: event.stateKey },
      now: event.at,
      existing: this.ledger.get(key) ?? null,
      earlierProblemSent: this.problemSent.has(`${event.accountId}|${event.subjectKey}`),
      notifyOff: [],
      bouncedAt: null,
      counters: {
        accountSentLastHour: sentToAccount.filter((m) => m.event.at > event.at - 3600).length,
        accountSentToday: sentToAccount.filter((m) => m.event.at > event.at - 86_400).length,
        globalOrdinaryToday: this.mails.filter((m) => kindDef(m.event.kind).class === 'ordinary' && m.event.at > event.at - 86_400).length,
        globalSafetyToday: this.mails.filter((m) => kindDef(m.event.kind).class === 'safety' && m.event.at > event.at - 86_400).length,
      },
      settings: await this.settings(),
    });
    this.decisions.push(decision);
    if (decision.action === 'send' || decision.action === 'remind') {
      const fields: Record<string, string> = { ...event.fields };
      if (kindDef(event.kind).fields.includes('signin_url')) fields.signin_url = 'https://seeds.example/signin';
      const mail = renderTemplate(event.kind, fields);
      this.mails.push({ event, decision, mail });
      const prev = this.ledger.get(key);
      this.ledger.set(key, { firstSentAt: prev?.firstSentAt ?? event.at, lastSentAt: event.at, reminders: decision.reminderNumber ?? 0, resolvedAt: null });
      if (event.kind === 'seed_health_warning' || event.kind === 'seed_unreachable') this.problemSent.add(`${event.accountId}|${event.subjectKey}`);
      if (event.kind === 'seed_recovered') {
        this.problemSent.delete(`${event.accountId}|${event.subjectKey}`);
        for (const [k, v] of this.ledger) if (k.startsWith(`${event.accountId}|seed_`) && k.includes(`|${event.subjectKey}|`)) v.resolvedAt = event.at;
      }
    } else if (!this.ledger.has(key) && decision.action !== 'defer' && decision.reason !== 'no_earlier_notice') {
      this.ledger.set(key, { firstSentAt: event.at, lastSentAt: event.at, reminders: 0, resolvedAt: null });
    }
  }

  /** The mails of one kind, oldest first. */
  mailsOf(kind: NoticeEvent['kind']): FakeMail[] {
    return this.mails.filter((m) => m.event.kind === kind);
  }
}
