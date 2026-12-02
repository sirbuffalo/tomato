import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

const MAX_PAGES = 131_072; // 512 MiB at 4 KiB per page, including local object storage.

export function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
  db.exec(`PRAGMA busy_timeout = 500; PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL; PRAGMA secure_delete = ON; PRAGMA max_page_count = ${MAX_PAGES};`);
  return db;
}

interface Migration { name: string; sql: string; digest: string }

function migrations(root: URL): Migration[] {
  return ['migrations/', 'origin/migrations/'].flatMap((dir) => {
    const folder = new URL(dir, root);
    return readdirSync(folder).filter((file) => /^\d{4}_[a-z0-9_]+\.sql$/.test(file)).sort().map((file) => {
      const sql = readFileSync(new URL(file, folder), 'utf8');
      return { name: dir + file, sql, digest: createHash('sha256').update(sql).digest('hex') };
    });
  });
}

/** Check the full applied prefix before admitting traffic or adding a migration. */
export function checkSchema(db: DatabaseSync, root: URL, apply = false): void {
  const expected = migrations(root);
  if (apply) db.exec(`CREATE TABLE IF NOT EXISTS origin_migrations (
    position INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, digest TEXT NOT NULL
  ) STRICT`);
  const applied = db.prepare('SELECT name, digest FROM origin_migrations ORDER BY position').all();
  if (applied.length > expected.length || applied.some((row, i) =>
    row.name !== expected[i]?.name || row.digest !== expected[i]?.digest)) {
    throw new Error('SQLite migration history does not match this release.');
  }
  if (!apply && applied.length !== expected.length) throw new Error('Run the origin migration command before starting.');
  for (const [i, migration] of expected.entries()) {
    if (i < applied.length) continue;
    transaction(db, () => {
      db.exec(migration.sql);
      if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Migration violated a foreign key.');
      db.prepare('INSERT INTO origin_migrations VALUES (?, ?, ?)').run(i, migration.name, migration.digest);
    });
  }
}

class Statement {
  constructor(readonly db: DatabaseSync, private readonly sql: string, private readonly params: unknown[] = []) {}
  bind(...params: unknown[]) { return new Statement(this.db, this.sql, params); }

  execute() {
    // The registry uses numbered SQLite parameters and anonymous parameters in separate statements.
    // node:sqlite represents numbered parameters as named bindings, including the question mark.
    const values = this.params.map((value) => value === undefined ? null :
      typeof value === 'boolean' ? Number(value) : value as SQLInputValue);
    const numbered = [...this.sql.matchAll(/\?(\d+)/g)];
    const named = Object.fromEntries(numbered.map(match => [match[0], values[Number(match[1]) - 1] ?? null]));
    const statement = this.db.prepare(this.sql);
    const reads = statement.columns().length !== 0;
    const results = reads ? (numbered.length ? statement.all(named) : statement.all(...values)) : [];
    const isSelect = /^\s*(?:SELECT|PRAGMA)\b/i.test(this.sql);
    const record = !reads ? (numbered.length ? statement.run(named) : statement.run(...values)) : isSelect ? null :
      this.db.prepare('SELECT changes() AS changes, last_insert_rowid() AS lastInsertRowid').get();
    const bytes = this.db.prepare('SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()').get();
    const changes = Number(record?.changes ?? 0);
    return {
      success: true,
      results: results.map(row => ({ ...row })),
      meta: { changes, last_row_id: Number(record?.lastInsertRowid ?? 0), rows_written: changes, size_after: Number(bytes?.bytes) },
    };
  }

  async first<T>(column?: string): Promise<T | null> {
    const row = this.execute().results[0];
    return (column === undefined ? row : row?.[column]) as T ?? null;
  }
  async run() { return this.execute(); }
  async all() { return this.execute(); }
}

/** The subset of the D1-shaped SQL interface used by the shared service. */
export function relational(db: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new Statement(db, sql),
    async batch(statements: Statement[]) {
      return transaction(db, () => statements.map(statement => {
        if (statement.db !== db) throw new Error('Statement belongs to another database.');
        return statement.execute();
      }));
    },
  } as unknown as D1Database;
}
