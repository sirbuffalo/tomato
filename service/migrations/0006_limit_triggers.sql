-- Stage 1, part 6: LIMITS (section 29, common rule 12). Triggers that bound the COUNT of rows, reading each limit from `settings`
-- with the same default the code has (test/unit/limits.test.ts compares the two), and the read-only switch that stops growth
-- before a plan limit. A refused write aborts with `limit:CODE`; CODE is the API error code (API.md) that the route answers.
-- The per-row SIZE limits are CHECK constraints on the columns (0001 to 0004).

-- The kill switch: while `service_state.read_only` is 1 (or the setting `service.read_only` is true), nothing that grows storage
-- on a person's behalf is inserted. Not stopped on purpose: yanks, audit rows, notices and mail (safety), the log, the index
-- bookkeeping, rate counters, settings and `service_state` itself (so the switch can be turned off).

CREATE TRIGGER accounts_read_only BEFORE INSERT ON accounts
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER login_links_read_only BEFORE INSERT ON login_links
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER passkeys_read_only BEFORE INSERT ON passkeys
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER recovery_codes_read_only BEFORE INSERT ON recovery_codes
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER sessions_read_only BEFORE INSERT ON sessions
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER api_tokens_read_only BEFORE INSERT ON api_tokens
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER device_codes_read_only BEFORE INSERT ON device_codes
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER provider_identities_read_only BEFORE INSERT ON provider_identities
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER seeds_read_only BEFORE INSERT ON seeds
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER tags_read_only BEFORE INSERT ON tags
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER versions_read_only BEFORE INSERT ON versions
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER tag_events_read_only BEFORE INSERT ON tag_events
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER verifications_read_only BEFORE INSERT ON verifications
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER version_docs_read_only BEFORE INSERT ON version_docs
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER dependencies_read_only BEFORE INSERT ON dependencies
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER verification_requests_read_only BEFORE INSERT ON verification_requests
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER short_name_requests_read_only BEFORE INSERT ON short_name_requests
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER short_names_read_only BEFORE INSERT ON short_names
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER reports_read_only BEFORE INSERT ON reports
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;


-- Counts per owner of the rows. Each limit is a setting (section 17, 29).
CREATE TRIGGER seeds_package_cap BEFORE INSERT ON seeds
WHEN NEW.status IN ('pending', 'active', 'suspended')
  AND (SELECT COUNT(*) FROM seeds WHERE owner_id = NEW.owner_id AND status IN ('pending', 'active', 'suspended')) >=
  (SELECT COALESCE(a.package_cap_override, CASE WHEN a.verified_at IS NOT NULL THEN COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'verified_cap'), 500) ELSE COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'package_cap'), 25) END)
   FROM accounts a WHERE a.id = NEW.owner_id)
BEGIN SELECT RAISE(ABORT, 'limit:package_cap_reached'); END;

CREATE TRIGGER versions_per_seed BEFORE INSERT ON versions
WHEN (SELECT COUNT(*) FROM versions WHERE seed_id = NEW.seed_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'versions_per_seed_max'), 1000)
BEGIN SELECT RAISE(ABORT, 'limit:version_limit_reached'); END;

CREATE TRIGGER tags_per_seed BEFORE INSERT ON tags
WHEN (SELECT COUNT(*) FROM tags WHERE seed_id = NEW.seed_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'tag_rows_per_seed_max'), 4000)
BEGIN SELECT RAISE(ABORT, 'limit:tag_limit_reached'); END;

CREATE TRIGGER tag_events_per_seed BEFORE INSERT ON tag_events
WHEN (SELECT COUNT(*) FROM tag_events WHERE seed_id = NEW.seed_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'tag_events_per_seed_max'), 500)
BEGIN SELECT RAISE(ABORT, 'limit:tag_events_limit_reached'); END;

CREATE TRIGGER yanks_per_version BEFORE INSERT ON yanks
WHEN (SELECT COUNT(*) FROM yanks WHERE version_id = NEW.version_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'yanks_per_version_max'), 20)
BEGIN SELECT RAISE(ABORT, 'limit:yank_limit_reached'); END;

