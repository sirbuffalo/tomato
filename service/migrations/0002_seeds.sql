-- Stage 1, part 2: seeds, tags, versions (the heart: section 4), yanks, the reviewers' queue of moved tags, the verifier's
-- records, and the seed page's data (section 28). The registry stores METADATA only, and tightly (section 29, group A);
-- the seed's code stays in git and is never stored and never limited here.

CREATE TABLE seeds (
  id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES accounts(id),    -- immutable (trigger)
  name TEXT NOT NULL CHECK (length(name) <= 64),
  name_key TEXT NOT NULL CHECK (length(name_key) <= 64), -- `-` read as `_`
  git_url TEXT NOT NULL CHECK (length(git_url) <= 512), -- what clients fetch
  read_url TEXT NOT NULL CHECK (length(read_url) <= 512), -- an https URL the registry reads; equal to git_url when that is https
  subdir TEXT NOT NULL DEFAULT '' CHECK (length(subdir) <= 256),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (length(status) <= 16), -- pending | active | suspended | withdrawn | taken_down
  created_at INTEGER NOT NULL,
  first_listed_at INTEGER,
  moved_to TEXT CHECK (length(moved_to) <= 100),
  flags TEXT NOT NULL DEFAULT '[]' CHECK (length(CAST(flags AS BLOB)) <= 512), -- JSON list of codes the owner sees: too_many_tags, ...
  -- poll state (8.2, 8.3)
  next_poll_at INTEGER NOT NULL DEFAULT 0,
  last_poll_at INTEGER,
  poll_interval_s INTEGER NOT NULL DEFAULT 0,
  poll_failures INTEGER NOT NULL DEFAULT 0 CHECK (poll_failures >= 0 AND poll_failures <= 1000000),  -- saturates in code at poll_failures_max
  tag_set_hash TEXT CHECK (length(tag_set_hash) <= 64), -- hash of the sorted (tag, oid) pairs of the last good read: unchanged = nothing to do
  last_new_version_at INTEGER,
  host TEXT NOT NULL DEFAULT '' CHECK (length(host) <= 253), -- per-host politeness (the bucket is a rate_counters row keyed by it)
  lease_until INTEGER NOT NULL DEFAULT 0,    -- one reader per seed: UPDATE ... WHERE lease_until < now, then look at the changed-row count
  -- health (27.2) and views (8.4)
  last_ok_poll_at INTEGER,
  first_failure_at INTEGER,
  last_failure_at INTEGER,
  last_failure_kind TEXT CHECK (length(last_failure_kind) <= 32), -- gone | private | moved | unreachable | unsupported | host_incident
  health TEXT NOT NULL DEFAULT 'ok' CHECK (length(health) <= 16), -- ok | failing | warned | unreachable
  warned_at INTEGER,
  unreachable_since INTEGER,
  last_viewed_at INTEGER,                    -- a time only: no visitor, no IP
  next_view_refresh_ok_at INTEGER NOT NULL DEFAULT 0,
  view_refresh_failures INTEGER NOT NULL DEFAULT 0 CHECK (view_refresh_failures >= 0 AND view_refresh_failures <= 1000000),
  dependents_count INTEGER NOT NULL DEFAULT 0,           -- a cache (28)
  test_dependents_count INTEGER NOT NULL DEFAULT 0,      -- a cache (28.1)
  UNIQUE (owner_id, name_key)
);

CREATE TABLE tags (
  id INTEGER PRIMARY KEY,
  seed_id INTEGER NOT NULL REFERENCES seeds(id),
  tag TEXT NOT NULL CHECK (length(tag) <= 64),
  version TEXT NOT NULL CHECK (length(version) <= 64), -- parsed from the tag (v1.2.0 and 1.2.0 are both 1.2.0)
  tag_oid TEXT NOT NULL CHECK (length(tag_oid) <= 64), -- what the ref advertises
  commit_oid TEXT NOT NULL CHECK (length(commit_oid) <= 64), -- peeled; the FIRST one seen, never updated (trigger)
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  gone_at INTEGER,
  state TEXT NOT NULL DEFAULT 'seen' CHECK (length(state) <= 16), -- seen | verifying | retry | recorded | rejected | skipped_backfill | conflict
  reason TEXT CHECK (length(reason) <= 64), -- a code, never free text from the host
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 1000),
  next_attempt_at INTEGER,
  moved_commit_oid TEXT CHECK (length(moved_commit_oid) <= 64), -- the flagged move; the recorded commit never changes
  moved_seen_at INTEGER,
  alias_of INTEGER REFERENCES tags(id),      -- the second tag of one version at the same commit (v1.2.0 and 1.2.0)
  UNIQUE (seed_id, tag)
);

