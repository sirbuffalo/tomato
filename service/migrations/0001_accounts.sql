-- Stage 1: the D1 schema of docs/seed-registry-architecture.md section 5, part 1: settings, accounts and sign-in, the audit log.
--
-- Conventions (section 5): times are Unix seconds (UTC); every table has `id INTEGER PRIMARY KEY` unless a natural key is
-- named; ids that leave the server are random strings, never row numbers; foreign keys are ON.
-- LIMITS (section 29, common rule 12): EVERY TEXT column has a CHECK on its length, a hard ceiling that sits above the
-- setting that governs it (a setting can be lowered or raised up to the ceiling, never past it; test/unit/limits.test.ts
-- proves it). Counts are bounded by triggers in 0006 that read their limit from `settings`.
-- Booleans are INTEGER 0/1 with a CHECK. ENUMERATIONS ARE NOT CHECKED HERE ("freeze less than more", D169a): SQLite cannot
-- change a CHECK without rebuilding the table, so the allowed words live in src/db/enums.ts; only the rule of section 4
-- (a recorded tag, a recorded version) is guarded by triggers (0005).
-- No column holds a token, a password or a file: credentials are stored as hashes (S2), a passkey as its public key (S3);
-- every column is INTEGER or TEXT (test/unit/schema.test.ts reads sqlite_master to prove it).

CREATE TABLE settings (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE CHECK (length(key) <= 128),
  value TEXT NOT NULL CHECK (length(CAST(value AS BLOB)) <= 65536), -- JSON
  updated_by TEXT CHECK (length(updated_by) <= 64),
  updated_at INTEGER NOT NULL
);

CREATE TABLE accounts (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE CHECK (length(username) <= 32), -- design 1.2; IMMUTABLE (trigger), never reissued (tombstone trigger)
  skeleton TEXT NOT NULL UNIQUE CHECK (length(skeleton) <= 32), -- the lookalike key; two usernames never share one (the rule refuses it; this index catches the race)
  email TEXT CHECK (length(email) <= 254), -- as given. PRIVATE: needed to send mail; never in a log, the index, an audit detail or an error. Cleared when the account is deleted
  email_hash TEXT UNIQUE CHECK (length(email_hash) <= 64), -- HMAC-SHA-256 of the normalised address under EMAIL_HMAC_KEY: every lookup by address uses this
  email_verified_at INTEGER,
  bounced_at INTEGER,                        -- a hard bounce or complaint (10.5)
  notify_off TEXT NOT NULL DEFAULT '[]' CHECK (length(CAST(notify_off AS BLOB)) <= 1024), -- JSON list of the ordinary notice kinds the owner turned off (27.1)
  status TEXT NOT NULL DEFAULT 'active' CHECK (length(status) <= 16), -- active | suspended | deleted
  created_at INTEGER NOT NULL,
  pin TEXT NOT NULL DEFAULT '' CHECK (length(pin) <= 64), -- opaque; changes only by a reviewer's act
  similar_to TEXT CHECK (length(similar_to) <= 32), -- the older username this one is one edit away from (flagged for a reviewer)
  recovered_at INTEGER,
  package_cap_override INTEGER CHECK (package_cap_override IS NULL OR package_cap_override >= 0),  -- NULL = the setting
  verified_at INTEGER,
  verified_by INTEGER,                       -- reviewer id
  verified_how TEXT CHECK (length(verified_how) <= 16), -- profile | domain | email | call | id_seen | other
  verified_note TEXT CHECK (length(verified_note) <= 500), -- never an ID number
  CHECK (status = 'deleted' OR (email IS NOT NULL AND email_hash IS NOT NULL))
);

