CREATE TABLE origin_objects (
  key TEXT PRIMARY KEY,
  data BLOB NOT NULL,
  etag TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0 AND length(data) = size),
  metadata TEXT NOT NULL CHECK (json_valid(metadata)),
  cache_control TEXT
) STRICT;

CREATE TABLE origin_object_usage (id INTEGER PRIMARY KEY CHECK (id = 1), bytes INTEGER NOT NULL) STRICT;
INSERT INTO origin_object_usage VALUES (1, 0);

CREATE TRIGGER origin_objects_insert AFTER INSERT ON origin_objects BEGIN
  UPDATE origin_object_usage SET bytes = bytes + NEW.size + length(CAST(NEW.metadata AS BLOB)) WHERE id = 1;
END;
CREATE TRIGGER origin_objects_update AFTER UPDATE ON origin_objects BEGIN
  UPDATE origin_object_usage SET bytes = bytes + NEW.size + length(CAST(NEW.metadata AS BLOB))
    - OLD.size - length(CAST(OLD.metadata AS BLOB)) WHERE id = 1;
END;
CREATE TRIGGER origin_objects_delete AFTER DELETE ON origin_objects BEGIN
  UPDATE origin_object_usage SET bytes = bytes - OLD.size - length(CAST(OLD.metadata AS BLOB)) WHERE id = 1;
END;

CREATE TABLE origin_jobs (
  id INTEGER PRIMARY KEY,
  message TEXT NOT NULL CHECK (json_valid(message)),
  kind TEXT NOT NULL CHECK(kind IN ('poll', 'verify', 'generate', 'mail')),
  due INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'dead')),
  error TEXT
) STRICT;
CREATE INDEX origin_jobs_due ON origin_jobs (state, due, id);

CREATE TABLE origin_mail_budget (
  period TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL CHECK (attempts > 0)
) STRICT;
