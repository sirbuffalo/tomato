// `appendLog`: the rows of the transparency log (architecture 24.2, 9.4). The leaves are the source of truth, in D1; the tree is stage 4.
//
// The index of a leaf is assigned INSIDE the statement that inserts it (`MAX(idx) + 1`), and the trigger `log_entries_next_idx` refuses any
// other value, so: indexes are 0, 1, 2, ... with no gap and no reuse; two batches submitted together are run one after the other by D1 and
// get distinct, consecutive indexes; and a batch that is rolled back (any statement of it fails) leaves no entry.
//
// A version is recorded and its leaf appended IN THE SAME BATCH (one transaction): the recording code puts `logStatements(...)` after its own
// INSERT INTO versions in one `db.batch([...])`. `appendLog` is the same thing for a caller that has nothing else to write (a yank).
import { type LogEvent, buildLeaf, leafHash } from './leaf';

export interface LogAppend {
  /** The event, and the id of the seed it concerns (the foreign key of `log_entries`). */
  event: LogEvent;
  seedId: number;
}

/** The prepared statements that append these events, in order, for a caller to put in its own batch. Each returns its assigned `idx`. */
export async function logStatements(db: D1Database, appends: readonly LogAppend[]): Promise<D1PreparedStatement[]> {
  const out: D1PreparedStatement[] = [];
  for (const { event, seedId } of appends) {
    const leaf = buildLeaf(event);
    const hash = await leafHash(leaf);
    const version = event.kind === 'takedown' ? null : event.version;
    out.push(
      db
        .prepare(
          `INSERT INTO log_entries (idx, kind, seed_id, version, leaf, leaf_hash, at)
           VALUES ((SELECT COALESCE(MAX(idx) + 1, 0) FROM log_entries), ?, ?, ?, ?, ?, ?) RETURNING idx`,
        )
        .bind(event.kind, seedId, version, leaf, hash, event.at),
    );
  }
  return out;
}

/** Appends the events in one transaction and returns their indexes, in order. Nothing is appended if any one cannot be. */
export async function appendLog(db: D1Database, appends: readonly LogAppend[]): Promise<number[]> {
  if (appends.length === 0) return [];
  const results = await db.batch<{ idx: number }>(await logStatements(db, appends));
  return results.map((r) => (r.results[0] as { idx: number }).idx);
}