-- A deleted or banned account's name: never reissued. The username and the email hash are kept here (the hash only so the
-- same address cannot reuse a deleted name, section 16). A trigger (0005) writes the row when an account is deleted.
CREATE TABLE usernames_reserved (
  id INTEGER PRIMARY KEY,
  skeleton TEXT NOT NULL UNIQUE CHECK (length(skeleton) <= 32),
  username TEXT CHECK (length(username) <= 32), -- NULL for a reserved WORD
  reason TEXT NOT NULL CHECK (length(reason) <= 16), -- word | tombstone | reserved_for
  holder_note TEXT CHECK (length(holder_note) <= 500),
  email_hash TEXT CHECK (length(email_hash) <= 64),
  created_at INTEGER NOT NULL
);

CREATE TABLE login_links (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) <= 64), -- SHA-256 of a 256-bit random token
  email_hash TEXT NOT NULL CHECK (length(email_hash) <= 64),
  purpose TEXT NOT NULL CHECK (length(purpose) <= 16), -- signup | login | email_change
  username TEXT CHECK (length(username) <= 32), -- for a sign-up
  expires_at INTEGER NOT NULL,               -- 15 minutes
  used_at INTEGER,
  ip_hmac TEXT CHECK (length(ip_hmac) <= 64),
  created_at INTEGER NOT NULL
);

CREATE TABLE passkeys (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE CHECK (length(credential_id) <= 1400), -- WebAuthn: at most 1023 bytes, base64url
  public_key TEXT NOT NULL CHECK (length(public_key) <= 2048), -- the PUBLIC key only (base64url text, never a blob)
  sign_count INTEGER NOT NULL DEFAULT 0,
  transports TEXT CHECK (length(transports) <= 128),
  label TEXT CHECK (length(label) <= 64),
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE recovery_codes (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE CHECK (length(code_hash) <= 64), -- ten per account, shown once, at least 100 random bits each
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY,
  id_hash TEXT NOT NULL UNIQUE CHECK (length(id_hash) <= 64), -- the cookie holds the raw id; only its SHA-256 is stored
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  csrf_hash TEXT NOT NULL CHECK (length(csrf_hash) <= 64),
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL                -- 30 days sliding
);

CREATE TABLE api_tokens (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) <= 64), -- SHA-256 of `tsd_` + 32 random bytes; the raw value is shown once
  prefix TEXT NOT NULL CHECK (length(prefix) <= 16), -- the first characters, shown in lists
  label TEXT CHECK (length(label) <= 64),
  scopes TEXT NOT NULL CHECK (length(CAST(scopes AS BLOB)) <= 256), -- JSON: publish, yank, names, read-account
  seeds TEXT CHECK (length(CAST(seeds AS BLOB)) <= 4096), -- JSON list of owner/name, or NULL for every seed of the account
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,                      -- a time only: no IP, no user agent
  revoked_at INTEGER
);

CREATE TABLE device_codes (
  id INTEGER PRIMARY KEY,
  device_hash TEXT NOT NULL UNIQUE CHECK (length(device_hash) <= 64), -- SHA-256 of the 256-bit device code
  user_code_hash TEXT NOT NULL UNIQUE CHECK (length(user_code_hash) <= 64), -- SHA-256 of the 8-character code (the one named exception to 256 bits, 25.1)
  scopes TEXT NOT NULL CHECK (length(CAST(scopes AS BLOB)) <= 256),
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,  -- NULL until approved
  status TEXT NOT NULL DEFAULT 'pending' CHECK (length(status) <= 16), -- pending | approved | denied | used
  attempts INTEGER NOT NULL DEFAULT 0,       -- wrong user-code tries (a few per code, 25.1)
  expires_at INTEGER NOT NULL,               -- 10 minutes
  interval_s INTEGER NOT NULL,
  ip_hmac TEXT CHECK (length(ip_hmac) <= 64),
  created_at INTEGER NOT NULL
);

CREATE TABLE provider_identities (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (length(provider) <= 16), -- github | gitlab | google | apple | microsoft
  subject TEXT NOT NULL CHECK (length(subject) <= 255), -- the provider's stable user id
  email TEXT CHECK (length(email) <= 254), -- the VERIFIED address the provider gave (private)
  email_hash TEXT CHECK (length(email_hash) <= 64),
  linked_at INTEGER NOT NULL,
  last_used_at INTEGER,
  linked_how TEXT NOT NULL CHECK (length(linked_how) <= 16), -- signed_in | verified_email | signup
  UNIQUE (provider, subject),
  UNIQUE (account_id, provider)              -- so at most five rows per account
  -- NO token, name, avatar or claim column (10.7, S3)
);

