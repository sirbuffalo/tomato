// Small inserts for the schema tests: the minimum valid row of each table, with overrides. Times are fixed numbers (no clock).
import { env } from 'cloudflare:workers';

export const db = (): D1Database => env.DB;
export const T0 = 1_800_000_000; // 2027-01-15, an arbitrary "now" of the tests

let counter = 0;
export const next = (): number => ++counter;

export async function run(sql: string, ...binds: unknown[]): Promise<D1Result> {
  return env.DB.prepare(sql).bind(...binds).run();
}

export async function all<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...binds).all<T>()).results;
}

export async function one<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T | null> {
  return env.DB.prepare(sql).bind(...binds).first<T>();
}

/** The error text a statement fails with, or null when it succeeds. */
export async function failure(sql: string, ...binds: unknown[]): Promise<string | null> {
  try {
    await run(sql, ...binds);
    return null;
  } catch (e) {
    return e instanceof Error ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ''}` : String(e);
  }
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  await run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value), T0);
}

export async function addAccount(over: Partial<{ username: string; verified: boolean; cap: number | null; createdAt: number }> = {}): Promise<number> {
  const n = next();
  const username = over.username ?? `user${n}x`;
  const r = await run(
    `INSERT INTO accounts (username, skeleton, email, email_hash, created_at, verified_at, package_cap_override) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    username,
    `sk${username}`,
    `mail${n}@example.invalid`,
    `h${String(n).padStart(63, '0')}`,
    over.createdAt ?? T0,
    over.verified ? T0 : null,
    over.cap ?? null,
  );
  return r.meta.last_row_id;
}

export async function addSeed(owner: number, name?: string, status = 'pending'): Promise<number> {
  const n = next();
  const nm = name ?? `seed${n}`;
  const r = await run(
    `INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at) VALUES (?, ?, ?, 'https://git.example/x', 'https://git.example/x', ?, ?)`,
    owner,
    nm,
    nm.replaceAll('-', '_'),
    status,
    T0,
  );
  return r.meta.last_row_id;
}

export async function addTag(seed: number, tag: string, over: Partial<{ state: string; commit: string }> = {}): Promise<number> {
  const version = tag.replace(/^v/, '');
  const r = await run(
    `INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    seed,
    tag,
    version,
    'a'.repeat(40),
    over.commit ?? 'b'.repeat(40),
    T0,
    T0,
    over.state ?? 'seen',
  );
  return r.meta.last_row_id;
}

export function versionStatement(seed: number, tag: number, version: string, over: Partial<{ commit: string; contentHash: string | null }> = {}): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO versions (seed_id, version, is_pre, tag_id, commit_oid, tree_oid, content_hash, tomato_min, modules, requires, published_at, listed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '0.52', '[]', '{}', ?, ?)`,
  ).bind(seed, version, version.includes('-') ? 1 : 0, tag, over.commit ?? 'b'.repeat(40), 'git-sha1:' + 'd'.repeat(40), over.contentHash === undefined ? 'sha256:' + 'c'.repeat(64) : over.contentHash, T0, T0);
}

export async function addVersion(seed: number, version: string): Promise<number> {
  const tag = await addTag(seed, `v${version}`);
  const r = await versionStatement(seed, tag, version).run();
  return r.meta.last_row_id;
}
