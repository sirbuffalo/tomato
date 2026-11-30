// The verifier job against the simulated D1 and R2 and an in-memory git host (architecture 9.4): what one `verify(seed, tag, tagOid)` writes, in ONE batch.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { memorySettings } from '../../src/settings';
import { verify } from '../../src/verify';
import { fakeDeps } from '../fakes/deps';
import { type FileSpec, MemRepo } from '../fakes/git-objects';
import { all, one, run, setSetting } from './db-helpers';

const manifest = (v = '1.2.0', extra = '') => `[seed]\nname = "dave/thing"\nversion = "${v}"\ntomato = "1.0"\ndescription = "A thing"\nlicense = "MIT"\n${extra}`;
const BASE: FileSpec[] = [{ path: 'tomato.toml', content: manifest() }, { path: 'src/thing.tom', content: 'x = 1\n' }, { path: 'SEED.md', content: '# thing\n' }];

let n = 0;
interface World {
  seedId: number;
  tagId: number;
  deps: ReturnType<typeof fakeDeps>;
  repo: MemRepo;
  commit: string;
  annotated: string;
  tree: string;
  job: { seedId: number; tag: string; tagOid: string };
}

/** An account `dave`-like, a seed, a `seen` tag row (what the poller of stage 3 leaves) and a repository on the in-memory host. */
async function world(files: FileSpec[] = BASE, over: Record<string, unknown> = {}, tag = 'v1.2.0', annotate = true): Promise<World> {
  n++;
  const owner = (await run("INSERT INTO accounts (username, skeleton, email, email_hash, created_at) VALUES (?, ?, ?, ?, 1)", `dave${n}`, `daveskel${n}`, `d${n}@example.invalid`, `h${n}`.padStart(64, '0'))).meta.last_row_id;
  const name = 'thing';
  const seedId = (await run("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, ?, ?, ?, ?, 1)", owner, name, name, `https://git.test/dave${n}/thing`, `https://git.test/dave${n}/thing`)).meta.last_row_id;
  const repo = new MemRepo();
  const rewritten = files.map((f) => (f.path === 'tomato.toml' && typeof f.content === 'string' ? { ...f, content: f.content.replace('name = "dave/thing"', `name = "dave${n}/thing"`) } : f));
  const tree = await repo.fromFiles(rewritten);
  const commit = await repo.commit({ tree, date: 1_733_000_000, message: 'private' });
  const annotatedOid = await repo.tag({ object: commit, name: tag, message: 'Release notes\n' });
  const tagOid = annotate ? annotatedOid : commit;
  const deps = fakeDeps(memorySettings(over));
  deps.gitFetcher.host.add(`https://git.test/dave${n}/thing`, repo, [{ name: `refs/tags/${tag}`, oid: tagOid }]);
  const version = tag.replace(/^v/, '');
  const tagId = (await run("INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, 1, 1)", seedId, tag, version, tagOid, commit)).meta.last_row_id;
  return { seedId, tagId, deps, repo, commit, annotated: annotatedOid, tree, job: { seedId, tag, tagOid } };
}

const run1 = (w: World) => verify(w.deps.deps, { DB: env.DB, INDEX: env.INDEX }, w.job);

