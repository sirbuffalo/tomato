// The storage budget (architecture 29.3): the pure rule that turns a measurement into 'ok', 'alert' or 'read_only', and the statements that
// record it. The job that measures (housekeeping, stage 3 and 11) calls these; the triggers of migration 0006 do the refusing.
import type { Settings } from '../settings';

export type StorageLevel = 'ok' | 'alert' | 'read_only';

export interface StorageMeasure {
  d1Bytes: number;
  r2Bytes: number;
}

export interface StorageVerdict {
  level: StorageLevel;
  /** Which store decided it (the worse of the two). */
  reason: 'd1_budget' | 'r2_budget' | null;
  d1Pct: number;
  r2Pct: number;
}

/** Percent used of each limit; at `storage.alert_pct` an alert, at `storage.readonly_pct` read-only. Pure. */
export function evaluateStorage(m: StorageMeasure, settings: Settings): StorageVerdict {
  const d1Pct = (m.d1Bytes / settings.get('storage.d1_limit_bytes')) * 100;
  const r2Pct = (m.r2Bytes / settings.get('storage.r2_limit_bytes')) * 100;
  const alertAt = settings.get('storage.alert_pct');
  const readOnlyAt = settings.get('storage.readonly_pct');
  const worst = Math.max(d1Pct, r2Pct);
  const reason = d1Pct >= r2Pct ? 'd1_budget' : 'r2_budget';
  if (worst >= readOnlyAt) return { level: 'read_only', reason, d1Pct, r2Pct };
  if (worst >= alertAt) return { level: 'alert', reason, d1Pct, r2Pct };
  return { level: 'ok', reason: null, d1Pct, r2Pct };
}

/**
 * Records a measurement. Going read-only is automatic; leaving it is NOT (a person clears it after housekeeping or a plan change: no
 * flapping), so a measure that is back under the line keeps `read_only` as it is and only updates the numbers and the alert level.
 */
export function recordStorageStatement(db: D1Database, m: StorageMeasure, v: StorageVerdict, now: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE service_state SET d1_bytes = ?1, r2_bytes = ?2, measured_at = ?3,
         alert_level = CASE WHEN ?4 = 'read_only' OR read_only = 1 THEN 'read_only' ELSE ?4 END,
         read_only = CASE WHEN ?4 = 'read_only' THEN 1 ELSE read_only END,
         reason = CASE WHEN ?4 = 'read_only' AND read_only = 0 THEN ?5 ELSE reason END,
         since = CASE WHEN ?4 = 'read_only' AND read_only = 0 THEN ?3 ELSE since END
       WHERE id = 1`,
    )
    .bind(m.d1Bytes, m.r2Bytes, now, v.level, v.reason);
}

/** The manual switch by hand (a reviewer): on or off. Every use is an audit row (stage 8). */
export function setReadOnlyStatement(db: D1Database, on: boolean, now: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE service_state SET read_only = ?1, reason = CASE WHEN ?1 = 1 THEN 'manual' ELSE NULL END,
         since = CASE WHEN ?1 = 1 THEN ?2 ELSE NULL END, alert_level = CASE WHEN ?1 = 1 THEN 'read_only' ELSE 'ok' END WHERE id = 1`,
    )
    .bind(on ? 1 : 0, now);
}