CREATE TRIGGER dependencies_per_version BEFORE INSERT ON dependencies
WHEN (SELECT COUNT(*) FROM dependencies WHERE version_id = NEW.version_id AND kind = NEW.kind) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'manifest_deps_max'), 100)
BEGIN SELECT RAISE(ABORT, 'limit:too_many_dependencies'); END;

CREATE TRIGGER api_tokens_per_account BEFORE INSERT ON api_tokens
WHEN (SELECT COUNT(*) FROM api_tokens WHERE account_id = NEW.account_id AND revoked_at IS NULL) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'tokens_per_account'), 20)
BEGIN SELECT RAISE(ABORT, 'limit:token_limit_reached'); END;

CREATE TRIGGER passkeys_per_account BEFORE INSERT ON passkeys
WHEN (SELECT COUNT(*) FROM passkeys WHERE account_id = NEW.account_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'passkeys_per_account'), 10)
BEGIN SELECT RAISE(ABORT, 'limit:passkey_limit_reached'); END;

CREATE TRIGGER recovery_codes_per_account BEFORE INSERT ON recovery_codes
WHEN (SELECT COUNT(*) FROM recovery_codes WHERE account_id = NEW.account_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'recovery_codes_per_account'), 10)
BEGIN SELECT RAISE(ABORT, 'limit:recovery_codes_limit_reached'); END;

CREATE TRIGGER sessions_per_account BEFORE INSERT ON sessions
WHEN (SELECT COUNT(*) FROM sessions WHERE account_id = NEW.account_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'sessions_per_account'), 20)
BEGIN SELECT RAISE(ABORT, 'limit:session_limit_reached'); END;

CREATE TRIGGER device_codes_per_account BEFORE UPDATE OF account_id ON device_codes
WHEN NEW.account_id IS NOT NULL AND NEW.account_id IS NOT OLD.account_id
  AND (SELECT COUNT(*) FROM device_codes WHERE account_id = NEW.account_id AND status IN ('pending', 'approved')) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'device_codes_per_account_max'), 5)
BEGIN SELECT RAISE(ABORT, 'limit:device_code_limit_reached'); END;

CREATE TRIGGER login_links_per_mailbox BEFORE INSERT ON login_links
WHEN (SELECT COUNT(*) FROM login_links WHERE email_hash = NEW.email_hash AND created_at > NEW.created_at - 86400) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'rate.link_per_mailbox_per_day'), 10)
BEGIN SELECT RAISE(ABORT, 'limit:rate_limited'); END;

CREATE TRIGGER outbox_per_account BEFORE INSERT ON outbox_mail
WHEN NEW.account_id IS NOT NULL
  AND (SELECT COUNT(*) FROM outbox_mail WHERE account_id = NEW.account_id AND status IN ('queued', 'sending', 'failed')) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'outbox_per_account_max'), 50)
BEGIN SELECT RAISE(ABORT, 'limit:outbox_full'); END;

CREATE TRIGGER notices_per_account BEFORE INSERT ON notices
WHEN (SELECT COUNT(*) FROM notices WHERE account_id = NEW.account_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'notices_per_account_max'), 500)
BEGIN SELECT RAISE(ABORT, 'limit:notice_limit_reached'); END;

CREATE TRIGGER verification_requests_per_account BEFORE INSERT ON verification_requests
WHEN (SELECT COUNT(*) FROM verification_requests WHERE account_id = NEW.account_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'verification_requests_per_account_max'), 20)
  OR (SELECT COUNT(*) FROM verification_requests WHERE account_id = NEW.account_id AND status IN ('open', 'needs_more')) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'rate.verification_open_per_account'), 1)
BEGIN SELECT RAISE(ABORT, 'limit:verification_open'); END;

CREATE TRIGGER short_name_requests_open BEFORE INSERT ON short_name_requests
WHEN NEW.requested_by IS NOT NULL
  AND (SELECT COUNT(*) FROM short_name_requests WHERE requested_by = NEW.requested_by AND status = 'open') >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'rate.name_requests_open_per_account'), 5)
BEGIN SELECT RAISE(ABORT, 'limit:name_requests_open'); END;

