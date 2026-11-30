// The log's leaf builders and `appendLog` (acceptance 7): indexes 0, 1, 2, ... with no gap, also when two batches are submitted together;
// a rolled-back transaction leaves no entry; a leaf builder rejects a field with a space or a newline.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { type LogEvent, LeafError, appendLog, buildLeaf, formatTime, leafHash, logStatements, parseLeaf } from '../../src/translog';
import { addAccount, addSeed, addTag, all, one, run, T0, versionStatement } from './db-helpers';

const COMMIT = '9f2c1d' + '0'.repeat(34);
const TREE = 'git-sha1:' + '7e3a'.repeat(10);
const HASH = 'sha256:' + 'ab12'.repeat(16);
const version = (over: Partial<Extract<LogEvent, { kind: 'version' }>> = {}): LogEvent => ({ kind: 'version', seed: 'dave/thing', version: '1.2.0', commit: COMMIT, tree: TREE, hash: HASH, at: 1_796_120_100, ...over });

describe('formatTime', () => {
  it.each([
    [0, '1970-01-01T00:00:00Z'],
    [86_399, '1970-01-01T23:59:59Z'],
    [86_400, '1970-01-02T00:00:00Z'],
    [951_782_400, '2000-02-29T00:00:00Z'],
    [1_700_000_000, '2023-11-14T22:13:20Z'],
    [1_800_000_000, '2027-01-15T08:00:00Z'],
    [4_102_444_800, '2100-01-01T00:00:00Z'],
    [253_402_300_799, '9999-12-31T23:59:59Z'],
  ])('%i is %s', (t, text) => {
    expect(formatTime(t)).toBe(text);
  });
  it.each([-1, 1.5, NaN, 253_402_300_800])('refuses %s', (t) => {
    expect(() => formatTime(t)).toThrow(LeafError);
  });
});

