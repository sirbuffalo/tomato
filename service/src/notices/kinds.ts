// The registry of owner-notification kinds (architecture section 27.1 to 27.4, D174a).
// Pure data: each kind has a class (safety kinds cannot be turned off and are never digested or delayed), a group,
// whether it may be repeated as a gentle reminder (only an unresolved seed-health problem), the kind that resolves it,
// and the EXACT list of fields its mail template may use (src/mail/templates.ts checks the template against it).

export type NoticeClass = 'safety' | 'ordinary';
export type NoticeGroup = 'health' | 'integrity' | 'account' | 'system';

export const NOTICE_KINDS = [
  // seed health (27.2)
  'seed_health_warning',
  'seed_unreachable',
  'seed_recovered',
  // integrity (27.3)
  'tag_moved',
  'tag_rejected',
  // account safety and decisions (27.4)
  'token_created',
  'token_first_publish',
  'email_change_asked',
  'email_change_confirmed',
  'email_changed',
  'signin_method_added',
  'signin_method_removed',
  'recovery_started',
  'recovery_finished',
  'recovery_code_used',
  'passkey_added',
  'passkey_removed',
  'yank_by_reviewer',
  'unyank_by_reviewer',
  'report_yank_requested',
  'owner_yank_changed',
  'takedown',
  'short_name_decided',
  'verification_decided',
  // system (27.5)
  'notice_digest',
  'safety_ceiling_alarm',
] as const;

export type NoticeKind = (typeof NOTICE_KINDS)[number];

export interface NoticeKindDef {
  readonly kind: NoticeKind;
  readonly class: NoticeClass;
  readonly group: NoticeGroup;
  /** May be repeated after notice_reminder_days while unresolved (27.5 rule 2): only a seed-health problem. */
  readonly reminds: boolean;
  /** The kind whose notice resolves this problem ("working again"), or null. */
  readonly resolvedBy: NoticeKind | null;
  /** For a resolution kind: the problem kinds it resolves, and that an earlier one must have been sent. */
  readonly resolves: readonly NoticeKind[];
  /** The fields the template may print, and all of them are required. Never an address, a token or a code. */
  readonly fields: readonly string[];
}

const def = (
  kind: NoticeKind,
  cls: NoticeClass,
  group: NoticeGroup,
  fields: readonly string[],
  extra: { reminds?: boolean; resolvedBy?: NoticeKind; resolves?: readonly NoticeKind[] } = {},
): NoticeKindDef => ({
  kind,
  class: cls,
  group,
  reminds: extra.reminds ?? false,
  resolvedBy: extra.resolvedBy ?? null,
  resolves: extra.resolves ?? [],
  fields,
});

export const NOTICE_KIND_DEFS: Readonly<Record<NoticeKind, NoticeKindDef>> = {
  seed_health_warning: def('seed_health_warning', 'ordinary', 'health', ['seed', 'host', 'failure', 'since', 'date'], { reminds: true, resolvedBy: 'seed_recovered' }),
  seed_unreachable: def('seed_unreachable', 'ordinary', 'health', ['seed', 'host', 'since', 'date'], { reminds: true, resolvedBy: 'seed_recovered' }),
  seed_recovered: def('seed_recovered', 'ordinary', 'health', ['seed', 'host', 'date'], { resolves: ['seed_health_warning', 'seed_unreachable'] }),
  tag_moved: def('tag_moved', 'safety', 'integrity', ['seed', 'host', 'tag', 'date', 'signin_url']),
  tag_rejected: def('tag_rejected', 'ordinary', 'integrity', ['seed', 'host', 'tag', 'reason_text', 'date']),
  token_first_publish: def('token_first_publish', 'safety', 'account', ['seed', 'host', 'date', 'signin_url']),
  token_created: def('token_created', 'safety', 'account', ['label', 'scopes', 'expires', 'date', 'signin_url']),
  // the three steps of a change of address (design 1.6): asked for, the new address confirmed (the window starts), taken effect. All go to the OLD address.
  email_change_asked: def('email_change_asked', 'safety', 'account', ['cancel_days', 'date', 'signin_url']),
  email_change_confirmed: def('email_change_confirmed', 'safety', 'account', ['effective', 'date', 'signin_url']),
  email_changed: def('email_changed', 'safety', 'account', ['date', 'signin_url']),
  signin_method_added: def('signin_method_added', 'safety', 'account', ['method', 'date', 'signin_url']),
  signin_method_removed: def('signin_method_removed', 'safety', 'account', ['method', 'date', 'signin_url']),
  recovery_started: def('recovery_started', 'safety', 'account', ['date', 'effective', 'signin_url']),
  recovery_finished: def('recovery_finished', 'safety', 'account', ['date', 'outcome', 'signin_url']),
  recovery_code_used: def('recovery_code_used', 'safety', 'account', ['date', 'unused', 'signin_url']),
  passkey_added: def('passkey_added', 'safety', 'account', ['label', 'date', 'signin_url']),
  passkey_removed: def('passkey_removed', 'safety', 'account', ['label', 'date', 'signin_url']),
  yank_by_reviewer: def('yank_by_reviewer', 'safety', 'account', ['seed', 'version', 'yank_kind', 'reason', 'date', 'signin_url']),
  unyank_by_reviewer: def('unyank_by_reviewer', 'safety', 'account', ['seed', 'version', 'reason', 'date', 'signin_url']),
  report_yank_requested: def('report_yank_requested', 'safety', 'account', ['seed', 'version', 'reason', 'date', 'signin_url']),
  owner_yank_changed: def('owner_yank_changed', 'ordinary', 'integrity', ['seed', 'version', 'outcome', 'date']),
  takedown: def('takedown', 'safety', 'account', ['seed', 'takedown_kind', 'date']),
  short_name_decided: def('short_name_decided', 'ordinary', 'account', ['seed', 'short_name', 'outcome', 'date', 'reason', 'signin_url']),
  verification_decided: def('verification_decided', 'ordinary', 'account', ['outcome', 'date', 'reason', 'signin_url']),
  notice_digest: def('notice_digest', 'ordinary', 'system', ['count', 'summary', 'date']),
  safety_ceiling_alarm: def('safety_ceiling_alarm', 'safety', 'system', ['count', 'ceiling', 'date']),
};

export function isNoticeKind(k: string): k is NoticeKind {
  return (NOTICE_KINDS as readonly string[]).includes(k);
}

export function kindDef(kind: NoticeKind): NoticeKindDef {
  return NOTICE_KIND_DEFS[kind];
}

export function isSafetyKind(kind: NoticeKind): boolean {
  return NOTICE_KIND_DEFS[kind].class === 'safety';
}
