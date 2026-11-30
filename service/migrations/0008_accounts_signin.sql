-- Stage 5 (accounts and sign-in): the few columns the stage needed that the schema of stage 1 did not have.
-- Numbers that matter more than usual: nothing here holds a secret; every new TEXT column has its CHECK (section 29).

-- 27.5: ordinary notices over the hour's limit are FOLDED into one digest mail; a folded row is marked when its digest is queued.
ALTER TABLE notices ADD COLUMN digest_sent_at INTEGER;

-- 10 (device login, RFC 8628): the time of the last poll (for `slow_down`), the number of polls (a bound on one row's writes), the label the
-- machine gave itself (it becomes the token's label).
ALTER TABLE device_codes ADD COLUMN last_poll_at INTEGER;
ALTER TABLE device_codes ADD COLUMN polls INTEGER NOT NULL DEFAULT 0;
ALTER TABLE device_codes ADD COLUMN label TEXT CHECK (length(label) <= 64);

CREATE INDEX notices_digest ON notices (status, digest_sent_at);

-- 25.2 rule 12 / section 29: a device code is started with NO sign-in, so the rows open in all are bounded here as well as per IP (and a /64 is one IP).
CREATE TRIGGER device_codes_open_total BEFORE INSERT ON device_codes
WHEN (SELECT COUNT(*) FROM device_codes WHERE expires_at > NEW.created_at) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'device_codes_open_max'), 20000)
BEGIN SELECT RAISE(ABORT, 'limit:device_codes_full'); END;
