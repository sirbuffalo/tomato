-- Stage 1, part 4: the generated index's bookkeeping, the mail outbox, the transparency log (section 24), the notices
-- (section 27) and the service's storage state (section 29).

CREATE TABLE index_state (                    -- one row
  id INTEGER PRIMARY KEY CHECK (id = 1),
  serial INTEGER NOT NULL DEFAULT 0,
  head_sha256 TEXT CHECK (length(head_sha256) <= 64),
  dirty INTEGER NOT NULL DEFAULT 0 CHECK (dirty IN (0, 1)),
  lease_until INTEGER NOT NULL DEFAULT 0,     -- taken by one conditional UPDATE: only one generator runs
  generated_at INTEGER,
  last_generate_queued_at INTEGER,            -- generate_min_gap_s counts from it
  log_size INTEGER NOT NULL DEFAULT 0,
  log_root TEXT NOT NULL DEFAULT 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' CHECK (length(log_root) <= 64) -- SHA-256 of the empty string: the root of the empty tree (24.1)
);
INSERT INTO index_state (id) VALUES (1);

CREATE TABLE index_pieces (                   -- what the head of each serial listed; rows of serials older than index_keep_serials are deleted
  id INTEGER PRIMARY KEY,
  serial INTEGER NOT NULL,
  shard TEXT NOT NULL CHECK (length(shard) <= 32),
  sha256 TEXT NOT NULL CHECK (length(sha256) <= 64),
  size INTEGER NOT NULL CHECK (size >= 0),
  UNIQUE (serial, shard)
);

CREATE TABLE outbox_mail (                    -- queued in the transaction of the act that causes it; sent by the consumer (the only caller of the Mailer)
  id INTEGER PRIMARY KEY,
  account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
  to_sealed TEXT CHECK (length(CAST(to_sealed AS BLOB)) <= 2048), -- SEALED (AES-GCM under a subkey of SEAL_KEY); erased (NULL) when the mail is sent
  template TEXT NOT NULL CHECK (length(template) <= 64),
  data_sealed TEXT CHECK (length(CAST(data_sealed AS BLOB)) <= 16384), -- SEALED; erased when sent, so a raw link token is never stored readable
  status TEXT NOT NULL DEFAULT 'queued' CHECK (length(status) <= 16), -- queued | sending | sent | failed | dead
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 1000),
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  message_id TEXT CHECK (length(message_id) <= 256)
);

CREATE TABLE log_entries (                    -- the source of truth of the transparency log (24.2); triggers reject UPDATE and DELETE (0005)
  idx INTEGER PRIMARY KEY,                    -- from 0, no gaps, assigned in the transaction that records the event (a trigger enforces "the next one")
  kind TEXT NOT NULL CHECK (length(kind) <= 16), -- version | yank | unyank | takedown
  seed_id INTEGER NOT NULL REFERENCES seeds(id),
  version TEXT CHECK (length(version) <= 64), -- NULL for a takedown
  leaf TEXT NOT NULL CHECK (length(leaf) <= 512), -- the line of 24.2, with its closing newline
  leaf_hash TEXT NOT NULL CHECK (length(leaf_hash) <= 64), -- hex of SHA-256(0x00 || leaf)
  at INTEGER NOT NULL
);

CREATE TABLE log_heads (                      -- the log head of each serial; no UPDATE, no DELETE
  id INTEGER PRIMARY KEY,
  serial INTEGER NOT NULL UNIQUE,
  size INTEGER NOT NULL CHECK (size >= 0),
  root TEXT NOT NULL CHECK (length(root) <= 64),
  checkpoint TEXT NOT NULL CHECK (length(checkpoint) <= 2048), -- the signed note's text
  created_at INTEGER NOT NULL
);

CREATE TABLE notices (                        -- one notice per problem (27.5); NEVER the address or the text
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (length(kind) <= 64),
  subject_key TEXT NOT NULL CHECK (length(subject_key) <= 256), -- e.g. the seed's owner/name, or a tag
  state_key TEXT NOT NULL CHECK (length(state_key) <= 256), -- the state of the problem: a different state is a new notice
  first_sent_at INTEGER NOT NULL,
  last_sent_at INTEGER NOT NULL,
  reminders INTEGER NOT NULL DEFAULT 0 CHECK (reminders >= 0 AND reminders <= 1000),
  resolved_at INTEGER,
  status TEXT NOT NULL CHECK (length(status) <= 16), -- sent | suppressed | digested
  UNIQUE (account_id, kind, subject_key, state_key)
);

-- One row: what the service knows about its own size and whether writes that grow storage are stopped (section 29).
-- `read_only` is set by the measuring job (stage 11) when storage passes `storage.readonly_pct` of a plan limit,
-- or by hand; the triggers of 0006 then refuse every INSERT that adds user-driven data. A setting `service.read_only`
-- does the same.
CREATE TABLE service_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  read_only INTEGER NOT NULL DEFAULT 0 CHECK (read_only IN (0, 1)),
  reason TEXT CHECK (length(reason) <= 64), -- d1_budget | r2_budget | manual
  since INTEGER,
  alert_level TEXT NOT NULL DEFAULT 'ok' CHECK (length(alert_level) <= 16), -- ok | alert | read_only
  d1_bytes INTEGER,
  r2_bytes INTEGER,
  measured_at INTEGER
);
INSERT INTO service_state (id) VALUES (1);

CREATE INDEX outbox_mail_status ON outbox_mail (status, next_attempt_at);
CREATE INDEX outbox_mail_account ON outbox_mail (account_id, status);
CREATE INDEX outbox_mail_created ON outbox_mail (created_at);
CREATE INDEX log_entries_seed_version ON log_entries (seed_id, version);
CREATE INDEX log_entries_at ON log_entries (at);
CREATE INDEX notices_account_kind ON notices (account_id, kind);
CREATE INDEX notices_last_sent ON notices (last_sent_at);
