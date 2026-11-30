-- Active reviewer recoveries only. Completed and cancelled actions are retained in the audit log.
CREATE TABLE recoveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE,
  started_at INTEGER NOT NULL,
  effective_at INTEGER NOT NULL,
  changes_pin INTEGER NOT NULL CHECK (changes_pin IN (0, 1) AND (changes_pin = 0 OR new_hash IS NOT NULL)),
  new_sealed TEXT CHECK (length(new_sealed) <= 1024),
  new_hash TEXT CHECK (length(new_hash) <= 64),
  link_hash TEXT UNIQUE CHECK (length(link_hash) <= 64),
  link_expires_at INTEGER,
  confirmed_at INTEGER,
  CHECK (
    (new_sealed IS NULL AND new_hash IS NULL AND link_hash IS NULL AND link_expires_at IS NULL AND confirmed_at IS NULL)
    OR (new_sealed IS NOT NULL AND new_hash IS NOT NULL AND (
      (link_hash IS NOT NULL AND link_expires_at IS NOT NULL AND confirmed_at IS NULL)
      OR (link_hash IS NULL AND link_expires_at IS NULL AND confirmed_at IS NOT NULL)
    ))
  )
);
CREATE INDEX recoveries_expiring ON recoveries (link_expires_at) WHERE link_expires_at IS NOT NULL;

CREATE TRIGGER recoveries_open_total BEFORE INSERT ON recoveries
WHEN (SELECT count(*) FROM recoveries) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'recoveries_open_max'), 1000)
BEGIN SELECT RAISE(ABORT, 'limit:recoveries_full'); END;

CREATE TRIGGER recoveries_read_only BEFORE INSERT ON recoveries
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;