CREATE TABLE versions (
  id INTEGER PRIMARY KEY,
  seed_id INTEGER NOT NULL REFERENCES seeds(id),
  version TEXT NOT NULL CHECK (length(version) <= 64),
  is_pre INTEGER NOT NULL CHECK (is_pre IN (0, 1)),
  tag_id INTEGER NOT NULL REFERENCES tags(id),
  commit_oid TEXT NOT NULL CHECK (length(commit_oid) <= 64),
  content_hash TEXT NOT NULL CHECK (length(content_hash) <= 80), -- sha256:..., the seed hash v1 (see open question 43)
  tomato_min TEXT NOT NULL CHECK (length(tomato_min) <= 32),
  modules TEXT NOT NULL CHECK (length(CAST(modules AS BLOB)) <= 32768), -- JSON
  requires TEXT NOT NULL CHECK (length(CAST(requires AS BLOB)) <= 65536), -- JSON: the [seeds] table
  published_at INTEGER NOT NULL,             -- the commit's author DATE: dates only, never names or emails
  listed_at INTEGER NOT NULL,                -- the service's clock
  description TEXT CHECK (length(description) <= 1000),
  license TEXT CHECK (length(license) <= 200),
  requires_test TEXT CHECK (length(CAST(requires_test AS BLOB)) <= 65536), -- JSON: the [test-seeds] table
  targets TEXT CHECK (length(CAST(targets AS BLOB)) <= 512), -- JSON or NULL
  notes TEXT CHECK (length(CAST(notes AS BLOB)) <= 65536), -- the tag's message or the CHANGELOG section, at most notes_max_bytes
  notes_source TEXT CHECK (length(notes_source) <= 64),
  api TEXT CHECK (length(CAST(api AS BLOB)) <= 262144), -- JSON or NULL (28.5)
  UNIQUE (seed_id, version)                  -- the last line of defence of the rule: a second row for one version fails
  -- NO UPDATE of any column is ever issued: a trigger rejects it (0005)
);

CREATE TABLE yanks (
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES versions(id),
  by TEXT NOT NULL CHECK (length(by) <= 16), -- owner | reviewer
  kind TEXT NOT NULL CHECK (length(kind) <= 16), -- bug | security | malware
  reason TEXT CHECK (length(reason) <= 500),
  actor_id INTEGER,
  created_at INTEGER NOT NULL,
  undone_at INTEGER,
  undone_by INTEGER
);

CREATE TABLE tag_events (                    -- the reviewers' queue for moved tags
  id INTEGER PRIMARY KEY,
  seed_id INTEGER NOT NULL REFERENCES seeds(id),
  tag TEXT NOT NULL CHECK (length(tag) <= 64),
  kind TEXT NOT NULL CHECK (length(kind) <= 16), -- moved | conflict | gone | reappeared | rejected
  old_commit TEXT CHECK (length(old_commit) <= 64),
  new_commit TEXT CHECK (length(new_commit) <= 64),
  at INTEGER NOT NULL,
  review TEXT NOT NULL DEFAULT 'open' CHECK (length(review) <= 16), -- open | kept_first | re_armed | yanked | noted
  reviewer_id INTEGER,
  note TEXT CHECK (length(note) <= 500)
);

CREATE TABLE verifications (                 -- one job's record; the idempotency key of the job
  id INTEGER PRIMARY KEY,
  seed_id INTEGER NOT NULL REFERENCES seeds(id),
  tag TEXT NOT NULL CHECK (length(tag) <= 64),
  commit_oid TEXT NOT NULL CHECK (length(commit_oid) <= 64),
  state TEXT NOT NULL CHECK (length(state) <= 16),
  error_code TEXT CHECK (length(error_code) <= 64),
  bytes_fetched INTEGER,
  objects INTEGER,
  ms INTEGER,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (seed_id, tag, commit_oid)
);

CREATE TABLE version_docs (                  -- the page text of a version (28.3); the text itself is in R2 under pagetext/SHA256.md
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL UNIQUE REFERENCES versions(id),
  source TEXT NOT NULL CHECK (length(source) <= 64), -- SEED.md | README.md | the configured name
  sha256 TEXT NOT NULL CHECK (length(sha256) <= 64),
  size INTEGER NOT NULL CHECK (size >= 0 AND size <= 1000000),
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1))
  -- no UPDATE (trigger)
);

CREATE TABLE dependencies (                  -- the source of the "used by" lists (28)
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES versions(id),
  dep_key TEXT NOT NULL CHECK (length(dep_key) <= 100), -- the name key (owner/name with - read as _) of the required seed
  dep_name TEXT NOT NULL CHECK (length(dep_name) <= 100),
  min_version TEXT NOT NULL CHECK (length(min_version) <= 64),
  kind TEXT NOT NULL CHECK (length(kind) <= 8), -- seeds | test
  UNIQUE (version_id, dep_key, kind)
);

CREATE INDEX seeds_next_poll_at ON seeds (next_poll_at);
CREATE INDEX seeds_host ON seeds (host);
CREATE INDEX seeds_health ON seeds (health);
CREATE INDEX seeds_status ON seeds (status);
CREATE INDEX tags_seed_state ON tags (seed_id, state);
CREATE INDEX tags_state_next_attempt ON tags (state, next_attempt_at);
CREATE INDEX versions_seed ON versions (seed_id);
CREATE INDEX yanks_version ON yanks (version_id);
CREATE INDEX tag_events_review ON tag_events (review);
CREATE INDEX tag_events_seed ON tag_events (seed_id, tag);
CREATE INDEX dependencies_dep ON dependencies (dep_key, kind);
CREATE INDEX dependencies_version ON dependencies (version_id);
