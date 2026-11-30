// A D1 for Node tests: the subset of the D1 API the service uses (`prepare().bind()`, `first`, `all`, `run`, and `batch` as ONE transaction), over
// `node:sqlite` (built into Node 22, behind `--experimental-sqlite` on 22.11; the `test:integration` script sets it). The REAL migrations are applied,
// so the schema, the triggers and the limits are the real ones. It exists so the poller can run in Node against a real git server on 127.0.0.1,
// which the workerd tests cannot reach (their outbound requests are all blocked). It is a test tool: no production code imports it.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

type Bind = string | number | null | bigint | Uint8Array;

class Stmt {
  constructor(
    private readonly db: DatabaseSync,
    readonly sql: string,
    readonly params: Bind[] = [],
  ) {}
  bind(...params: unknown[]): Stmt {
    return new Stmt(this.db, this.sql, params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : (p as Bind))));
  }
  /**
   * D1 (like SQLite) takes `?1`, `?2`: a number names a parameter and may be used twice. `node:sqlite` binds ONLY anonymous `?` by position, so a
   * numbered parameter is rewritten to `?` and the values are repeated in the order the statement uses them.
   */
  private translated(): { sql: string; params: Bind[] } {
    if (!/\?\d/.test(this.sql)) return { sql: this.sql, params: this.params };
    const params: Bind[] = [];
    const sql = this.sql.replace(/\?(\d+)/g, (_m, n: string) => {
      params.push(this.params[Number(n) - 1] as Bind);
      return '?';
    });
    return { sql, params };
  }
  private prepared(): StatementSync {
    return this.db.prepare(this.translated().sql);
  }
  private reads(): boolean {
    return /^\s*(SELECT|WITH|PRAGMA)\b/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql);
  }
  exec(): { results: Record<string, unknown>[]; success: true; meta: { changes: number; last_row_id: number; rows_written: number; size_after: number } } {
    const st = this.prepared();
    try {
      if (this.reads()) {
        const results = st.all(...this.translated().params).map((r) => ({ ...r }));
        return { results, success: true, meta: { changes: results.length, last_row_id: 0, rows_written: 0, size_after: 0 } };
      }
      const r = st.run(...this.translated().params);
      return { results: [], success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid), rows_written: Number(r.changes), size_after: 0 } };
    } catch (e) {
      // D1 reports a trigger's RAISE as an error whose message holds the trigger's text
      throw new Error(`D1_ERROR: ${(e as Error).message}`, { cause: e });
    }
  }
  async first<T>(): Promise<T | null> {
    return (this.exec().results[0] as T | undefined) ?? null;
  }
  async all<T>(): Promise<{ results: T[]; success: true; meta: Record<string, number> }> {
    return this.exec() as { results: T[]; success: true; meta: Record<string, number> };
  }
  async run(): Promise<{ results: unknown[]; success: true; meta: Record<string, number> }> {
    return this.exec();
  }
}

export class NodeD1 {
  readonly sqlite: DatabaseSync;
  constructor(migrationsDir: string, restoredPath?: string) {
    this.sqlite = new DatabaseSync(restoredPath ?? ':memory:');
    this.sqlite.exec('PRAGMA foreign_keys = ON');
    if (restoredPath !== undefined) return;
    for (const f of fs.readdirSync(migrationsDir).filter((n) => n.endsWith('.sql')).sort()) this.sqlite.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }
  prepare(sql: string): Stmt {
    return new Stmt(this.sqlite, sql);
  }
  /** Every statement in ONE transaction: all or none, like D1's `batch`. */
  async batch(statements: Stmt[]): Promise<ReturnType<Stmt['exec']>[]> {
    this.sqlite.exec('BEGIN');
    try {
      const out = statements.map((s) => s.exec());
      this.sqlite.exec('COMMIT');
      return out;
    } catch (e) {
      this.sqlite.exec('ROLLBACK');
      throw e;
    }
  }
  /** The service takes a `D1Database`; this is the part of it that is used. */
  asD1(): D1Database {
    return this as unknown as D1Database;
  }
}

/** An R2 bucket in memory: `head`, `get`, `put`, `list` (what the verifier and the housekeeping use). */
export class MemoryBucket {
  readonly objects = new Map<string, { body: string; size: number }>();
  async head(key: string): Promise<{ size: number } | null> {
    return this.objects.get(key) ?? null;
  }
  async put(key: string, body: string): Promise<void> {
    this.objects.set(key, { body, size: body.length });
  }
  async get(key: string): Promise<{ text(): Promise<string> } | null> {
    const o = this.objects.get(key);
    return o === undefined ? null : { text: async () => o.body };
  }
  async list(): Promise<{ objects: { key: string; size: number }[]; truncated: false }> {
    return { objects: [...this.objects].map(([key, v]) => ({ key, size: v.size })), truncated: false };
  }
  asR2(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}