describe('the leaves of 24.2', () => {
  it('builds the four shapes, one line each, ending in a newline', () => {
    expect(buildLeaf(version())).toBe(`v1 version dave/thing 1.2.0 ${COMMIT} ${TREE} ${HASH} 2026-12-01T10:15:00Z\n`);
    expect(buildLeaf(version({ hash: null }))).toBe(`v1 version dave/thing 1.2.0 ${COMMIT} ${TREE} - 2026-12-01T10:15:00Z\n`);
    expect(buildLeaf({ kind: 'yank', seed: 'dave/thing', version: '1.1.0', yankKind: 'security', by: 'reviewer', at: 1_796_630_400 })).toBe('v1 yank dave/thing 1.1.0 security reviewer 2026-12-07T08:00:00Z\n');
    expect(buildLeaf({ kind: 'unyank', seed: 'dave/thing', version: '1.1.0', by: 'owner', at: 1_796_722_200 })).toBe('v1 unyank dave/thing 1.1.0 owner 2026-12-08T09:30:00Z\n');
    expect(buildLeaf({ kind: 'takedown', seed: 'dave/thing', takedownKind: 'legal', at: 1_796_817_600 })).toBe('v1 takedown dave/thing legal 2026-12-09T12:00:00Z\n');
  });

  it('accepts a pre-release and a 64-digit (sha-256 repository) commit', () => {
    expect(buildLeaf(version({ version: '1.3.0-pre.2', commit: 'a'.repeat(64) }))).toContain(' 1.3.0-pre.2 ' + 'a'.repeat(64) + ' ');
  });

  it('a SHA-256 repository (64-digit commit and tree) with a hash still fits in 512 bytes, with the longest seed and version', () => {
    const leaf = buildLeaf(version({ seed: 'a'.repeat(32) + '/' + 'b'.repeat(64), version: '999999999.999999999.999999999-pre.999999999', commit: 'a'.repeat(64), tree: 'git-sha256:' + 'b'.repeat(64) }));
    expect(new TextEncoder().encode(leaf).length).toBeLessThanOrEqual(512);
  });

  const refused: Array<[string, LogEvent]> = [
    ['a space in the version', version({ version: '1.2.0 x' })],
    ['a newline in the version', version({ version: '1.2.0\nv1 yank' })],
    ['a newline in the seed', version({ seed: 'dave/thing\nv1 takedown x/y legal 2026-01-01T00:00:00Z' })],
    ['a space in the seed', version({ seed: 'dave/th ing' })],
    ['a tab in the seed', version({ seed: 'dave/th\ting' })],
    ['a newline in the commit', version({ commit: COMMIT.slice(0, 39) + '\n' })],
    ['a space in the hash', version({ hash: 'sha256: ' + 'a'.repeat(63) })],
    ['a unicode line separator in the commit', version({ commit: COMMIT.slice(0, 39) + String.fromCharCode(0x2028) })],
    ['a NUL in the hash', version({ hash: 'sha256:' + 'a'.repeat(63) + '\u0000' })],
    ['an empty seed', version({ seed: '' })],
    ['a seed with no owner', version({ seed: 'thing' })],
    ['a seed with a dotted owner', version({ seed: 'acme.example/thing' })],
    ['a tree with no algorithm', version({ tree: '7e3a'.repeat(10) })],
    ['a tree with the algorithm named wrong', version({ tree: 'sha1:' + '7e3a'.repeat(10) })],
    ['a tree with an unknown algorithm', version({ tree: 'git-sha512:' + 'a'.repeat(128) })],
    ['a sha1 tree of 64 digits', version({ tree: 'git-sha1:' + 'a'.repeat(64) })],
    ['a sha256 tree of 40 digits', version({ tree: 'git-sha256:' + 'a'.repeat(40) })],
    ['an upper-case tree', version({ tree: 'git-sha1:' + 'A'.repeat(40) })],
    ['a space in the tree', version({ tree: 'git-sha1:' + 'a'.repeat(39) + ' ' })],
    ['an empty tree', version({ tree: '' })],
    ['an upper-case hash', version({ hash: 'sha256:' + 'A'.repeat(64) })],
    ['a short commit', version({ commit: 'abc123' })],
    ['a hash with no prefix', version({ hash: 'ab12'.repeat(16) })],
    ['a version that is not the registry\'s', version({ version: '1.2.0-rc.1' })],
    ['a version with +build', version({ version: '1.2.0+b' })],
    ['a negative time', version({ at: -5 })],
    ['a yank kind that does not exist', { kind: 'yank', seed: 'dave/thing', version: '1.1.0', yankKind: 'spam' as never, by: 'owner', at: 1 }],
    ['a yank by nobody', { kind: 'yank', seed: 'dave/thing', version: '1.1.0', yankKind: 'bug', by: 'a friend' as never, at: 1 }],
    ['a takedown kind with a space', { kind: 'takedown', seed: 'dave/thing', takedownKind: 'legal demand' as never, at: 1 }],
    ['an unknown kind', { kind: 'rename' } as unknown as LogEvent],
  ];
  it.each(refused)('rejects %s', (_why, ev) => {
    expect(() => buildLeaf(ev)).toThrow(LeafError);
  });

  it('parseLeaf counts a leaf of a format or kind it does not know and keeps its fields', () => {
    expect(parseLeaf('v1 version dave/thing 1.2.0 c tr h t\n')).toEqual({ format: 'v1', kind: 'version', fields: ['dave/thing', '1.2.0', 'c', 'tr', 'h', 't'] });
    expect(parseLeaf('v9 whatever a b\n').kind).toBe('whatever');
    for (const bad of ['v1 version x', 'v1  version x\n', 'v1 a\nv1 b\n', '\n', '']) expect(() => parseLeaf(bad)).toThrow(LeafError);
  });

  it('hashes as RFC 6962 does: SHA-256(0x00 || leaf), known answer for the empty leaf (24.1)', async () => {
    expect(await leafHash('')).toBe('6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d');
    expect(await leafHash('v1 x\n')).toMatch(/^[0-9a-f]{64}$/);
    expect(await leafHash('a')).not.toBe(await leafHash('b'));
  });
});

