// The registry of limits (architecture section 29, common rule 12): for EVERY table, how its row count is bounded, and for the columns a
// person's text lands in, which setting governs the size. test/unit/limits.test.ts fails when a table or a TEXT column of the schema has
// no entry here (or no CHECK), when a trigger or a setting named here does not exist, when a setting could be raised past the ceiling of
// its column, and when section 29 of the document does not name every table and every setting.

export type BoundKind =
  | 'trigger' //     a trigger refuses the row past a count read from `settings` (or a fixed number named in `by`)
  | 'unique' //      a UNIQUE constraint bounds it (one row per key of a bounded set)
  | 'singleton' //   exactly one row
  | 'ttl' //         rows expire and housekeeping deletes them; the rate of creation is limited
  | 'derived' //     one row per row of a table that is itself bounded
  | 'archive'; //    append-only, bounded by an archive to R2 and a trigger that allows deleting only archived rows

export interface TableBound {
  readonly kind: BoundKind;
  /** One line: what bounds the count, in words a reviewer can check against section 29. */
  readonly by: string;
  /** Triggers (names in sqlite_master) that enforce it. */
  readonly triggers?: readonly string[];
  /** Settings that govern it (keys of SETTING_DEFS). */
  readonly settings?: readonly string[];
}

export const TABLE_BOUNDS: Record<string, TableBound> = {
  settings: { kind: 'trigger', by: 'at most 1,000 rows (fixed); only keys of SETTING_DEFS are accepted by the editor', triggers: ['settings_max'] },
  accounts: { kind: 'trigger', by: 'sign-ups in a day in all; one per mailbox (email_hash UNIQUE); per IP by rate counters', triggers: ['accounts_per_day'], settings: ['accounts_per_day_max', 'rate.signup_per_ip_per_day'] },
  usernames_reserved: { kind: 'derived', by: 'one tombstone per deleted account, plus the reserved words (reserved_words_max)', settings: ['reserved_words_max'] },
  login_links: { kind: 'trigger', by: 'links per mailbox per day, 15-minute life, deleted by housekeeping', triggers: ['login_links_per_mailbox'], settings: ['rate.link_per_mailbox_per_day', 'link_ttl_s'] },
  passkeys: { kind: 'trigger', by: 'passkeys per account', triggers: ['passkeys_per_account'], settings: ['passkeys_per_account'] },
  recoveries: { kind: 'trigger', by: 'one per account, bounded in all, unconfirmed claims expire', triggers: ['recoveries_open_total'], settings: ['recoveries_open_max', 'link_ttl_s', 'reviewer_recovery_delay_days'] },
  recovery_codes: { kind: 'trigger', by: 'recovery codes per account', triggers: ['recovery_codes_per_account'], settings: ['recovery_codes_per_account'] },
  sessions: { kind: 'trigger', by: 'sessions per account, sliding life', triggers: ['sessions_per_account'], settings: ['sessions_per_account', 'session_ttl_days'] },
  api_tokens: { kind: 'trigger', by: 'tokens per account', triggers: ['api_tokens_per_account'], settings: ['tokens_per_account', 'token_max_ttl_days'] },
  device_codes: { kind: 'ttl', by: '10-minute life, starts per IP (/64) limited, a total of open codes, approved codes per account', triggers: ['device_codes_per_account', 'device_codes_open_total'], settings: ['device_code_ttl_s', 'rate.device_per_ip_per_hour', 'device_codes_per_account_max', 'device_codes_open_max'] },
  email_changes: { kind: 'unique', by: 'at most one pending change of address per account (account_id UNIQUE); erased when it takes effect or is cancelled', settings: ['email_change_window_days'] },
  guards: { kind: 'trigger', by: 'always empty: a trigger refuses every row (a row is how a batch is told to fail)', triggers: ['guards_never_hold_a_row'] },
  webauthn_challenges: { kind: 'ttl', by: 'open passkey challenges in all and per account (5-minute life, each works once); deleted by housekeeping; asked for at a limited rate per IP', triggers: ['webauthn_challenges_open_total', 'webauthn_challenges_per_account'], settings: ['webauthn_challenges_open_max', 'webauthn_challenges_per_account_max', 'passkey.challenge_ttl_s', 'rate.passkey_options_per_ip_per_hour'] },
  provider_identities: { kind: 'unique', by: 'one per (account, provider): at most five per account' },
  oauth_used: { kind: 'ttl', by: 'one per provider sign-in start; start rate per IP; deleted after expiry', settings: ['oauth_state_ttl_s', 'rate.provider_start_per_ip_per_hour'] },
  reserved_words: { kind: 'trigger', by: 'the reviewers\' list', triggers: ['reserved_words_max'], settings: ['reserved_words_max'] },
  disposable_domains: { kind: 'trigger', by: 'the reviewers\' list', triggers: ['disposable_domains_max'], settings: ['disposable_domains_max'] },
  audit_log: { kind: 'archive', by: 'rows per actor per day (trigger), then archived to R2 after audit_archive_after_days and deleted from D1', triggers: ['audit_log_per_actor_per_day', 'audit_log_no_delete'], settings: ['audit_per_actor_per_day', 'audit_archive_after_days', 'audit_retention_days'] },
  audit_archives: { kind: 'derived', by: 'one row per archive job (daily at most), appended in id order', triggers: ['audit_archives_in_order'] },
  seeds: { kind: 'trigger', by: 'seeds per account (the cap of 25, the verified cap, a per-account override)', triggers: ['seeds_package_cap'], settings: ['package_cap', 'verified_cap'] },
  tags: { kind: 'trigger', by: 'tag rows per seed', triggers: ['tags_per_seed'], settings: ['tag_rows_per_seed_max', 'tags_max'] },
  versions: { kind: 'trigger', by: 'versions per seed', triggers: ['versions_per_seed'], settings: ['versions_per_seed_max'] },
  yanks: { kind: 'trigger', by: 'yanks per version', triggers: ['yanks_per_version'], settings: ['yanks_per_version_max'] },
  tag_events: { kind: 'trigger', by: 'moved-tag rows per seed', triggers: ['tag_events_per_seed'], settings: ['tag_events_per_seed_max'] },
  verifications: { kind: 'derived', by: 'one per (seed, tag, commit); tags are bounded and a tag\'s commit never changes', settings: ['tag_rows_per_seed_max'] },
  version_docs: { kind: 'derived', by: 'exactly one per version (version_id UNIQUE)', settings: ['versions_per_seed_max'] },
  dependencies: { kind: 'trigger', by: 'entries per version and kind', triggers: ['dependencies_per_version'], settings: ['manifest_deps_max'] },
  verification_requests: { kind: 'trigger', by: 'requests per account and open ones', triggers: ['verification_requests_per_account'], settings: ['verification_requests_per_account_max', 'rate.verification_open_per_account'] },
  short_name_requests: { kind: 'trigger', by: 'open requests per account', triggers: ['short_name_requests_open', 'short_name_requests_total'], settings: ['rate.name_requests_open_per_account', 'short_name_requests_per_account_max'] },
  short_names: { kind: 'trigger', by: 'active short names per seed', triggers: ['short_names_per_seed'], settings: ['short_names_per_seed_max'] },
  reports: { kind: 'trigger', by: 'open reports in all; per IP per day', triggers: ['reports_open_total'], settings: ['reports_open_max', 'rate.report_per_ip_per_day', 'report_retention_days'] },
  pow_used: { kind: 'ttl', by: 'one per solved challenge, challenges per IP limited, deleted after expiry', triggers: ['pow_used_total'], settings: ['pow.ttl_s', 'rate.challenge_per_ip_per_hour', 'pow_used_max'] },
  registry_idempotency: { kind: 'trigger', by: 'bounded in all and expired acknowledgements are purged', triggers: ['registry_idempotency_limit'], settings: ['idempotency_rows_max', 'idempotency_ttl_s'] },
  rate_counters: { kind: 'ttl', by: 'counter rows expire after rate_counter_keep_s; the key space is bounded by the rates that create keys', settings: ['rate_counter_keep_s'] },
  index_state: { kind: 'singleton', by: 'one row (id = 1)' },
  index_pieces: { kind: 'trigger', by: 'pieces per serial, serials kept', triggers: ['index_pieces_per_serial', 'index_pieces_retained_serials'], settings: ['index_keep_serials', 'index_shards'] },
  outbox_mail: { kind: 'trigger', by: 'unsent mails per account; erased after outbox_retention_days', triggers: ['outbox_per_account'], settings: ['outbox_per_account_max', 'outbox_retention_days'] },
  log_entries: { kind: 'trigger', by: 'leaves per day (cannot be trimmed: bounded at the source)', triggers: ['log_entries_per_day'], settings: ['log_leaves_per_day_max'] },
  log_heads: { kind: 'derived', by: 'one per serial; at most one serial per generate_min_gap_s', settings: ['generate_min_gap_s'] },
  notices: { kind: 'trigger', by: 'notice rows per account', triggers: ['notices_per_account'], settings: ['notices_per_account_max', 'notice_account_per_day'] },
  service_state: { kind: 'singleton', by: 'one row (id = 1)' },
};

