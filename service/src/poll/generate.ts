// `dirty` and the generate job (architecture 6.1): a change that the index must show (a version recorded, a seed marked or cleared `unreachable`)
// sets `index_state.dirty`, and ONE `generate` message is queued, delayed, so a burst of changes makes one serial and two serials are at least
// `generate_min_gap_s` apart. `index_state.last_generate_queued_at` holds the time the queued message is DUE: while a message is pending (its due
// time is still ahead) nothing more is queued, because that run will see every change made before it; once it is due, the next change queues one
// at `max(now + generate_debounce_s, last due + generate_min_gap_s)`. One conditional UPDATE is the claim, so a thousand recordings in a minute
// queue one message. The five-minute housekeeping is the safety net (a lost message). The generator itself (stage 4) clears `dirty` and keeps its
// own floor; nothing here ever calls it.
import type { Deps } from '../deps';

export function dirtyStatement(db: D1Database): D1PreparedStatement {
  return db.prepare('UPDATE index_state SET dirty = 1 WHERE id = 1');
}

/** Queues one delayed `generate` if the index is dirty and no queued one is still pending. Returns whether it queued. */
export async function requestGenerate(deps: Deps, db: D1Database): Promise<boolean> {
  const now = deps.clock.nowSeconds();
  const settings = await deps.loadSettings();
  const claimed = await db
    .prepare(
      `UPDATE index_state SET last_generate_queued_at = MAX(?1 + ?2, COALESCE(last_generate_queued_at, 0) + ?3, COALESCE(generated_at, 0) + ?3)
       WHERE id = 1 AND (dirty = 1 OR (lease_until > 0 AND lease_until <= ?1))
         AND (last_generate_queued_at IS NULL OR last_generate_queued_at <= ?1)
       RETURNING last_generate_queued_at AS due`,
    )
    .bind(now, settings.get('generate_debounce_s'), settings.get('generate_min_gap_s'))
    .first<{ due: number }>();
  if (claimed === null) return false;
  await deps.jobs.send([{ kind: 'generate' }], { delaySeconds: Math.max(0, claimed.due - now) });
  return true;
}