CREATE TRIGGER short_names_per_seed BEFORE INSERT ON short_names
WHEN (SELECT COUNT(*) FROM short_names WHERE seed_id = NEW.seed_id AND status = 'active') >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'short_names_per_seed_max'), 3)
BEGIN SELECT RAISE(ABORT, 'limit:short_name_limit_reached'); END;

CREATE TRIGGER reports_open_total BEFORE INSERT ON reports
WHEN (SELECT COUNT(*) FROM reports WHERE status = 'open') >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'reports_open_max'), 5000)
BEGIN SELECT RAISE(ABORT, 'limit:reports_full'); END;

-- Per-day counters in rate_counters (a counter row is one indexed read: no row scan). The audit log is append-only and cannot
-- be trimmed, so it is limited AT THE SOURCE: no account, token or reviewer writes more than audit_per_actor_per_day rows a day.
-- (System rows are bounded by the jobs that write them.) The log's leaves are limited the same way.
CREATE TRIGGER audit_log_per_actor_per_day BEFORE INSERT ON audit_log
WHEN NEW.actor_id IS NOT NULL AND NEW.actor_kind <> 'system'
BEGIN
  INSERT INTO rate_counters (key, window_start, count)
  VALUES ('audit:' || NEW.actor_kind || ':' || NEW.actor_id, NEW.at - NEW.at % 86400, 1)
  ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1;
  SELECT RAISE(ABORT, 'limit:audit_rate')
  WHERE (SELECT count FROM rate_counters WHERE key = 'audit:' || NEW.actor_kind || ':' || NEW.actor_id AND window_start = NEW.at - NEW.at % 86400)
    > COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'audit_per_actor_per_day'), 2000);
END;

CREATE TRIGGER log_entries_per_day BEFORE INSERT ON log_entries
BEGIN
  INSERT INTO rate_counters (key, window_start, count) VALUES ('log_leaves', NEW.at - NEW.at % 86400, 1)
  ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1;
  SELECT RAISE(ABORT, 'limit:log_leaves_per_day')
  WHERE (SELECT count FROM rate_counters WHERE key = 'log_leaves' AND window_start = NEW.at - NEW.at % 86400) > COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'log_leaves_per_day_max'), 20000);
END;

-- The index bookkeeping: at most one piece row per shard of a serial (the shard count is a setting with a maximum of 256).
CREATE TRIGGER index_pieces_per_serial BEFORE INSERT ON index_pieces
WHEN (SELECT COUNT(*) FROM index_pieces WHERE serial = NEW.serial) >= 300
BEGIN SELECT RAISE(ABORT, 'limit:index_pieces'); END;

-- The lists and the settings table: small, edited by a reviewer; bounded so a bug or an abused admin session cannot fill D1.
CREATE TRIGGER settings_max BEFORE INSERT ON settings
WHEN (SELECT COUNT(*) FROM settings) >= 1000
BEGIN SELECT RAISE(ABORT, 'limit:settings_full'); END;
CREATE TRIGGER reserved_words_max BEFORE INSERT ON reserved_words
WHEN (SELECT COUNT(*) FROM reserved_words) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'reserved_words_max'), 5000)
BEGIN SELECT RAISE(ABORT, 'limit:reserved_words_full'); END;
CREATE TRIGGER disposable_domains_max BEFORE INSERT ON disposable_domains
WHEN (SELECT COUNT(*) FROM disposable_domains) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'disposable_domains_max'), 20000)
BEGIN SELECT RAISE(ABORT, 'limit:disposable_domains_full'); END;

-- Sign-ups in a day in all (a counter row, like the log's): a flood of accounts stops at accounts_per_day_max.
CREATE TRIGGER accounts_per_day BEFORE INSERT ON accounts
BEGIN
  INSERT INTO rate_counters (key, window_start, count) VALUES ('accounts', NEW.created_at - NEW.created_at % 86400, 1)
  ON CONFLICT (key, window_start) DO UPDATE SET count = count + 1;
  SELECT RAISE(ABORT, 'limit:signups_paused')
  WHERE (SELECT count FROM rate_counters WHERE key = 'accounts' AND window_start = NEW.created_at - NEW.created_at % 86400)
    > COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'accounts_per_day_max'), 500);
END;
