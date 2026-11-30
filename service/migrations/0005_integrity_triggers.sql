-- Stage 1, part 5: the triggers that make the facts final (section 4, 5, 24, 25). A trigger aborts with a message that starts
-- `immutable:` and names the table; code that sees such an error knows the write was refused on purpose.

-- A recorded version never changes and is never deleted: "recorded means final" (section 2, 4).
CREATE TRIGGER versions_no_update BEFORE UPDATE ON versions BEGIN SELECT RAISE(ABORT, 'immutable:versions'); END;
CREATE TRIGGER versions_no_delete BEFORE DELETE ON versions BEGIN SELECT RAISE(ABORT, 'immutable:versions'); END;
CREATE TRIGGER version_docs_no_update BEFORE UPDATE ON version_docs BEGIN SELECT RAISE(ABORT, 'immutable:version_docs'); END;
CREATE TRIGGER version_docs_no_delete BEFORE DELETE ON version_docs BEGIN SELECT RAISE(ABORT, 'immutable:version_docs'); END;
CREATE TRIGGER dependencies_no_update BEFORE UPDATE ON dependencies BEGIN SELECT RAISE(ABORT, 'immutable:dependencies'); END;
CREATE TRIGGER dependencies_no_delete BEFORE DELETE ON dependencies BEGIN SELECT RAISE(ABORT, 'immutable:dependencies'); END;

-- The transparency log's rows (24): neither changed nor removed, ever. `idx` is always the next one: no gap, no reuse, no fork.
CREATE TRIGGER log_entries_no_update BEFORE UPDATE ON log_entries BEGIN SELECT RAISE(ABORT, 'immutable:log_entries'); END;
CREATE TRIGGER log_entries_no_delete BEFORE DELETE ON log_entries BEGIN SELECT RAISE(ABORT, 'immutable:log_entries'); END;
CREATE TRIGGER log_entries_next_idx BEFORE INSERT ON log_entries
WHEN NEW.idx IS NOT (SELECT COALESCE(MAX(idx) + 1, 0) FROM log_entries)
BEGIN SELECT RAISE(ABORT, 'invalid:log_entries_idx'); END;
CREATE TRIGGER log_heads_no_update BEFORE UPDATE ON log_heads BEGIN SELECT RAISE(ABORT, 'immutable:log_heads'); END;
CREATE TRIGGER log_heads_no_delete BEFORE DELETE ON log_heads BEGIN SELECT RAISE(ABORT, 'immutable:log_heads'); END;

-- The audit log (25.2 rule 11): append-only. The ONLY update allowed is the retention job's pseudonymising step: it sets
-- pseudonymised_at and turns actor_id into a negative number, and changes nothing else. A row can be DELETED only after an
-- archive of it was recorded in `audit_archives` (section 29: bounded storage; the archive is the R2 copy).
CREATE TRIGGER audit_log_no_update BEFORE UPDATE ON audit_log
WHEN NOT (OLD.pseudonymised_at IS NULL AND NEW.pseudonymised_at IS NOT NULL AND COALESCE(NEW.actor_id, 0) < 0
  AND NEW.id = OLD.id AND NEW.at = OLD.at AND NEW.actor_kind = OLD.actor_kind AND NEW.action = OLD.action
  AND NEW.target IS OLD.target AND NEW.detail = OLD.detail AND NEW.public = OLD.public)
BEGIN SELECT RAISE(ABORT, 'immutable:audit_log'); END;
CREATE TRIGGER audit_log_no_delete BEFORE DELETE ON audit_log
WHEN NOT EXISTS (SELECT 1 FROM audit_archives a WHERE OLD.id BETWEEN a.first_id AND a.last_id)
BEGIN SELECT RAISE(ABORT, 'immutable:audit_log'); END;
CREATE TRIGGER audit_archives_no_update BEFORE UPDATE ON audit_archives BEGIN SELECT RAISE(ABORT, 'immutable:audit_archives'); END;
CREATE TRIGGER audit_archives_no_delete BEFORE DELETE ON audit_archives BEGIN SELECT RAISE(ABORT, 'immutable:audit_archives'); END;
CREATE TRIGGER audit_archives_in_order BEFORE INSERT ON audit_archives
WHEN NEW.first_id <= (SELECT COALESCE(MAX(last_id), 0) FROM audit_archives)
BEGIN SELECT RAISE(ABORT, 'invalid:audit_archives_range'); END;

-- A tag row keeps the commit it was first seen at (a moved tag is FLAGGED in moved_commit_oid, never followed, 4.4), and a
-- recorded or conflicting tag never leaves that state. A rejected tag may be re-armed by a reviewer, so it is not final here.
CREATE TRIGGER tags_identity_fixed BEFORE UPDATE OF seed_id, tag, version, commit_oid, first_seen_at ON tags
WHEN NEW.seed_id IS NOT OLD.seed_id OR NEW.tag IS NOT OLD.tag OR NEW.version IS NOT OLD.version
  OR NEW.commit_oid IS NOT OLD.commit_oid OR NEW.first_seen_at IS NOT OLD.first_seen_at
BEGIN SELECT RAISE(ABORT, 'immutable:tags'); END;
CREATE TRIGGER tags_final_states BEFORE UPDATE OF state ON tags
WHEN OLD.state IN ('recorded', 'conflict') AND NEW.state IS NOT OLD.state
BEGIN SELECT RAISE(ABORT, 'immutable:tags_state'); END;
CREATE TRIGGER tags_no_delete BEFORE DELETE ON tags BEGIN SELECT RAISE(ABORT, 'immutable:tags'); END;

-- Owners and names: a seed never changes owner or name (a move is `moved_to`), a username is never renamed.
CREATE TRIGGER seeds_identity_fixed BEFORE UPDATE OF owner_id, name, name_key ON seeds
WHEN NEW.owner_id IS NOT OLD.owner_id OR NEW.name IS NOT OLD.name OR NEW.name_key IS NOT OLD.name_key
BEGIN SELECT RAISE(ABORT, 'immutable:seeds'); END;
CREATE TRIGGER accounts_username_fixed BEFORE UPDATE OF username, skeleton ON accounts
WHEN NEW.username IS NOT OLD.username OR NEW.skeleton IS NOT OLD.skeleton
BEGIN SELECT RAISE(ABORT, 'immutable:accounts_username'); END;

-- A username is never reissued: deleting an account, or marking it deleted, leaves a tombstone (design 1.2).
CREATE TRIGGER accounts_tombstone_on_delete AFTER DELETE ON accounts
BEGIN
  INSERT OR IGNORE INTO usernames_reserved (skeleton, username, reason, email_hash, created_at)
  VALUES (OLD.skeleton, OLD.username, 'tombstone', OLD.email_hash, CAST(strftime('%s', 'now') AS INTEGER));
END;
CREATE TRIGGER accounts_tombstone_on_status AFTER UPDATE OF status ON accounts
WHEN NEW.status = 'deleted' AND OLD.status <> 'deleted'
BEGIN
  INSERT OR IGNORE INTO usernames_reserved (skeleton, username, reason, email_hash, created_at)
  VALUES (OLD.skeleton, OLD.username, 'tombstone', OLD.email_hash, CAST(strftime('%s', 'now') AS INTEGER));
END;
CREATE TRIGGER usernames_tombstone_kept BEFORE DELETE ON usernames_reserved
WHEN OLD.reason = 'tombstone'
BEGIN SELECT RAISE(ABORT, 'immutable:usernames_reserved'); END;