CREATE TABLE oauth_used (
  id INTEGER PRIMARY KEY,
  state_hash TEXT NOT NULL UNIQUE CHECK (length(state_hash) <= 64), -- a provider callback is accepted once
  expires_at INTEGER NOT NULL
);

CREATE TABLE reserved_words (                -- the list a reviewer edits (design 1.2, 9.8); the defaults are in code (src/rules/reserved.ts)
  id INTEGER PRIMARY KEY,
  word TEXT NOT NULL UNIQUE CHECK (length(word) <= 64),
  added_by INTEGER,
  reason TEXT CHECK (length(reason) <= 256),
  created_at INTEGER NOT NULL
);

CREATE TABLE disposable_domains (            -- refused mail domains (design 9.7); a reviewer edits the list
  id INTEGER PRIMARY KEY,
  domain TEXT NOT NULL UNIQUE CHECK (length(domain) <= 253),
  added_by INTEGER,
  created_at INTEGER NOT NULL
);

-- Append-only (0005): no UPDATE except the one pseudonymising step, no DELETE except of rows an archive in `audit_archives` covers.
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,      -- AUTOINCREMENT: an id is never reused after an archived row is deleted
  at INTEGER NOT NULL,
  actor_kind TEXT NOT NULL CHECK (length(actor_kind) <= 16), -- account | token | reviewer | system
  actor_id INTEGER,                          -- NULL for the system; NEGATIVE once pseudonymised
  action TEXT NOT NULL CHECK (length(action) <= 64),
  target TEXT CHECK (length(target) <= 256),
  detail TEXT NOT NULL DEFAULT '{}' CHECK (length(CAST(detail AS BLOB)) <= 4096), -- JSON; never an email address, a token or a code (a test scans it)
  public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1)),
  pseudonymised_at INTEGER                   -- set by the retention job (audit_retention_days): the ONE change the trigger allows
);

-- One row per archive of audit rows written to R2 (section 29: append-only data cannot be trimmed, it is archived and then removed from D1).
CREATE TABLE audit_archives (
  id INTEGER PRIMARY KEY,
  first_id INTEGER NOT NULL,
  last_id INTEGER NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count > 0),
  sha256 TEXT NOT NULL CHECK (length(sha256) <= 64), -- of the archived NDJSON object
  r2_key TEXT NOT NULL UNIQUE CHECK (length(r2_key) <= 256),
  created_at INTEGER NOT NULL,
  CHECK (last_id >= first_id)
);

CREATE INDEX accounts_email_hash ON accounts (email_hash);
CREATE INDEX login_links_expires ON login_links (expires_at);
CREATE INDEX login_links_email_hash ON login_links (email_hash, created_at);
CREATE INDEX passkeys_account ON passkeys (account_id);
CREATE INDEX recovery_codes_account ON recovery_codes (account_id);
CREATE INDEX sessions_account ON sessions (account_id);
CREATE INDEX sessions_expires ON sessions (expires_at);
CREATE INDEX api_tokens_account ON api_tokens (account_id);
CREATE INDEX device_codes_expires ON device_codes (expires_at);
CREATE INDEX device_codes_account ON device_codes (account_id);
CREATE INDEX provider_identities_account ON provider_identities (account_id);
CREATE INDEX provider_identities_email_hash ON provider_identities (email_hash);
CREATE INDEX oauth_used_expires ON oauth_used (expires_at);
CREATE INDEX audit_log_at ON audit_log (at);
CREATE INDEX audit_log_action ON audit_log (action, at);
CREATE INDEX audit_log_actor ON audit_log (actor_kind, actor_id, at);