describe('appendLog', () => {
  const seed = async (): Promise<number> => addSeed(await addAccount());
  const rows = (): Promise<Array<{ idx: number; leaf: string; kind: string }>> => all('SELECT idx, leaf, kind FROM log_entries ORDER BY idx');
  const day = (n: number): number => 1_990_000_000 + n * 86_400; // each test its own day: the per-day counter is not what is tested here

  it('assigns 0, 1, 2, ... in order, stores the leaf and its hash', async () => {
    const s = await seed();
    const idx = await appendLog(env.DB, [
      { seedId: s, event: version({ at: day(1) }) },
      { seedId: s, event: { kind: 'yank', seed: 'dave/thing', version: '1.2.0', yankKind: 'bug', by: 'owner', at: day(1) + 5 } },
      { seedId: s, event: { kind: 'takedown', seed: 'dave/thing', takedownKind: 'abuse', at: day(1) + 9 } },
    ]);
    expect(idx).toEqual([0, 1, 2]);
    const all3 = await rows();
    expect(all3.map((r) => r.idx)).toEqual([0, 1, 2]);
    expect(all3.map((r) => r.kind)).toEqual(['version', 'yank', 'takedown']);
    const stored = await one<{ leaf: string; leaf_hash: string; version: string | null }>('SELECT leaf, leaf_hash, version FROM log_entries WHERE idx = 0');
    expect(stored?.leaf_hash).toBe(await leafHash(stored?.leaf ?? ''));
    expect(stored?.version).toBe('1.2.0');
    expect((await one<{ version: string | null }>('SELECT version FROM log_entries WHERE idx = 2'))?.version).toBeNull();
  });

  it('two batches submitted together get distinct, consecutive indexes, with no gap', async () => {
    const s = await seed();
    const before = (await rows()).length;
    const batch = (n: number): Promise<number[]> => appendLog(env.DB, Array.from({ length: 5 }, (_v, i) => ({ seedId: s, event: version({ at: day(2) + n * 100 + i }) })));
    const [a, b, c] = await Promise.all([batch(1), batch(2), batch(3)]);
    const got = [...a, ...b, ...c].sort((x, y) => x - y);
    expect(got).toEqual(Array.from({ length: 15 }, (_v, i) => before + i));
    // each batch is contiguous: a batch is one transaction
    for (const r of [a, b, c]) expect(r).toEqual(Array.from({ length: 5 }, (_v, i) => (r[0] as number) + i));
    expect((await rows()).map((r) => r.idx)).toEqual(Array.from({ length: before + 15 }, (_v, i) => i));
  });

  it('a rolled-back transaction leaves no entry and no version, and the next entry takes the index it would have had', async () => {
    const s = await seed();
    const t = await addTag(s, 'v7.0.0');
    const before = (await rows()).length;
    // a version and its leaf in ONE batch (section 9.4); the version fails (its tag does not exist), so the leaf must not stay
    const leaf = await logStatements(env.DB, [{ seedId: s, event: version({ version: '7.0.0', at: day(3) }) }]);
    await expect(env.DB.batch([versionStatement(s, t + 1000, '7.0.0'), ...leaf])).rejects.toThrow();
    expect((await rows()).length).toBe(before);
    expect(await one('SELECT 1 FROM versions WHERE seed_id = ? AND version = ?', s, '7.0.0')).toBeNull();
    // the other order: the leaf is first, the failure comes after it
    await expect(env.DB.batch([...leaf, versionStatement(s, t + 1000, '7.0.0')])).rejects.toThrow();
    expect((await rows()).length).toBe(before);
    // and the same two together, succeeding, give exactly one version and one leaf
    await env.DB.batch([versionStatement(s, t, '7.0.0'), ...leaf]);
    expect((await rows()).length).toBe(before + 1);
    expect(await one('SELECT 1 FROM versions WHERE seed_id = ? AND version = ?', s, '7.0.0')).not.toBeNull();
  });

  it('appends nothing when one event of the batch cannot be a leaf', async () => {
    const s = await seed();
    const before = (await rows()).length;
    await expect(appendLog(env.DB, [{ seedId: s, event: version({ at: day(4) }) }, { seedId: s, event: version({ version: 'x y' }) }])).rejects.toThrow(LeafError);
    expect((await rows()).length).toBe(before);
    expect(await appendLog(env.DB, [])).toEqual([]);
  });

  it('the log of a restored or replayed run is the same bytes: the leaf of an event does not depend on when it is built', async () => {
    expect(buildLeaf(version())).toBe(buildLeaf(version()));
    expect(T0).toBeGreaterThan(0);
  });
});

it('appends a yank and its undo with their D1 changes', async () => {
  const owner = await addAccount();
  const seed = await addSeed(owner);
  const tag = await addTag(seed, 'v1.0.0');
  const recorded = await versionStatement(seed, tag, '1.0.0').run();
  const versionId = recorded.meta.last_row_id;
  const yank = await logStatements(env.DB, [{
    seedId: seed, event: { kind: 'yank', seed: 'dave/thing', version: '1.0.0', yankKind: 'bug', by: 'owner', at: T0 },
  }]);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO yanks (version_id, by, kind, created_at) VALUES (?, 'owner', 'bug', ?)").bind(versionId, T0),
    ...yank,
  ]);
  const undo = await logStatements(env.DB, [{
    seedId: seed, event: { kind: 'unyank', seed: 'dave/thing', version: '1.0.0', by: 'owner', at: T0 + 1 },
  }]);
  await env.DB.batch([
    env.DB.prepare('UPDATE yanks SET undone_at = ? WHERE version_id = ?').bind(T0 + 1, versionId),
    ...undo,
  ]);
  expect(await one('SELECT undone_at FROM yanks WHERE version_id = ?', versionId)).toEqual({ undone_at: T0 + 1 });
  const entries = await all<{ idx: number; kind: string }>('SELECT idx, kind FROM log_entries WHERE seed_id = ? ORDER BY idx', seed);
  expect(entries.map(({ kind }) => kind)).toEqual(['yank', 'unyank']);
  expect(entries[1]?.idx).toBe(entries[0]!.idx + 1);
  await expect(run('DELETE FROM log_entries WHERE seed_id = ?', seed)).rejects.toThrow('immutable:log_entries');
});