/** A column that holds a person's text, the setting that governs its size, and the unit of both. A setting's maximum must not exceed the column's CHECK. */
export interface ColumnSetting {
  readonly table: string;
  readonly column: string;
  readonly setting: string;
  readonly unit: 'chars' | 'bytes';
}

export const COLUMN_SETTINGS: readonly ColumnSetting[] = [
  { table: 'api_tokens', column: 'label', setting: 'token_label_max_chars', unit: 'chars' },
  { table: 'device_codes', column: 'label', setting: 'token_label_max_chars', unit: 'chars' },
  { table: 'versions', column: 'description', setting: 'description_max_chars', unit: 'chars' },
  { table: 'versions', column: 'license', setting: 'license_max_chars', unit: 'chars' },
  { table: 'versions', column: 'notes', setting: 'notes_max_bytes', unit: 'bytes' },
  { table: 'seeds', column: 'git_url', setting: 'git_url_max_chars', unit: 'chars' },
  { table: 'seeds', column: 'read_url', setting: 'git_url_max_chars', unit: 'chars' },
  { table: 'seeds', column: 'subdir', setting: 'subdir_max_chars', unit: 'chars' },
  { table: 'yanks', column: 'reason', setting: 'yank_reason_max_chars', unit: 'chars' },
  { table: 'reports', column: 'text', setting: 'report_text_max_bytes', unit: 'bytes' },
  { table: 'reports', column: 'contact', setting: 'report_contact_max_chars', unit: 'chars' },
  { table: 'verification_requests', column: 'evidence_text', setting: 'verification_text_max_bytes', unit: 'bytes' },
  { table: 'verification_requests', column: 'links', setting: 'verification_links_max_bytes', unit: 'bytes' },
];
