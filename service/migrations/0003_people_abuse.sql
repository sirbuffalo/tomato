-- Stage 1, part 3: people's decisions and abuse controls (sections 5, 11, 14). A person's decision has a row with decided_by,
-- decided_at and a reason. NO column can hold a file or an image. Every text is bounded (section 29).

CREATE TABLE verification_requests (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'open' CHECK (length(status) <= 16), -- open | needs_more | approved | declined
  evidence_kinds TEXT NOT NULL DEFAULT '[]' CHECK (length(CAST(evidence_kinds AS BLOB)) <= 256), -- JSON list: profile, domain, email, call, id_offered
  evidence_text TEXT CHECK (length(CAST(evidence_text AS BLOB)) <= 8192), -- deleted evidence_retention_days after the decision
  links TEXT CHECK (length(CAST(links AS BLOB)) <= 4096), -- deleted with it
  created_at INTEGER NOT NULL,
  decided_by INTEGER,
  decided_how TEXT CHECK (length(decided_how) <= 16), -- as accounts.verified_how
  decided_at INTEGER,
  note TEXT CHECK (length(note) <= 500) -- kept; never an ID number
);

CREATE TABLE short_name_requests (
  id INTEGER PRIMARY KEY,
  seed_id INTEGER NOT NULL REFERENCES seeds(id),
  name TEXT NOT NULL CHECK (length(name) <= 64),
  status TEXT NOT NULL DEFAULT 'open' CHECK (length(status) <= 16), -- open | approved | refused | withdrawn
  requested_by INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL,
  decided_by INTEGER,
  decided_at INTEGER,
  reason TEXT CHECK (length(reason) <= 500)
);

CREATE TABLE short_names (
  id INTEGER PRIMARY KEY,
  seed_id INTEGER NOT NULL REFERENCES seeds(id),
  name TEXT NOT NULL CHECK (length(name) <= 64),
  name_key TEXT NOT NULL UNIQUE CHECK (length(name_key) <= 64),
  status TEXT NOT NULL DEFAULT 'active' CHECK (length(status) <= 16), -- active | released
  decided_by INTEGER,
  reason TEXT CHECK (length(reason) <= 500),
  created_at INTEGER NOT NULL,
  released_at INTEGER                         -- held 90 days after release
);

CREATE TABLE reports (
  id INTEGER PRIMARY KEY,
  seed_id INTEGER REFERENCES seeds(id),
  version TEXT CHECK (length(version) <= 64),
  kind TEXT NOT NULL CHECK (length(kind) <= 32),
  text TEXT NOT NULL CHECK (length(CAST(text AS BLOB)) <= 8192),
  contact TEXT CHECK (length(contact) <= 256), -- optional
  reporter_account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  ip_hmac TEXT CHECK (length(ip_hmac) <= 64),
  status TEXT NOT NULL DEFAULT 'open' CHECK (length(status) <= 16),
  decided_by INTEGER,
  created_at INTEGER NOT NULL,
  closed_at INTEGER
);

CREATE TABLE pow_used (                       -- a solved challenge is accepted once; rows are deleted after expiry
  id INTEGER PRIMARY KEY,
  challenge_id TEXT NOT NULL UNIQUE CHECK (length(challenge_id) <= 128),
  expires_at INTEGER NOT NULL
);

CREATE TABLE rate_counters (                  -- exact per-account and per-IP quotas; IPs only as a keyed HMAC; rows older than rate_counter_keep_s are deleted
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL CHECK (length(key) <= 256), -- e.g. ip:HMAC:signup, host:HOST:read, audit:account:12
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  UNIQUE (key, window_start)
);

CREATE INDEX verification_requests_account ON verification_requests (account_id, status);
CREATE INDEX short_name_requests_seed ON short_name_requests (seed_id, status);
CREATE INDEX short_name_requests_by ON short_name_requests (requested_by, status);
CREATE INDEX short_names_seed ON short_names (seed_id);
CREATE INDEX reports_status ON reports (status, created_at);
CREATE INDEX pow_used_expires ON pow_used (expires_at);
CREATE INDEX rate_counters_window ON rate_counters (window_start);
