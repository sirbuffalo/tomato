// Acceptance 1: every migration applies to an empty D1 AND to the previous schema (with data in it). This file runs in its own storage
// (each test file has its own), so it may take the whole schema apart and put it back one migration at a time.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

async function dropEverything(): Promise<void> {
  const objs = await env.DB.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' AND type IN ('trigger', 'table')").all<{ type: string; name: string }>();
  const statements = [
    ...objs.results.filter((o) => o.type === 'trigger').map((o) => env.DB.prepare(`DROP TRIGGER ${o.name}`)),
    ...objs.results.filter((o) => o.type === 'table').map((o) => env.DB.prepare(`DROP TABLE ${o.name}`)),
  ];
  if (statements.length > 0) await env.DB.batch(statements);
}

async function apply(name: string): Promise<void> {
  const m = env.TEST_MIGRATIONS.find((x) => x.name === name);
  expect(m, name).toBeDefined();
  await env.DB.batch((m as { queries: string[] }).queries.map((q) => env.DB.prepare(q)));
}

const count = async (table: string): Promise<number> => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n ?? -1;

describe('migrations', () => {
  it('are numbered 0001.. in order, each a plain .sql file', () => {
    const names = env.TEST_MIGRATIONS.map((m) => m.name);
    expect(names).toEqual([...names].sort());
    names.forEach((n, i) => expect(n).toMatch(new RegExp(`^${String(i + 1).padStart(4, '0')}_[a-z_]+\\.sql$`)));
    expect(names.length).toBeGreaterThanOrEqual(6);
  });

  it('apply to an empty database, one by one, and the second time as a whole are the same schema', async () => {
    const before = await env.DB.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY type, name").all();
    await dropEverything();
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'").first<{ n: number }>())?.n).toBe(0);
    for (const m of env.TEST_MIGRATIONS) await apply(m.name);
    const after = await env.DB.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY type, name").all();
    expect(after.results).toEqual(before.results);
    expect(after.results.length).toBeGreaterThan(100);
  });

  it('each later migration applies to the schema of the one before it with rows in place, and loses none', async () => {
    await dropEverything();
    const [m1, m2, m3, m4, m5, m6] = env.TEST_MIGRATIONS.map((m) => m.name) as [string, string, string, string, string, string];
    await apply(m1);
    await env.DB.prepare("INSERT INTO accounts (username, skeleton, email, email_hash, created_at) VALUES ('early', 'early', 'e@x.invalid', 'h1', 1)").run();
    await env.DB.prepare("INSERT INTO audit_log (at, actor_kind, action) VALUES (1, 'system', 'early')").run();
    await apply(m2);
    await env.DB.prepare("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (1, 'thing', 'thing', 'u', 'u', 1)").run();
    await apply(m3);
    await apply(m4);
    await apply(m5);
    await apply(m6);
    expect([await count('accounts'), await count('audit_log'), await count('seeds'), await count('index_state')]).toEqual([1, 1, 1, 1]);
    // and the triggers of the later migrations now guard the rows of the earlier ones
    await expect(env.DB.prepare("UPDATE audit_log SET action = 'x'").run()).rejects.toThrow(/immutable:audit_log/);
    await expect(env.DB.prepare("UPDATE accounts SET username = 'late'").run()).rejects.toThrow(/immutable/);
  });
});
