ALTER TABLE api_tokens ADD COLUMN first_published_at INTEGER;

-- Registry writes remember only bounded public acknowledgements and request hashes.
CREATE TABLE registry_idempotency (
  key_hash TEXT PRIMARY KEY CHECK (length(key_hash) <= 64),
  request_hash TEXT NOT NULL CHECK (length(request_hash) <= 64),
  claim TEXT NOT NULL CHECK (length(claim) <= 22),
  expires_at INTEGER NOT NULL,
  locked_until INTEGER NOT NULL,
  status INTEGER CHECK (status BETWEEN 200 AND 499),
  response TEXT CHECK (length(CAST(response AS BLOB)) <= 4096),
  retry_after TEXT CHECK (length(retry_after) <= 16),
  CHECK ((status IS NULL) = (response IS NULL))
);
CREATE INDEX registry_idempotency_expiry ON registry_idempotency (expires_at);

CREATE TRIGGER registry_idempotency_limit BEFORE INSERT ON registry_idempotency
WHEN NOT EXISTS (SELECT 1 FROM registry_idempotency WHERE key_hash = NEW.key_hash)
  AND (SELECT COUNT(*) FROM registry_idempotency) >= COALESCE(
    (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'idempotency_rows_max'), 20000)
BEGIN SELECT RAISE(ABORT, 'limit:idempotency_full'); END;

ALTER TABLE verification_requests ADD COLUMN public_id TEXT CHECK (length(public_id) <= 22);
ALTER TABLE verification_requests ADD COLUMN domain_challenge TEXT CHECK (length(domain_challenge) <= 22);
ALTER TABLE short_name_requests ADD COLUMN public_id TEXT CHECK (length(public_id) <= 22);
ALTER TABLE reports ADD COLUMN public_id TEXT CHECK (length(public_id) <= 22);
CREATE UNIQUE INDEX verification_requests_public_id ON verification_requests (public_id);
CREATE UNIQUE INDEX short_name_requests_public_id ON short_name_requests (public_id);
CREATE UNIQUE INDEX reports_public_id ON reports (public_id);
CREATE INDEX verification_evidence_expiry ON verification_requests (decided_at) WHERE evidence_text IS NOT NULL OR links IS NOT NULL OR domain_challenge IS NOT NULL;
CREATE INDEX reports_ip_expiry ON reports (created_at) WHERE ip_hmac IS NOT NULL;
CREATE INDEX reports_closed_at ON reports (closed_at);
CREATE INDEX version_log_lookup ON log_entries (seed_id, version, kind);
CREATE INDEX seeds_catalog ON seeds (status, owner_id, name_key);
CREATE INDEX short_name_requests_open_name ON short_name_requests (name) WHERE status = 'open';

-- Build a numeric sort key for the registry's fixed MAJOR.MINOR.PATCH[-pre.N] grammar.
CREATE VIEW registry_version_order AS
WITH split AS (
  SELECT id, seed_id, is_pre, version, substr(version, instr(version, '.') + 1) AS rest FROM versions
)
SELECT id, seed_id, version,
  printf('%d.%09d.%09d.%09d.%09d', 1 - is_pre, CAST(version AS INTEGER), CAST(rest AS INTEGER),
    CAST(substr(rest, instr(rest, '.') + 1) AS INTEGER),
    CASE is_pre WHEN 1 THEN CAST(substr(version, instr(version, '-') + 5) AS INTEGER) ELSE 0 END) AS rank
FROM split;

ALTER TABLE short_name_requests ADD COLUMN skeleton TEXT CHECK (length(skeleton) <= 64);
ALTER TABLE short_names ADD COLUMN skeleton TEXT CHECK (length(skeleton) <= 64);
CREATE INDEX short_name_request_skeleton ON short_name_requests (skeleton) WHERE status = 'open';
CREATE INDEX short_names_skeleton ON short_names (skeleton);
CREATE TRIGGER short_name_requests_total BEFORE INSERT ON short_name_requests
WHEN (SELECT COUNT(*) FROM short_name_requests WHERE requested_by = NEW.requested_by) >= COALESCE(
    (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'short_name_requests_per_account_max'), 100)
BEGIN SELECT RAISE(ABORT, 'limit:name_requests_open'); END;

CREATE TRIGGER pow_used_total BEFORE INSERT ON pow_used
WHEN NOT EXISTS (SELECT 1 FROM pow_used WHERE challenge_id = NEW.challenge_id)
  AND (SELECT COUNT(*) FROM pow_used) >= COALESCE(
    (SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'pow_used_max'), 20000)
BEGIN SELECT RAISE(ABORT, 'limit:pow_full'); END;

CREATE VIEW registry_api_versions AS
SELECT v.id, v.seed_id, v.version, v.is_pre, v.commit_oid, v.tree_oid, v.content_hash, v.published_at, v.listed_at,
  v.tomato_min, v.modules, v.requires, v.requires_test, v.description, v.license, v.targets, v.notes, v.notes_source,
  o.rank, t.tag, t.moved_seen_at, y.kind AS yank_kind, y.reason AS yank_reason, y.by AS yank_by,
  d.source AS doc_source, d.sha256 AS doc_hash, d.size AS doc_size, d.truncated AS doc_truncated,
  CASE WHEN l.idx < i.log_size THEN i.serial ELSE NULL END AS index_serial
FROM versions v JOIN registry_version_order o ON o.id = v.id JOIN tags t ON t.id = v.tag_id
LEFT JOIN yanks y ON y.id = (
  SELECT id FROM yanks WHERE version_id = v.id AND undone_at IS NULL ORDER BY (by = 'reviewer') DESC, id DESC LIMIT 1
)
LEFT JOIN version_docs d ON d.version_id = v.id
LEFT JOIN log_entries l ON l.seed_id = v.seed_id AND l.version = v.version AND l.kind = 'version'
JOIN index_state i ON i.id = 1;

CREATE VIEW registry_published_version_order AS
SELECT o.id, o.seed_id, o.rank
FROM registry_version_order o JOIN versions v ON v.id = o.id
JOIN log_entries l ON l.seed_id = v.seed_id AND l.version = v.version AND l.kind = 'version'
JOIN index_state i ON i.id = 1 AND l.idx < i.log_size
WHERE NOT EXISTS (
  -- Owner and reviewer yanks are independent. The last signed event from either actor decides that actor's state.
  -- In the v1 leaf, ' reviewer ' can only be the actor field of one of these two kinds.
  SELECT 1 FROM (
    SELECT e.kind, ROW_NUMBER() OVER (
      PARTITION BY instr(e.leaf, ' reviewer ') > 0 ORDER BY e.idx DESC
    ) AS position
    FROM log_entries e
    WHERE e.seed_id = o.seed_id AND e.version = v.version AND e.kind IN ('yank', 'unyank') AND e.idx < i.log_size
  ) latest
  WHERE latest.position = 1 AND latest.kind = 'yank'
);

CREATE VIEW registry_dependents AS
SELECT d.dep_key, a.username || '/' || s.name AS seed, v.version,
  CASE WHEN SUM(d.kind = 'seeds') > 0 THEN 'seeds' ELSE 'test' END AS kind
FROM dependencies d JOIN registry_published_version_order e ON e.id = d.version_id
JOIN versions v ON v.id = e.id JOIN seeds s ON s.id = e.seed_id AND s.status = 'active'
JOIN accounts a ON a.id = s.owner_id
WHERE NOT EXISTS (SELECT 1 FROM registry_published_version_order newer WHERE newer.seed_id = e.seed_id AND newer.rank > e.rank)
GROUP BY d.dep_key, s.id, a.username, s.name, v.version;