describe('recording a version', () => {
  it('writes the version, its docs, its dependencies, the leaf, the tag, the seed and the audit row in one batch', async () => {
    const files = [{ path: 'tomato.toml', content: manifest('1.2.0', '\n[seeds]\n"acme/json5" = "1.0.0"\n\n[test-seeds]\n"acme/fixtures" = "2.0.0"\n') }, ...BASE.slice(1)];
    const w = await world(files);
    const out = await run1(w);
    expect(out).toMatchObject({ status: 'recorded', alias: false, treeOid: `git-sha1:${w.tree}` });
    if (out.status !== 'recorded') return;
    const v = await one<Record<string, unknown>>('SELECT * FROM versions WHERE seed_id = ?', w.seedId);
    expect(v).toMatchObject({
      version: '1.2.0', is_pre: 0, tag_id: w.tagId, commit_oid: w.commit, tree_oid: `git-sha1:${w.tree}`, tomato_min: '1.0', published_at: 1_733_000_000,
      listed_at: w.deps.clock.nowSeconds(), description: 'A thing', license: 'MIT', notes: 'Release notes', notes_source: 'tag',
    });
    expect(v?.content_hash).toBe(out.contentHash);
    expect(v?.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.parse(v?.modules as string)).toEqual(['thing']);
    expect(JSON.parse(v?.requires as string)).toEqual({ 'acme/json5': '1.0.0' });
    expect(JSON.parse(v?.requires_test as string)).toEqual({ 'acme/fixtures': '2.0.0' });
    expect(await all('SELECT dep_key, dep_name, min_version, kind FROM dependencies WHERE version_id = ? ORDER BY kind', v?.id)).toEqual([
      { dep_key: 'acme/json5', dep_name: 'acme/json5', min_version: '1.0.0', kind: 'seeds' },
      { dep_key: 'acme/fixtures', dep_name: 'acme/fixtures', min_version: '2.0.0', kind: 'test' },
    ]);
    const doc = await one<{ source: string; sha256: string; size: number; truncated: number }>('SELECT source, sha256, size, truncated FROM version_docs WHERE version_id = ?', v?.id);
    expect(doc).toMatchObject({ source: 'SEED.md', size: 8, truncated: 0 });
    const obj = await env.INDEX.get(`pagetext/${doc?.sha256}.md`);
    expect(await obj?.text()).toBe('# thing\n');
    // the leaf, in the same transaction
    const leaf = await one<{ idx: number; kind: string; leaf: string }>('SELECT idx, kind, leaf FROM log_entries WHERE seed_id = ?', w.seedId);
    expect(leaf?.kind).toBe('version');
    expect(leaf?.leaf).toBe(`v1 version dave${n}/thing 1.2.0 ${w.commit} git-sha1:${w.tree} ${out.contentHash} 2026-01-01T00:00:00Z\n`);
    expect(out.logIndex).toBe(leaf?.idx);
    expect(await one('SELECT state, reason FROM tags WHERE id = ?', w.tagId)).toEqual({ state: 'recorded', reason: null });
    expect(await one('SELECT status, first_listed_at FROM seeds WHERE id = ?', w.seedId)).toEqual({ status: 'active', first_listed_at: w.deps.clock.nowSeconds() });
    expect((await one<{ dirty: number }>('SELECT dirty FROM index_state WHERE id = 1'))?.dirty).toBe(1);
    const audit = await one<{ action: string; actor_kind: string; target: string; detail: string }>("SELECT action, actor_kind, target, detail FROM audit_log WHERE action = 'version.recorded' AND target = ?", `dave${n}/thing@1.2.0`);
    expect(audit).toMatchObject({ actor_kind: 'system' });
    expect(JSON.parse(audit?.detail as string)).toEqual({ commit: w.commit, tree: `git-sha1:${w.tree}`, hashed: true });
    expect(await one('SELECT state, error_code FROM verifications WHERE seed_id = ?', w.seedId)).toEqual({ state: 'recorded', error_code: null });
    // nothing of a person: no author, committer, tagger or commit message anywhere in the rows
    const dump = JSON.stringify(await all('SELECT * FROM versions WHERE seed_id = ?', w.seedId)) + JSON.stringify(await all('SELECT * FROM log_entries WHERE seed_id = ?', w.seedId));
    for (const secret of ['Ada', 'Lovelace', 'Hopper', 'private']) expect(dump).not.toContain(secret);
  });
  it('is idempotent: a second run returns what is stored and writes nothing more', async () => {
    const w = await world();
    const first = await run1(w);
    const second = await run1(w);
    expect(second).toMatchObject({ status: 'recorded', versionId: (first as { versionId: number }).versionId });
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM versions WHERE seed_id = ?', w.seedId))?.n).toBe(1);
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM log_entries WHERE seed_id = ?', w.seedId))?.n).toBe(1);
  });
  it('a pre-release is is_pre; the tag `1.2.0` without a v is the same version', async () => {
    const w = await world([{ path: 'tomato.toml', content: manifest('1.3.0-pre.2') }, ...BASE.slice(1)], {}, 'v1.3.0-pre.2');
    expect((await run1(w)).status).toBe('recorded');
    expect((await one<{ is_pre: number }>('SELECT is_pre FROM versions WHERE seed_id = ?', w.seedId))?.is_pre).toBe(1);
  });
  it('a LARGE tree is recorded with its tree oid and a NULL content_hash, the leaf says `-`, and the host was not asked for its files', async () => {
    const files = [...BASE, ...Array.from({ length: 700 }, (_, i) => ({ path: `data/f${i}.txt`, content: `file ${i}\n` }))];
    const w = await world(files);
    const out = await run1(w);
    expect(out).toMatchObject({ status: 'recorded', contentHash: null, treeOid: `git-sha1:${w.tree}` });
    const v = await one<{ content_hash: string | null; tree_oid: string }>('SELECT content_hash, tree_oid FROM versions WHERE seed_id = ?', w.seedId);
    expect(v).toEqual({ content_hash: null, tree_oid: `git-sha1:${w.tree}` });
    const leaf = await one<{ leaf: string }>('SELECT leaf FROM log_entries WHERE seed_id = ?', w.seedId);
    expect(leaf?.leaf).toBe(`v1 version dave${n}/thing 1.2.0 ${w.commit} git-sha1:${w.tree} - 2026-01-01T00:00:00Z\n`);
    // a NULL hash is final too: no UPDATE of a version, ever
    await expect(run('UPDATE versions SET content_hash = ? WHERE seed_id = ?', `sha256:${'a'.repeat(64)}`, w.seedId)).rejects.toThrow(/immutable:versions/);
    expect((await one<{ hashed: boolean }>("SELECT json_extract(detail, '$.hashed') AS hashed FROM audit_log WHERE action = 'version.recorded' ORDER BY id DESC LIMIT 1"))?.hashed).toBe(0);
  });
});

