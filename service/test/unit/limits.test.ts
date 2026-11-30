// "Limits on everything" (architecture section 29, common rule 12): a test that FAILS if a table or a stored text column has no documented
// limit, like the every-setting-has-a-default test. Read the schema as the database holds it (sqlite_master), not as a file says.
import { describe, expect, it } from 'vitest';
import { COLUMN_SETTINGS, TABLE_BOUNDS } from '../../src/db/limits';
import { SETTING_DEFS } from '../../src/settings';
import { all } from './db-helpers';

interface Col {
  t: string;
  c: string;
  type: string;
  sql: string;
}

const columns = (): Promise<Col[]> =>
  all<Col>(
    "SELECT m.name AS t, p.name AS c, p.type AS type, m.sql AS sql FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND m.name NOT LIKE '_cf_%' AND m.name <> 'd1_migrations'",
  );

/** The ceiling a column's CHECK sets, and its unit; null when the table's SQL has no length check for the column. */
function ceiling(col: Col): { n: number; unit: 'chars' | 'bytes' } | null {
  const bytes = new RegExp(`CHECK \\(length\\(CAST\\(${col.c} AS BLOB\\)\\) <= (\\d+)\\)`).exec(col.sql);
  if (bytes) return { n: Number(bytes[1]), unit: 'bytes' };
  const chars = new RegExp(`CHECK \\(length\\(${col.c}\\) <= (\\d+)\\)`).exec(col.sql);
  if (chars) return { n: Number(chars[1]), unit: 'chars' };
  return null;
}

describe('every column is bounded', () => {
  it('every TEXT column has a length CHECK, and every column is INTEGER or TEXT', async () => {
    const cols = await columns();
    const unbounded = cols.filter((c) => c.type === 'TEXT' && ceiling(c) === null).map((c) => `${c.t}.${c.c}`);
    expect(unbounded, 'TEXT columns with no `CHECK (length(col) <= N)`: add one, and document the limit in section 29').toEqual([]);
    expect(cols.filter((c) => !['TEXT', 'INTEGER'].includes(c.type)).map((c) => `${c.t}.${c.c}:${c.type}`)).toEqual([]);
  });

  it('no ceiling is more than a fraction of D1\'s 2 MB row limit, so a full row always fits', async () => {
    const cols = await columns();
    const byTable = new Map<string, number>();
    for (const c of cols) {
      const k = ceiling(c);
      if (k) byTable.set(c.t, (byTable.get(c.t) ?? 0) + k.n * (k.unit === 'chars' ? 4 : 1));
    }
    for (const [t, total] of byTable) expect(total, `${t}: the sum of its ceilings`).toBeLessThan(1_000_000);
  });
});

describe('every table has a documented bound on its row count', () => {
  it('TABLE_BOUNDS names every table of the schema, and only those', async () => {
    const tables = (await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'")).map((r) => r.name);
    expect(tables.filter((t) => !(t in TABLE_BOUNDS)), 'tables with no entry in src/db/limits.ts').toEqual([]);
    expect(Object.keys(TABLE_BOUNDS).filter((t) => !tables.includes(t)), 'entries for tables that do not exist').toEqual([]);
  });

  it('every trigger it names exists, on the table it names, and every setting it names exists', async () => {
    const triggers = await all<{ name: string; tbl_name: string }>("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger'");
    for (const [table, b] of Object.entries(TABLE_BOUNDS)) {
      for (const t of b.triggers ?? []) expect(triggers.find((x) => x.name === t)?.tbl_name, `${table}: trigger ${t}`).toBe(table);
      for (const s of b.settings ?? []) expect(s in SETTING_DEFS, `${table}: setting ${s}`).toBe(true);
      if (b.kind === 'trigger' || b.kind === 'archive') expect(b.triggers?.length, `${table}: a trigger bound needs a trigger`).toBeGreaterThan(0);
      expect(b.by.length, table).toBeGreaterThan(10);
    }
  });

  it('every trigger that refuses a count is named by its table\'s entry', async () => {
    const named = new Set(Object.values(TABLE_BOUNDS).flatMap((b) => b.triggers ?? []));
    const limitTriggers = (await all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'")).filter((t) => /'limit:(?!read_only)/.test(t.sql)).map((t) => t.name);
    expect(limitTriggers.filter((t) => !named.has(t))).toEqual([]);
  });
});

describe('the settings and the ceilings agree', () => {
  it('no setting can be raised past the ceiling of the column it governs', async () => {
    const cols = await columns();
    for (const cs of COLUMN_SETTINGS) {
      const col = cols.find((c) => c.t === cs.table && c.c === cs.column);
      expect(col, `${cs.table}.${cs.column}`).toBeDefined();
      const k = ceiling(col as Col);
      expect(k?.unit, `${cs.table}.${cs.column} unit`).toBe(cs.unit);
      const def = SETTING_DEFS[cs.setting as keyof typeof SETTING_DEFS];
      expect(def.kind.type).toBe('int');
      if (def.kind.type === 'int') {
        expect(def.kind.max, `${cs.setting} max against ${cs.table}.${cs.column}`).toBeLessThanOrEqual((k as { n: number }).n);
        expect(def.default, cs.setting).toBeLessThanOrEqual(def.kind.max);
      }
    }
  });

  it('the default a trigger falls back on is the default of the setting in code', async () => {
    const triggers = await all<{ name: string; sql: string }>("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'");
    let seen = 0;
    for (const t of triggers) {
      for (const m of t.sql.matchAll(/FROM settings WHERE key = '([^']+)'\), (\d+)\)/g)) {
        const key = m[1] as keyof typeof SETTING_DEFS;
        expect(key in SETTING_DEFS, `${t.name}: ${key}`).toBe(true);
        expect(SETTING_DEFS[key].default, `${t.name}: fallback of ${key}`).toBe(Number(m[2]));
        seen++;
      }
    }
    expect(seen).toBeGreaterThanOrEqual(20);
  });

  it('every default is valid for its own kind, and every setting has a one-line description', () => {
    for (const [key, def] of Object.entries(SETTING_DEFS)) {
      const d = def as { default: unknown; kind: { type: string; min?: number; max?: number; values?: string[] }; about: string };
      expect(d.about.length, key).toBeGreaterThan(5);
      if (d.kind.type === 'int') {
        expect(typeof d.default, key).toBe('number');
        expect(d.default as number, key).toBeGreaterThanOrEqual(d.kind.min as number);
        expect(d.default as number, key).toBeLessThanOrEqual(d.kind.max as number);
      }
      if (d.kind.type === 'enum') expect(d.kind.values, key).toContain(d.default);
    }
  });
});
