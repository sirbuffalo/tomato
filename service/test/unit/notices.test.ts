import { describe, expect, it } from 'vitest';
import { type DecideInput, type NoticeKind, NOTICE_KIND_DEFS, NOTICE_KINDS, decideNotice } from '../../src/notices';
import { Settings, memorySettings } from '../../src/settings';

const NOW = 1_800_000_000;
const DAY = 86_400;

async function input(over: Partial<Omit<DecideInput, 'settings'>> & { kind?: NoticeKind; settings?: Record<string, unknown> } = {}): Promise<DecideInput> {
  const { kind, settings, ...rest } = over;
  return {
    notice: { accountId: 7, kind: kind ?? 'seed_health_warning', subjectKey: 'dave/thing', stateKey: 'gone' },
    now: NOW,
    existing: null,
    earlierProblemSent: false,
    notifyOff: [],
    bouncedAt: null,
    counters: { accountSentLastHour: 0, accountSentToday: 0, globalOrdinaryToday: 0, globalSafetyToday: 0 },
    settings: await Settings.load(memorySettings(settings ?? {})),
    ...rest,
  };
}

const sentRow = (lastSentAgoDays: number, reminders = 0, resolvedAt: number | null = null) => ({
  firstSentAt: NOW - 100 * DAY,
  lastSentAt: NOW - lastSentAgoDays * DAY,
  reminders,
  resolvedAt,
});

describe('kinds', () => {
  it('only seed-health problems remind; safety kinds are the ones of 27.1 to 27.4', () => {
    expect(NOTICE_KINDS.filter((k) => NOTICE_KIND_DEFS[k].reminds).sort()).toEqual(['seed_health_warning', 'seed_unreachable']);
    const ordinary = NOTICE_KINDS.filter((k) => NOTICE_KIND_DEFS[k].class === 'ordinary').sort();
    expect(ordinary).toEqual(['notice_digest', 'owner_yank_changed', 'seed_health_warning', 'seed_recovered', 'seed_unreachable', 'short_name_decided', 'tag_rejected', 'verification_decided']);
    for (const k of ['tag_moved', 'token_created', 'email_changed', 'yank_by_reviewer', 'takedown', 'recovery_started', 'passkey_added'] as const) {
      expect(NOTICE_KIND_DEFS[k].class, k).toBe('safety');
    }
  });
  it('a problem names the kind that resolves it, and that kind lists what it resolves', () => {
    expect(NOTICE_KIND_DEFS.seed_health_warning.resolvedBy).toBe('seed_recovered');
    expect(NOTICE_KIND_DEFS.seed_unreachable.resolvedBy).toBe('seed_recovered');
    expect(NOTICE_KIND_DEFS.seed_recovered.resolves).toEqual(['seed_health_warning', 'seed_unreachable']);
  });
});