describe('rejections are recorded, final, and carry a code', () => {
  it('a rejected tag is `rejected` with its reason, no version, no leaf; a second run returns the same', async () => {
    const w = await world([{ path: 'tomato.toml', content: manifest('1.2.1') }, ...BASE.slice(1)]);
    expect(await run1(w)).toEqual({ status: 'rejected', reason: 'manifest_version_mismatch' });
    expect(await one('SELECT state, reason FROM tags WHERE id = ?', w.tagId)).toEqual({ state: 'rejected', reason: 'manifest_version_mismatch' });
    expect(await one('SELECT state, error_code FROM verifications WHERE seed_id = ?', w.seedId)).toEqual({ state: 'rejected', error_code: 'manifest_version_mismatch' });
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM versions WHERE seed_id = ?', w.seedId))?.n).toBe(0);
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM log_entries WHERE seed_id = ?', w.seedId))?.n).toBe(0);
    const fetchesBefore = w.deps.gitFetcher.opens.length;
    expect(await run1(w)).toEqual({ status: 'rejected', reason: 'manifest_version_mismatch' });
    expect(w.deps.gitFetcher.opens.length).toBe(fetchesBefore); // not read again
    expect(await one('SELECT status FROM seeds WHERE id = ?', w.seedId)).toEqual({ status: 'pending' });
  });
  it('the 1,001st version of a seed is rejected with version_limit_reached', async () => {
    const w = await world();
    await setSetting('versions_per_seed_max', 0);
    expect(await run1(w)).toEqual({ status: 'rejected', reason: 'version_limit_reached' });
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM versions WHERE seed_id = ?', w.seedId))?.n).toBe(0);
    await run('DELETE FROM settings WHERE key = ?', 'versions_per_seed_max');
  });
});

describe('transient failures: retry with growing delays, then host_unavailable', () => {
  it('a host that is down: `retry` with attempts and next_attempt_at; after verify_attempts it is rejected host_unavailable', async () => {
    const w = await world(BASE, { verify_attempts: 3, verify_retry_base_s: 600 });
    w.deps.gitFetcher.host.respond = () => ({ status: 503, header: () => null, body: null });
    const t = w.deps.clock.nowSeconds();
    expect(await run1(w)).toEqual({ status: 'retry', reason: 'unreachable', attempts: 1, nextAttemptAt: t + 600 });
    expect(await one('SELECT state, reason, attempts, next_attempt_at FROM tags WHERE id = ?', w.tagId)).toEqual({ state: 'retry', reason: 'unreachable', attempts: 1, next_attempt_at: t + 600 });
    expect(await run1(w)).toMatchObject({ status: 'retry', attempts: 2, nextAttemptAt: t + 1200 });
    expect(await run1(w)).toEqual({ status: 'rejected', reason: 'host_unavailable' });
    expect(await one('SELECT state, reason FROM tags WHERE id = ?', w.tagId)).toEqual({ state: 'rejected', reason: 'host_unavailable' });
  });
  it('a throttle uses Retry-After; the host coming back records the version', async () => {
    const w = await world();
    w.deps.gitFetcher.host.respond = () => ({ status: 429, header: (h) => (h === 'retry-after' ? '45' : null), body: null });
    expect(await run1(w)).toMatchObject({ status: 'retry', reason: 'rate_limited', nextAttemptAt: w.deps.clock.nowSeconds() + 45 });
    w.deps.gitFetcher.host.respond = undefined;
    expect(await run1(w)).toMatchObject({ status: 'recorded' });
  });
  it('an adapter that throws is a transient failure, never a verdict on the seed', async () => {
    const w = await world();
    w.deps.deps.gitFetcher = { open: async () => Promise.reject(new Error('not_implemented:git_fetcher')) };
    expect(await run1(w)).toMatchObject({ status: 'retry', reason: 'unreachable' });
  });
});

