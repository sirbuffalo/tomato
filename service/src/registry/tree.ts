import { stringify, TomlDate } from 'smol-toml';
import { utf8 } from '../crypto/bytes';
import { sha256, sha256Hex } from '../crypto/hash';
import { apiError } from '../error-codes';
import type { Settings } from '../settings';
import { formatTime } from '../translog';

const order = (a: string, b: string): number => a < b ? -1 : a === b ? 0 : 1;
const stamp = (seconds: number): TomlDate => new TomlDate(formatTime(seconds));

export interface File {
  path: string;
  content: Uint8Array;
}
type Doc = Parameters<typeof stringify>[0];
const file = (path: string, doc: Doc): File => ({ path, content: utf8(stringify(doc)) });

interface Owner {
  username: string;
  pin: string;
  created_at: number;
  similar_to: string | null;
  recovered_at: number | null;
}
interface Seed {
  id: number;
  username: string;
  name: string;
  git_url: string;
  subdir: string;
  moved_to: string | null;
  health: string;
  unreachable_since: number | null;
}
interface Version {
  seed_id: number;
  version: string;
  tree_oid: string;
  commit_oid: string;
  content_hash: string | null;
  tomato_min: string;
  modules: string;
  requires: string;
  published_at: number;
  listed_at: number;
  tag: string;
  moved_seen_at: number | null;
  log_idx: number | null;
}
interface Yank {
  seed_id: number;
  seed: string;
  version: string;
  by: string;
  kind: string;
  reason: string | null;
  created_at: number;
}
interface Name {
  name: string;
  seed: string;
  created_at: number;
}

function grouped<T extends { seed_id: number }>(rows: readonly T[]): Map<number, T[]> {
  const map = new Map<number, T[]>();
  for (const row of rows) {
    const group = map.get(row.seed_id);
    if (group) group.push(row);
    else map.set(row.seed_id, [row]);
  }
  return map;
}

function versionDoc(row: Version): Doc {
  const modules: string[] = JSON.parse(row.modules);
  const requires: Record<string, string> = JSON.parse(row.requires);
  return {
    version: row.version,
    commit: row.commit_oid,
    tree: row.tree_oid,
    ...(row.content_hash === null ? {} : { hash: row.content_hash }),
    tomato: row.tomato_min,
    modules,
    seeds: Object.fromEntries(Object.keys(requires).sort(order).map((name) => [name, requires[name]!])),
    published: stamp(row.published_at),
    listed: stamp(row.listed_at),
    tag: row.tag,
    ...(row.moved_seen_at === null ? {} : { tag_moved: stamp(row.moved_seen_at) }),
    ...(row.log_idx === null ? {} : { log: row.log_idx }),
  };
}

function yankDoc(row: Yank): Doc {
  // Free-text rationale must never export contact information (S4).
  const reason = row.reason && !/[@\p{Cc}]/u.test(row.reason) ? row.reason : row.kind;
  return { version: row.version, kind: row.kind, reason, yanked: stamp(row.created_at) };
}

/** Read a consistent D1 snapshot. Projection is deliberately public-only. */
export async function readTree(db: D1Database, settings: Settings): Promise<{ files: File[]; logSize: number }> {
  const result = await db.batch([
    db.prepare(`SELECT username, pin, created_at, similar_to, recovered_at FROM accounts
      WHERE EXISTS (SELECT 1 FROM seeds WHERE owner_id = accounts.id AND first_listed_at IS NOT NULL
        AND status NOT IN ('pending', 'taken_down')) ORDER BY username`),
    db.prepare(`SELECT s.id, a.username, s.name, s.git_url, s.subdir, s.moved_to, s.health, s.unreachable_since
      FROM seeds s JOIN accounts a ON a.id = s.owner_id
      WHERE s.first_listed_at IS NOT NULL AND s.status NOT IN ('pending', 'taken_down') ORDER BY a.username, s.name`),
    db.prepare(`SELECT v.seed_id, v.version, v.tree_oid, v.commit_oid, v.content_hash, v.tomato_min, v.modules, v.requires,
        v.published_at, v.listed_at, t.tag, t.moved_seen_at,
        (SELECT MIN(l.idx) FROM log_entries l WHERE l.seed_id = v.seed_id AND l.version = v.version AND l.kind = 'version') AS log_idx
      FROM versions v JOIN tags t ON t.id = v.tag_id JOIN seeds s ON s.id = v.seed_id
      WHERE s.first_listed_at IS NOT NULL AND s.status NOT IN ('pending', 'taken_down')
      ORDER BY v.seed_id, v.version`),
    db.prepare(`SELECT v.seed_id, a.username || '/' || s.name AS seed, v.version, y.by, y.kind, y.reason, y.created_at
      FROM yanks y JOIN versions v ON v.id = y.version_id JOIN seeds s ON s.id = v.seed_id JOIN accounts a ON a.id = s.owner_id
      WHERE y.undone_at IS NULL AND s.first_listed_at IS NOT NULL AND s.status NOT IN ('pending', 'taken_down')
      ORDER BY a.username, s.name, v.version, y.created_at, y.id`),
    db.prepare(`SELECT n.name, a.username || '/' || s.name AS seed, n.created_at
      FROM short_names n JOIN seeds s ON s.id = n.seed_id JOIN accounts a ON a.id = s.owner_id
      WHERE n.status = 'active' AND s.first_listed_at IS NOT NULL AND s.status NOT IN ('pending', 'taken_down') ORDER BY n.name`),
    db.prepare('SELECT COALESCE(MAX(idx) + 1, 0) AS size FROM log_entries'),
  ]);
  const owners = result[0]!.results as Owner[];
  const seeds = result[1]!.results as Seed[];
  const versions = grouped(result[2]!.results as Version[]);
  const yanks = result[3]!.results as Yank[];
  const ownerYanks = grouped(yanks.filter((row) => row.by === 'owner'));
  const names = result[4]!.results as Name[];
  const logSize = (result[5]!.results[0] as { size: number }).size;

  const files = [
    file('config.toml', { format: 1, name: 'tomato' }),
    file('policy.toml', {
      version: settings.get('index_policy_version'),
      notice_days: settings.get('index_policy_notice_days'),
      listing: {},
      short_name: {},
      demotion: { enabled: false, grace_days: settings.get('index_policy_grace_days') },
    }),
    file('names.toml', { name: names.map((name) => ({ name: name.name, seed: name.seed, granted: stamp(name.created_at) })) }),
    file('yanks.toml', { yank: yanks.filter((yank) => yank.by === 'reviewer').map((yank) => ({ seed: yank.seed, ...yankDoc(yank) })) }),
  ];
  for (const row of owners) {
    files.push(file(`owners/${row.username}.toml`, { owner: {
      pin: row.pin,
      created: stamp(row.created_at),
      ...(row.similar_to === null ? {} : { similar: row.similar_to }),
      ...(row.recovered_at === null ? {} : { recovered: stamp(row.recovered_at) }),
    } }));
  }
  for (const row of seeds) {
    files.push(file(`seeds/${row.username}/${row.name}.toml`, {
      source: [{ git: row.git_url, path: row.subdir, mirrors: [] }],
      version: (versions.get(row.id) ?? []).map(versionDoc),
      yank: (ownerYanks.get(row.id) ?? []).map(yankDoc),
      ...(row.moved_to === null ? {} : { moved: { to: row.moved_to } }),
      ...(row.health !== 'unreachable' || row.unreachable_since === null ? {} : { unreachable: { since: stamp(row.unreachable_since) } }),
    }));
  }
  return { files, logSize };
}

