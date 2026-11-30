// The words of the enumerated columns. The schema does NOT check them ("freeze less than more": SQLite cannot change a CHECK without
// rebuilding a table); code uses these types, and test/unit/limits.test.ts reads the documentation's lists against them where it can.
export const ACCOUNT_STATUS = ['active', 'suspended', 'deleted'] as const;
export const SEED_STATUS = ['pending', 'active', 'suspended', 'withdrawn', 'taken_down'] as const;
/** The statuses that count against the cap of seeds (11.5): a withdrawn seed does not. */
export const SEED_STATUS_COUNTED = ['pending', 'active', 'suspended'] as const;
export const SEED_HEALTH = ['ok', 'failing', 'warned', 'unreachable'] as const;
export const TAG_STATE = ['seen', 'verifying', 'retry', 'recorded', 'rejected', 'skipped_backfill', 'conflict'] as const;
/** Never left once entered (a trigger enforces it). */
export const TAG_STATE_FINAL = ['recorded', 'conflict'] as const;
export const TAG_EVENT_KIND = ['moved', 'conflict', 'gone', 'reappeared', 'rejected'] as const;
export const TAG_EVENT_REVIEW = ['open', 'kept_first', 're_armed', 'yanked', 'noted'] as const;
export const YANK_KIND = ['bug', 'security', 'malware'] as const;
export const PROVIDERS = ['github', 'gitlab', 'google', 'apple', 'microsoft'] as const;
export const AUDIT_ACTOR_KIND = ['account', 'token', 'reviewer', 'system'] as const;
export const OUTBOX_STATUS = ['queued', 'sending', 'sent', 'failed', 'dead'] as const;
export const NOTICE_STATUS = ['sent', 'suppressed', 'digested'] as const;
export const VERIFIED_HOW = ['profile', 'domain', 'email', 'call', 'id_seen', 'other'] as const;
export const LOG_KIND = ['version', 'yank', 'unyank', 'takedown'] as const;
