-- Access identities are independent of the public Seeds account system. Keep a
-- revoked identity's row so audit actor IDs remain attributable.
CREATE TABLE review_roles (
  id INTEGER PRIMARY KEY,
  identity_hash TEXT NOT NULL UNIQUE CHECK (length(identity_hash) = 64),
  role TEXT NOT NULL CHECK (role IN ('reviewer', 'admin')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);

CREATE TABLE release_advice (
  id INTEGER PRIMARY KEY,
  tag_id INTEGER NOT NULL REFERENCES tags(id),
  recorded_at INTEGER NOT NULL,
  actor_id INTEGER NOT NULL REFERENCES review_roles(id),
  identity TEXT NOT NULL CHECK (length(CAST(identity AS BLOB)) <= 4096),
  evidence TEXT NOT NULL CHECK (length(CAST(evidence AS BLOB)) <= 8192),
  model TEXT CHECK (length(model) <= 128),
  note TEXT CHECK (length(note) BETWEEN 1 AND 400),
  outcome TEXT NOT NULL CHECK (outcome IN ('consistent', 'needs_review', 'unable_to_verify')),
  reviewed_at INTEGER,
  reviewed_by INTEGER REFERENCES review_roles(id),
  disposition TEXT CHECK (disposition IN ('uphold', 'override', 'independent')),
  reason TEXT CHECK (length(reason) BETWEEN 1 AND 500)
);
CREATE INDEX release_advice_queue ON release_advice (tag_id, id DESC);

ALTER TABLE reports ADD COLUMN decided_reason TEXT CHECK (length(decided_reason) <= 500);
ALTER TABLE reports ADD COLUMN owner_asked_at INTEGER;
ALTER TABLE accounts ADD COLUMN lookalike_reviewed_at INTEGER;
ALTER TABLE accounts ADD COLUMN moderation_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE short_name_requests ADD COLUMN asked_at INTEGER;
ALTER TABLE verification_requests ADD COLUMN review_revision INTEGER NOT NULL DEFAULT 0;

CREATE TRIGGER verification_response_read_only BEFORE UPDATE OF status ON verification_requests
WHEN OLD.status = 'needs_more' AND NEW.status = 'open' AND (
  (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
)
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE INDEX accounts_lookalike_open ON accounts (id) WHERE similar_to IS NOT NULL AND lookalike_reviewed_at IS NULL;
CREATE INDEX tags_rejected_review ON tags (id) WHERE state = 'rejected';
CREATE TRIGGER release_advice_read_only BEFORE INSERT ON release_advice
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;
CREATE TRIGGER release_advice_limit BEFORE INSERT ON release_advice
WHEN (SELECT COUNT(*) FROM release_advice WHERE tag_id = NEW.tag_id) >= 100
BEGIN SELECT RAISE(ABORT, 'limit:review_history_full'); END;

CREATE VIEW review_release_targets AS
SELECT t.id, a.username || '/' || s.name AS seed, s.id AS seed_id,
      s.read_url, s.subdir, t.version, t.tag, t.tag_oid, t.commit_oid, t.state, t.gone_at, t.moved_commit_oid,
      v.tree_oid, v.content_hash, f.state AS verified, f.error_code AS verifier_reason,
      f.finished_at AS verification_finished,
      EXISTS (SELECT 1 FROM log_entries l JOIN index_state i ON i.id = 1 AND l.idx < i.log_size
              WHERE l.kind = 'version' AND l.seed_id = v.seed_id AND l.version = v.version) AS published
    FROM tags t JOIN seeds s ON s.id = t.seed_id JOIN accounts a ON a.id = s.owner_id
    LEFT JOIN versions v ON v.seed_id = t.seed_id AND v.tag_id = COALESCE(t.alias_of, t.id) AND v.commit_oid = t.commit_oid
    LEFT JOIN verifications f ON f.seed_id = t.seed_id AND f.tag = t.tag AND f.commit_oid = t.commit_oid;

CREATE TRIGGER release_advice_evidence_immutable BEFORE UPDATE ON release_advice
WHEN NEW.id IS NOT OLD.id OR NEW.tag_id IS NOT OLD.tag_id OR NEW.recorded_at IS NOT OLD.recorded_at OR NEW.actor_id IS NOT OLD.actor_id
  OR NEW.identity IS NOT OLD.identity OR NEW.evidence IS NOT OLD.evidence OR NEW.model IS NOT OLD.model OR NEW.note IS NOT OLD.note
  OR NEW.outcome IS NOT OLD.outcome OR OLD.reviewed_at IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'immutable:release_advice'); END;