const BLOCK = 512;
function octal(n: number, width: number): string {
  const digits = n.toString(8);
  if (digits.length >= width) throw new Error('Index tar field is too large.');
  return digits.padStart(width - 1, '0') + '\0';
}

export function tar(files: readonly File[], maxBytes: number): Uint8Array {
  const bytes = 2 * BLOCK + files.reduce((n, entry) => n + BLOCK * (1 + Math.ceil(entry.content.length / BLOCK)), 0);
  if (bytes > maxBytes) throw apiError('index_piece_too_large', 'A registry piece exceeds the configured size limit.');
  const archive = new Uint8Array(bytes);
  let offset = 0;
  for (const entry of [...files].sort((a, b) => order(a.path, b.path))) {
    if (!/^[a-z0-9_/-]+\.toml$/.test(entry.path) || entry.path.includes('//') || entry.path.startsWith('/')) {
      throw new Error('Invalid index file path.');
    }
    const put = (at: number, value: string): void => archive.set(utf8(value), offset + at);
    if (entry.path.length > 100) {
      const slash = entry.path.lastIndexOf('/');
      if (slash <= 0 || slash > 155 || entry.path.length - slash - 1 > 100) throw new Error('Index path is too long.');
      put(0, entry.path.slice(slash + 1));
      put(345, entry.path.slice(0, slash));
    } else {
      put(0, entry.path);
    }
    put(100, octal(0o644, 8));
    put(108, octal(0, 8));
    put(116, octal(0, 8));
    put(124, octal(entry.content.length, 12));
    put(136, octal(0, 12));
    put(148, '        ');
    put(156, '0');
    put(257, 'ustar\x0000');
    const sum = archive.subarray(offset, offset + BLOCK).reduce((a, b) => a + b, 0);
    put(148, octal(sum, 7) + ' ');
    archive.set(entry.content, offset + BLOCK);
    offset += BLOCK * (1 + Math.ceil(entry.content.length / BLOCK));
  }
  return archive;
}

export interface Piece {
  shard: string;
  path: string;
  sha256: string;
  size: number;
}

export async function writePieces(files: readonly File[], settings: Settings, write: (key: string, data: Uint8Array) => Promise<void>): Promise<Piece[]> {
  const count = settings.get('index_shards');
  const shards: File[][] = Array.from({ length: count }, () => []);
  const meta: File[] = [];
  const owners = new Map<string, number>();
  for (const entry of files) {
    const match = /^(?:owners|seeds)\/([^/.]+)/.exec(entry.path);
    if (!match) {
      meta.push(entry);
      continue;
    }
    const owner = match[1]!;
    let shard = owners.get(owner);
    if (shard === undefined) {
      shard = Math.floor((await sha256(owner))[0]! * count / 256);
      owners.set(owner, shard);
    }
    shards[shard]!.push(entry);
  }
  const pieces: Piece[] = [];
  const written = new Set<string>();
  for (const [index, entries] of [meta, ...shards].entries()) {
    const archive = tar(entries, settings.get('index_piece_max_bytes'));
    const sha256 = await sha256Hex(archive);
    const path = `pieces/${sha256}.tar`;
    if (!written.has(path)) await write(path, archive);
    written.add(path);
    pieces.push({ shard: index === 0 ? 'meta' : (index - 1).toString(16), path, sha256, size: archive.length });
  }
  return pieces;
}