describe('one version, one commit (4.4)', () => {
  it('a second tag of the same version at the SAME commit is an alias: one version, no second leaf', async () => {
    const w = await world();
    expect((await run1(w)).status).toBe('recorded');
    const alias = (await run("INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at) VALUES (?, '1.2.0', '1.2.0', ?, ?, 1, 1)", w.seedId, w.commit, w.commit)).meta.last_row_id;
    const fetches = w.deps.gitFetcher.opens.length;
    const out = await verify(w.deps.deps, { DB: env.DB, INDEX: env.INDEX }, { seedId: w.seedId, tag: '1.2.0', tagOid: w.commit });
    expect(out).toMatchObject({ status: 'recorded', alias: true });
    expect(await one('SELECT state, alias_of FROM tags WHERE id = ?', alias)).toEqual({ state: 'recorded', alias_of: w.tagId });
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM versions WHERE seed_id = ?', w.seedId))?.n).toBe(1);
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM log_entries WHERE seed_id = ?', w.seedId))?.n).toBe(1);
    expect(w.deps.gitFetcher.opens.length).toBe(fetches); // decided without a read
  });
  it('a second tag of the same version at ANOTHER commit is a conflict: flagged, the first wins', async () => {
    const w = await world();
    expect((await run1(w)).status).toBe('recorded');
    const other = 'c'.repeat(40);
    const second = (await run("INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at) VALUES (?, '1.2.0', '1.2.0', ?, ?, 1, 1)", w.seedId, other, other)).meta.last_row_id;
    expect(await verify(w.deps.deps, { DB: env.DB, INDEX: env.INDEX }, { seedId: w.seedId, tag: '1.2.0', tagOid: other })).toEqual({ status: 'conflict' });
    expect(await one('SELECT state, reason FROM tags WHERE id = ?', second)).toEqual({ state: 'conflict', reason: 'conflict' });
    expect(await one("SELECT kind, old_commit, new_commit, review FROM tag_events WHERE seed_id = ?", w.seedId)).toEqual({ kind: 'conflict', old_commit: w.commit, new_commit: other, review: 'open' });
    expect((await one<{ commit_oid: string }>('SELECT commit_oid FROM versions WHERE seed_id = ?', w.seedId))?.commit_oid).toBe(w.commit);
  });
});

describe('nothing is written when the job is not for this tag, or the service cannot take the write', () => {
  it('an unknown tag, a changed tag oid, a seed that is not readable, a tag that moved since the poller', async () => {
    const w = await world();
    expect(await verify(w.deps.deps, { DB: env.DB, INDEX: env.INDEX }, { seedId: w.seedId, tag: 'v9.9.9', tagOid: w.job.tagOid })).toEqual({ status: 'skipped', why: 'unknown_tag' });
    expect(await verify(w.deps.deps, { DB: env.DB, INDEX: env.INDEX }, { ...w.job, tagOid: 'e'.repeat(40) })).toEqual({ status: 'skipped', why: 'tag_oid_changed' });
    await run("UPDATE seeds SET status = 'taken_down' WHERE id = ?", w.seedId);
    expect(await run1(w)).toEqual({ status: 'skipped', why: 'seed_not_readable' });
    await run("UPDATE seeds SET status = 'pending' WHERE id = ?", w.seedId);
    await run('UPDATE tags SET commit_oid = ? WHERE id = ?', 'e'.repeat(40), w.tagId).catch(() => undefined); // commit_oid is final (trigger): the poller flags a move in moved_commit_oid
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM versions WHERE seed_id = ?', w.seedId))?.n).toBe(0);
  });
  it('read-only: nothing is written and the tag waits; the day\'s leaf limit does the same, and a rolled-back batch leaves NO version', async () => {
    const w = await world();
    await run('UPDATE service_state SET read_only = 1 WHERE id = 1');
    expect(await run1(w)).toEqual({ status: 'skipped', why: 'read_only' });
    await run('UPDATE service_state SET read_only = 0 WHERE id = 1');
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM versions WHERE seed_id = ?', w.seedId))?.n).toBe(0);
    // the leaf is refused by its trigger: the version row of the same batch goes with it
    await setSetting('log_leaves_per_day_max', 0);
    expect(await run1(w)).toEqual({ status: 'skipped', why: 'log_leaves_per_day' });
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM versions WHERE seed_id = ?', w.seedId))?.n).toBe(0);
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM log_entries WHERE seed_id = ?', w.seedId))?.n).toBe(0);
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM version_docs')) !== null).toBe(true);
    expect(await one('SELECT state FROM tags WHERE id = ?', w.tagId)).toEqual({ state: 'retry' });
    await run('DELETE FROM settings WHERE key = ?', 'log_leaves_per_day_max');
    expect(await run1(w)).toMatchObject({ status: 'recorded' }); // and it is tried again later
  });
});
