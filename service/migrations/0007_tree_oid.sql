-- Stage 2: D177a (open question 43, option C). The registry ALWAYS records git's TREE oid of the seed's folder at a version's commit, with the hash algorithm named
-- (`git-sha1:` + 40 hex today, `git-sha256:` + 64 hex in a new repository), and records the client's seed hash v1 (`content_hash`) ONLY when the tree
-- was small enough to read. So `versions` gains `tree_oid` (NOT NULL) and `content_hash` becomes NULLable. SQLite cannot drop a NOT NULL, so the table
-- is rebuilt. A NULL `content_hash` is final like every other fact of a version: `versions_no_update` (recreated below) refuses every UPDATE.
--
-- The registry was never deployed, so `versions` is empty everywhere. This migration REFUSES to run on a table that has a row (it would have to
-- invent a tree oid, and a pin that is invented is worse than none); a backfill from git would be its own, reviewed step.
PRAGMA defer_foreign_keys = on;

CREATE TABLE versions_must_be_empty_guard (versions_must_be_empty_before_0007 INTEGER NOT NULL CHECK (versions_must_be_empty_before_0007 = 1));
INSERT INTO versions_must_be_empty_guard VALUES ((SELECT CASE WHEN COUNT(*) = 0 THEN 1 ELSE 0 END FROM versions));
DROP TABLE versions_must_be_empty_guard;

CREATE TABLE versions_new (
  id INTEGER PRIMARY KEY,
  seed_id INTEGER NOT NULL REFERENCES seeds(id),
  version TEXT NOT NULL CHECK (length(version) <= 64),
  is_pre INTEGER NOT NULL CHECK (is_pre IN (0, 1)),
  tag_id INTEGER NOT NULL REFERENCES tags(id),
  commit_oid TEXT NOT NULL CHECK (length(commit_oid) <= 64),
  -- git's tree oid of the SEED'S FOLDER at the commit (`git rev-parse COMMIT:SUBDIR`; the root tree for a seed at the root), ALWAYS recorded;
  -- it covers everything git has in that folder, a committed top-level builds/ included; the algorithm is part of the value
  tree_oid TEXT NOT NULL CHECK (length(tree_oid) <= 80)
    CHECK ((tree_oid GLOB 'git-sha1:*' AND length(tree_oid) = 49 AND substr(tree_oid, 10) NOT GLOB '*[^0-9a-f]*')
        OR (tree_oid GLOB 'git-sha256:*' AND length(tree_oid) = 75 AND substr(tree_oid, 12) NOT GLOB '*[^0-9a-f]*')),
  -- sha256:..., the client's seed hash v1; NULL when the tree was over the read caps (never filled later: no UPDATE of a version)
  content_hash TEXT CHECK (length(content_hash) <= 80),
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
  -- NO UPDATE of any column is ever issued: a trigger rejects it
);

DROP TABLE versions;
ALTER TABLE versions_new RENAME TO versions;

CREATE INDEX versions_seed ON versions (seed_id);

-- the triggers that were ON versions (0005, 0006), unchanged
CREATE TRIGGER versions_no_update BEFORE UPDATE ON versions BEGIN SELECT RAISE(ABORT, 'immutable:versions'); END;
CREATE TRIGGER versions_no_delete BEFORE DELETE ON versions BEGIN SELECT RAISE(ABORT, 'immutable:versions'); END;

CREATE TRIGGER versions_read_only BEFORE INSERT ON versions
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER versions_per_seed BEFORE INSERT ON versions
WHEN (SELECT COUNT(*) FROM versions WHERE seed_id = NEW.seed_id) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'versions_per_seed_max'), 1000)
BEGIN SELECT RAISE(ABORT, 'limit:version_limit_reached'); END;
