-- Stage 6 (passkeys and recovery), part 2: the change of an account's email address (design 1.6, architecture 27.4).
--
-- A change is PENDING: it is asked for from a signed-in session with a recent sign-in, the NEW address is confirmed by a link mailed to it, and then it
-- waits `email_change_window_days` (7) before it takes effect. Until then the OLD address is still the account's address: it keeps getting mail and its
-- sign-in links work, so its owner can sign in and cancel (a notice never carries a one-click link, 27.1). One change per account at a time.
-- The new address is stored SEALED (AES-GCM under a subkey of SEAL_KEY, like the outbox) and erased with the row: when the change takes effect, is
-- cancelled, is replaced by another, or the account is deleted. Only its keyed hash (`new_hash`) is readable.

CREATE TABLE email_changes (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL UNIQUE REFERENCES accounts(id) ON DELETE CASCADE, -- one pending change per account
  new_sealed TEXT NOT NULL CHECK (length(new_sealed) <= 1024), -- the new address, sealed
  new_hash TEXT NOT NULL CHECK (length(new_hash) <= 64), -- its email_hash: one account per mailbox is checked again when the change takes effect
  link_hash TEXT CHECK (length(link_hash) <= 64), -- SHA-256 of the 256-bit token mailed to the NEW address; NULL once confirmed
  link_expires_at INTEGER,
  status TEXT NOT NULL CHECK (length(status) <= 16), -- requested | confirmed
  requested_at INTEGER NOT NULL,
  confirmed_at INTEGER,
  apply_at INTEGER -- when it takes effect: confirmed_at + the window; NULL until confirmed
);
CREATE UNIQUE INDEX email_changes_link ON email_changes (link_hash) WHERE link_hash IS NOT NULL;
CREATE INDEX email_changes_apply ON email_changes (apply_at);

CREATE TRIGGER email_changes_read_only BEFORE INSERT ON email_changes
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;
