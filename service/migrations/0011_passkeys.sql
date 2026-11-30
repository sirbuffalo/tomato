-- Stage 6 (passkeys and recovery), part 1: what a passkey ceremony needs that the schema of stage 1 did not have.
-- Nothing here holds a secret: a challenge is stored as the SHA-256 of its text, and the user handle is random bytes with no meaning (WebAuthn 14.6.1).
-- Every new TEXT column has its length CHECK, the new table has its count bound (section 29, common rule 12).

-- The WebAuthn user handle of an account: 64 random bytes as base64url, made when the account registers its first passkey and never derived from
-- the username or the address (the specification forbids personal data in it). A passkey is accepted at sign-in only if the handle it returns names
-- the account that owns the credential. NULL until the first passkey; cleared when the account is deleted.
ALTER TABLE accounts ADD COLUMN webauthn_handle TEXT CHECK (length(webauthn_handle) <= 128);
CREATE UNIQUE INDEX accounts_webauthn_handle ON accounts (webauthn_handle) WHERE webauthn_handle IS NOT NULL;

-- A challenge waits here from the moment it is given to the browser until it is used (it is deleted by the use: it works ONCE, whether the
-- verification then succeeds or not), expires, or housekeeping removes it. A registration challenge is bound to the account and to the session that
-- asked for it; a sign-in challenge has no account (the passkey tells which account it is). Open ones are bounded in all and per account.
CREATE TABLE webauthn_challenges (
  id INTEGER PRIMARY KEY,
  challenge_hash TEXT NOT NULL UNIQUE CHECK (length(challenge_hash) <= 64), -- SHA-256 of the base64url challenge: 32 random bytes
  purpose TEXT NOT NULL CHECK (length(purpose) <= 16), -- register | signin
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  session_id INTEGER REFERENCES sessions(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX webauthn_challenges_expires ON webauthn_challenges (expires_at);
CREATE INDEX webauthn_challenges_account ON webauthn_challenges (account_id);

CREATE TRIGGER webauthn_challenges_read_only BEFORE INSERT ON webauthn_challenges
WHEN (SELECT read_only FROM service_state WHERE id = 1) = 1 OR COALESCE((SELECT value FROM settings WHERE key = 'service.read_only'), 'false') = 'true'
BEGIN SELECT RAISE(ABORT, 'limit:read_only'); END;

CREATE TRIGGER webauthn_challenges_open_total BEFORE INSERT ON webauthn_challenges
WHEN (SELECT COUNT(*) FROM webauthn_challenges WHERE expires_at > NEW.created_at) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'webauthn_challenges_open_max'), 20000)
BEGIN SELECT RAISE(ABORT, 'limit:webauthn_challenges_full'); END;

CREATE TRIGGER webauthn_challenges_per_account BEFORE INSERT ON webauthn_challenges
WHEN NEW.account_id IS NOT NULL
  AND (SELECT COUNT(*) FROM webauthn_challenges WHERE account_id = NEW.account_id AND expires_at > NEW.created_at) >= COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key = 'webauthn_challenges_per_account_max'), 5)
BEGIN SELECT RAISE(ABORT, 'limit:webauthn_challenge_limit_reached'); END;

-- A condition checked INSIDE a batch (D1 runs a batch as one transaction): a statement inserts here only when the condition fails, the trigger refuses the
-- row, and the whole batch is rolled back. The table therefore never holds a row.
CREATE TABLE guards (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(name) <= 32) -- which condition failed (src/db/guard.ts)
);
CREATE TRIGGER guards_never_hold_a_row BEFORE INSERT ON guards
BEGIN SELECT RAISE(ABORT, 'gone:' || NEW.name); END;
