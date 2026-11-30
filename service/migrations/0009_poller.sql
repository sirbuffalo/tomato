-- Stage 3, the tag poller: two columns of poll state and the index the in-flight count needs. Nothing else of the schema changes.
--   first_read_at     the time of the first successful read of the seed's tags. A tag first seen AFTER it is "just pushed": only such a tag's
--                     rejection is told to the owner (27.3); the tags of the first listing (4.4, backfill) are history.
--   last_new_tag_at   the last read that found a tag the registry had not seen, not counting the first listing: what puts a seed in the hot or
--                     warm tier (8.3: "a new tag was seen in the last poll_hot_days").
--   seeds_lease       `lease_until` is how many polls are in flight (settings `queue_max_inflight`): the tick counts the seeds whose lease runs.
-- Both columns are integers (no text, so no length limit applies); the new index adds no table, so no new count bound is needed.
ALTER TABLE seeds ADD COLUMN first_read_at INTEGER;
ALTER TABLE seeds ADD COLUMN last_new_tag_at INTEGER;
CREATE INDEX seeds_lease ON seeds (lease_until);
