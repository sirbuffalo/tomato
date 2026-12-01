// Acceptance 1: every migration applies to an empty D1 AND to the previous schema (with data in it). This file runs in its own storage
// (each test file has its own), so it may take the whole schema apart and put it back one migration at a time.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

async function dropEverything(): Promise<void> {
  const objs = await env.DB.prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' AND type IN ('trigger', 'table', 'view')").all<{ type: string; name: string }>();
  const statements = [
    env.DB.prepare('PRAGMA defer_foreign_keys = on'), // tables with rows in them are dropped in any order
    ...objs.results.filter((o) => o.type === 'trigger').map((o) => env.DB.prepare(`DROP TRIGGER ${o.name}`)),
    ...objs.results.filter((o) => o.type === 'view').map((o) => env.DB.prepare(`DROP VIEW ${o.name}`)),
    // newest first: a table is dropped before the tables it references, so no cascade runs against a parent that is already gone
    ...objs.results.filter((o) => o.type === 'table').reverse().map((o) => env.DB.prepare(`DROP TABLE ${o.name}`)),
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
    expect(names.length).toBeGreaterThanOrEqual(9);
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
    const [m1, m2, m3, m4, m5, m6, m7] = env.TEST_MIGRATIONS.map((m) => m.name) as [string, string, string, string, string, string, string];
    await apply(m1);
    await env.DB.prepare("INSERT INTO accounts (username, skeleton, email, email_hash, created_at) VALUES ('early', 'early', 'e@x.invalid', 'h1', 1)").run();
    await env.DB.prepare("INSERT INTO audit_log (at, actor_kind, action) VALUES (1, 'system', 'early')").run();
    await apply(m2);
    await env.DB.prepare("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (1, 'thing', 'thing', 'u', 'u', 1)").run();
    await apply(m3);
    await apply(m4);
    await apply(m5);
    await apply(m6);
    await apply(m7);
    expect([await count('accounts'), await count('audit_log'), await count('seeds'), await count('index_state')]).toEqual([1, 1, 1, 1]);
    // and the triggers of the later migrations now guard the rows of the earlier ones
    await expect(env.DB.prepare("UPDATE audit_log SET action = 'x'").run()).rejects.toThrow(/immutable:audit_log/);
    await expect(env.DB.prepare("UPDATE accounts SET username = 'late'").run()).rejects.toThrow(/immutable/);
  });

  it('0007 (tree_oid) keeps every other row, refuses to run while versions has a row, and recreates the triggers of versions', async () => {
    await dropEverything();
    const names = env.TEST_MIGRATIONS.map((m) => m.name);
    for (const n of names.slice(0, 6)) await apply(n);
    const m7 = names[6] as string;
    expect(m7).toBe('0007_tree_oid.sql');
    await env.DB.prepare("INSERT INTO accounts (username, skeleton, email, email_hash, created_at) VALUES ('early', 'early', 'e@x.invalid', 'h1', 1)").run();
    await env.DB.prepare("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (1, 'thing', 'thing', 'u', 'u', 1)").run();
    await env.DB.prepare("INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at) VALUES (1, 'v1.0.0', '1.0.0', 'a', 'b', 1, 1)").run();
    await env.DB.prepare("INSERT INTO versions (seed_id, version, is_pre, tag_id, commit_oid, content_hash, tomato_min, modules, requires, published_at, listed_at) VALUES (1, '1.0.0', 0, 1, 'b', 'sha256:x', '0.52', '[]', '{}', 1, 1)").run();
    // refused, and nothing changed (the batch is one transaction)
    await expect(apply(m7)).rejects.toThrow(/versions_must_be_empty_before_0007/);
    expect(await count('versions')).toBe(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('versions') WHERE name = 'tree_oid'").first<{ n: number }>())?.n).toBe(0);
    // empty versions: applies; the other rows stay, a child table still points at versions, and the triggers are back
    await dropEverything();
    for (const n of names.slice(0, 6)) await apply(n);
    await env.DB.prepare("INSERT INTO accounts (username, skeleton, email, email_hash, created_at) VALUES ('early', 'early', 'e@x.invalid', 'h1', 1)").run();
    await env.DB.prepare("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (1, 'thing', 'thing', 'u', 'u', 1)").run();
    await env.DB.prepare("INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at) VALUES (1, 'v1.0.0', '1.0.0', 'a', 'b', 1, 1)").run();
    await apply(m7);
    expect([await count('accounts'), await count('seeds'), await count('tags'), await count('versions')]).toEqual([1, 1, 1, 0]);
    const triggers = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'versions' ORDER BY name").all<{ name: string }>()).results.map((r) => r.name);
    expect(triggers).toEqual(['versions_no_delete', 'versions_no_update', 'versions_per_seed', 'versions_read_only']);
    await env.DB.prepare("INSERT INTO versions (seed_id, version, is_pre, tag_id, commit_oid, tree_oid, tomato_min, modules, requires, published_at, listed_at) VALUES (1, '1.0.0', 0, 1, 'b', ?, '0.52', '[]', '{}', 1, 1)").bind('git-sha1:' + 'a'.repeat(40)).run();
    await env.DB.prepare("INSERT INTO yanks (version_id, by, kind, created_at) VALUES (1, 'owner', 'bug', 1)").run(); // the child table's reference still resolves
    await expect(env.DB.prepare("UPDATE versions SET description = 'x'").run()).rejects.toThrow(/immutable:versions/);
  });
});