describe('decideNotice (section 27.5)', () => {
  type Row = { name: string; make: () => Promise<DecideInput>; expect: Record<string, unknown> };
  const rows: Row[] = [
    { name: 'first send of an ordinary notice', make: () => input(), expect: { action: 'send', audit: { action: 'notice.sent' } } },
    {
      name: 'the same problem in the same state is a duplicate',
      make: () => input({ existing: sentRow(1) , kind: 'tag_rejected' }),
      expect: { action: 'suppress', reason: 'duplicate', audit: { action: 'notice.suppressed', reason: 'duplicate' } },
    },
    {
      name: 'a duplicate of a safety notice is a duplicate too',
      make: () => input({ existing: sentRow(1), kind: 'tag_moved' }),
      expect: { action: 'suppress', reason: 'duplicate' },
    },
    {
      name: 'a new state is a new notice (no existing row for it)',
      make: async () => ({ ...(await input()), notice: { accountId: 7, kind: 'seed_health_warning' as const, subjectKey: 'dave/thing', stateKey: 'private' }, existing: null }),
      expect: { action: 'send' },
    },
    { name: 'a reminder before the gap is not due', make: () => input({ existing: sentRow(10) }), expect: { action: 'suppress', reason: 'not_due' } },
    {
      name: 'a reminder after the gap goes out as reminder 1',
      make: () => input({ existing: sentRow(31) }),
      expect: { action: 'remind', reminderNumber: 1, audit: { action: 'notice.sent', reminder: 1 } },
    },
    { name: 'the third reminder is the last', make: () => input({ existing: sentRow(31, 2) }), expect: { action: 'remind', reminderNumber: 3 } },
    { name: 'reminder_max reached', make: () => input({ existing: sentRow(60, 3) }), expect: { action: 'suppress', reason: 'reminder_limit' } },
    { name: 'a resolved problem never reminds', make: () => input({ existing: sentRow(60, 0, NOW - DAY) }), expect: { action: 'suppress', reason: 'duplicate' } },
    {
      name: 'a setting changes the gap',
      make: () => input({ existing: sentRow(10), settings: { notice_reminder_days: 7 } }),
      expect: { action: 'remind' },
    },
    {
      name: 'ordinary notices over the account hourly limit are folded into a digest',
      make: () => input({ kind: 'tag_rejected', counters: { accountSentLastHour: 6, accountSentToday: 6, globalOrdinaryToday: 0, globalSafetyToday: 0 } }),
      expect: { action: 'digest', audit: { action: 'notice.digested', kind: 'tag_rejected' } },
    },
    {
      name: 'one under the hourly limit is sent',
      make: () => input({ kind: 'tag_rejected', counters: { accountSentLastHour: 5, accountSentToday: 5, globalOrdinaryToday: 0, globalSafetyToday: 0 } }),
      expect: { action: 'send' },
    },
    {
      name: 'over the account daily limit: suppressed as throttled',
      make: () => input({ kind: 'tag_rejected', counters: { accountSentLastHour: 0, accountSentToday: 24, globalOrdinaryToday: 0, globalSafetyToday: 0 } }),
      expect: { action: 'suppress', reason: 'throttled', audit: { action: 'notice.suppressed', reason: 'throttled' } },
    },
    {
      name: 'over the global ordinary limit: deferred to the next day',
      make: () => input({ kind: 'tag_rejected', counters: { accountSentLastHour: 0, accountSentToday: 0, globalOrdinaryToday: 300, globalSafetyToday: 0 } }),
      expect: { action: 'defer', reason: 'throttled' },
    },
    {
      name: 'an ordinary kind the owner turned off is suppressed',
      make: () => input({ kind: 'tag_rejected', notifyOff: ['tag_rejected'] }),
      expect: { action: 'suppress', reason: 'preference', audit: { reason: 'preference' } },
    },
    {
      name: 'a safety kind cannot be turned off by a preference',
      make: () => input({ kind: 'tag_moved', notifyOff: ['tag_moved', 'token_created'] }),
      expect: { action: 'send' },
    },
    {
      name: 'safety notices are not digested, throttled or deferred by the ordinary limits',
      make: () => input({ kind: 'token_created', counters: { accountSentLastHour: 99, accountSentToday: 99, globalOrdinaryToday: 99_999, globalSafetyToday: 0 } }),
      expect: { action: 'send' },
    },
    {
      name: 'a safety notice over the global ceiling still sends, with an alarm',
      make: () => input({ kind: 'yank_by_reviewer', counters: { accountSentLastHour: 0, accountSentToday: 0, globalOrdinaryToday: 0, globalSafetyToday: 2_000 } }),
      expect: { action: 'send', alarm: true },
    },
    {
      name: 'just under the ceiling: no alarm',
      make: () => input({ kind: 'yank_by_reviewer', counters: { accountSentLastHour: 0, accountSentToday: 0, globalOrdinaryToday: 0, globalSafetyToday: 1_999 } }),
      expect: { action: 'send' },
    },
    {
      name: 'a bounced address gets no ordinary notice',
      make: () => input({ kind: 'tag_rejected', bouncedAt: NOW - 5 }),
      expect: { action: 'suppress', reason: 'bounced' },
    },
    { name: 'a bounced address still gets safety notices', make: () => input({ kind: 'tag_moved', bouncedAt: NOW - 5 }), expect: { action: 'send' } },
    {
      name: 'recovered is suppressed when no earlier notice was sent',
      make: () => input({ kind: 'seed_recovered', earlierProblemSent: false }),
      expect: { action: 'suppress', reason: 'no_earlier_notice' },
    },
    { name: 'recovered is sent after an earlier notice', make: () => input({ kind: 'seed_recovered', earlierProblemSent: true }), expect: { action: 'send' } },
    {
      name: 'recovered obeys the owner\'s preference like any ordinary kind',
      make: () => input({ kind: 'seed_recovered', earlierProblemSent: true, notifyOff: ['seed_recovered'] }),
      expect: { action: 'suppress', reason: 'preference' },
    },
  ];

  it.each(rows)('$name', async (row) => {
    const d = await decideNotice_(row);
    expect(d).toMatchObject(row.expect);
  });

  async function decideNotice_(row: Row) {
    return decideNotice(await row.make());
  }

  it('the audit object holds only the account id, kind, subject and a reason: no address, no text', async () => {
    const d = decideNotice(await input({ kind: 'tag_rejected', notifyOff: ['tag_rejected'] }));
    expect(Object.keys(d.audit).sort()).toEqual(['accountId', 'action', 'kind', 'reason', 'subject']);
    expect(JSON.stringify(d)).not.toMatch(/@/);
  });

  it('the decision is pure: the same input gives the same decision, and the input is not changed', async () => {
    const i = await input({ existing: sentRow(31) });
    const copy = JSON.stringify({ ...i, settings: undefined });
    const a = decideNotice(i);
    const b = decideNotice(i);
    expect(a).toEqual(b);
    expect(JSON.stringify({ ...i, settings: undefined })).toBe(copy);
  });

  it('the digest kind itself is not folded into a digest again', async () => {
    const d = decideNotice(await input({ kind: 'notice_digest', counters: { accountSentLastHour: 50, accountSentToday: 5, globalOrdinaryToday: 0, globalSafetyToday: 0 } }));
    expect(d.action).toBe('send');
  });
});
