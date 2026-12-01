// The poller against REAL git (stage 3 acceptance: "every row is a test, with the real git server and with fakes"). `git http-backend` serves bare
// repositories built with `git init`, `git commit` and `git tag` on 127.0.0.1; the REAL tag reader and the REAL verifier read them; the poller runs
// over the REAL migrations in `node:sqlite` (test/node/tools/d1sqlite.ts), with a fake clock, queue and notifier. Real packfiles, real peeling of
// annotated tags, `git tag -f` and `git tag -d` for the moved and deleted tags.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { handleFetch } from '../../../src/app';
import { newApiToken, credentialHash } from '../../../src/auth/credentials';
import type { Env } from '../../../src/env';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchHttp } from '../../../src/adapters/fetch-http';
import type { GitHttpConfig } from '../../../src/git/discover';
import { httpGitFetcher } from '../../../src/git/fetch';
import { httpTagSource } from '../../../src/git/lsrefs';
import { urlPolicyFor } from '../../../src/git/url';
import { runJob } from '../../../src/jobs/consumer';
import type { JobMessage } from '../../../src/jobs/messages';
import { housekeeping } from '../../../src/poll/tick';
import { ask } from '../../../src/poll/triggers';
import { memorySettings } from '../../../src/settings';
import { fakeDeps } from '../../fakes/deps';
import { type GitHost, git, startGitHost } from '../tools/githttp';
import { MemoryBucket, NodeD1 } from '../tools/d1sqlite';
import { TestIndexBucket } from '../tools/index-bucket';

const cfg: GitHttpConfig = { policy: urlPolicyFor('test', 512), maxRedirects: 2, userAgent: 'tomato-seed-registry-test/1' };
const http = fetchHttp((u, i) => fetch(u, i));

let root: string;
let host: GitHost;
beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'poller-'));
  host = await startGitHost(root);
});
afterAll(async () => {
  await host.close();
  fs.rmSync(root, { recursive: true, force: true });
});

let n = 0;

/** A seed `own<N>/thing<N>` on real git: a work tree and a bare repository served on 127.0.0.1, a D1 with the real migrations, the fakes. */
function rig(settings: Record<string, unknown> = {}, seedExists = true) {
  n++;
  const owner = `own${n}x`;
  const name = `thing${n}`;
  const bare = path.join(root, `r${n}.git`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'pwork-'));
  git(work, ['init', '-q', '-b', 'main']);
  git(root, ['init', '-q', '--bare', bare]);
  git(bare, ['config', 'uploadpack.allowFilter', 'true']);
  git(bare, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  git(bare, ['config', 'http.receivepack', 'false']);

  const db = new NodeD1(path.join(import.meta.dirname, '..', '..', '..', 'migrations'));
  const bucket = seedExists ? new MemoryBucket() : new TestIndexBucket();
  const f = fakeDeps(memorySettings(settings));
  f.deps.tagSource = httpTagSource(http, async () => cfg);
  f.deps.gitFetcher = httpGitFetcher(http, async () => cfg);
  const d1 = db.asD1();
  db.sqlite.exec(`INSERT INTO accounts (username, skeleton, email, email_hash, email_verified_at, created_at) VALUES ('${owner}', 'sk${owner}', 'o@example.invalid', '${'a'.repeat(64)}', 1, 1)`);
  const url = host.url(`r${n}`);
  if (seedExists) db.sqlite.exec(`INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at, host) VALUES (1, '${name}', '${name}', '${url}', '${url}', 'pending', ${f.clock.nowSeconds()}, '127.0.0.1')`);

  const q = <T>(sql: string, ...p: unknown[]): T[] => db.sqlite.prepare(sql).all(...(p as never[])) as T[];
  const r = {
    f, db, d1, bucket, owner, name, url, work, bare, seedId: 1,
    q,
    one: <T>(sql: string, ...p: unknown[]): T | undefined => q<T>(sql, ...p)[0],
    /** A commit whose manifest says `version`; `extra` makes the tree differ. Pushes main to the bare repository. */
    commit(version: string, extra = '', seedName = `${owner}/${name}`): string {
      fs.writeFileSync(path.join(work, 'tomato.toml'), `[seed]\nname = "${seedName}"\nversion = "${version}"\ntomato = "1.0"\ndescription = "A thing"\nlicense = "MIT"\n`);
      fs.mkdirSync(path.join(work, 'src'), { recursive: true });
      fs.writeFileSync(path.join(work, 'src', `${name}.tom`), `x = ${n}\n${extra}`);
      git(work, ['add', '-A']);
      git(work, ['-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'a private commit message']);
      git(work, ['push', '-q', '-f', bare, 'refs/heads/main:refs/heads/main']);
      return git(work, ['rev-parse', 'HEAD']).trim();
    },
    /** `git tag [-f] [-a] TAG COMMIT` on the bare repository (the repository the host serves). */
    tag(tag: string, commit: string, o: { annotated?: boolean; message?: string } = {}): string {
      git(bare, ['-c', 'tag.gpgsign=false', 'tag', '-f', ...(o.annotated ? ['-a', '-m', o.message ?? `Release ${tag}`] : []), tag, commit]);
      return git(bare, ['rev-parse', `refs/tags/${tag}`]).trim();
    },
    untag: (tag: string): void => void git(bare, ['tag', '-d', tag]),
    /** Runs the poll and verifier jobs with the real consumer, collecting generation requests. */
    async drain(extra: Partial<Env> = {}): Promise<{ job: JobMessage; out: unknown }[]> {
      const ran: { job: JobMessage; out: unknown }[] = [];
      for (let i = 0; i < 100; i++) {
        const msgs = f.jobs.take();
        if (msgs.length === 0) break;
        for (const job of msgs) ran.push({ job, out: job.kind === 'generate' ? null : await runJob(job, { DB: d1, INDEX: bucket.asR2(), ...extra }, f.deps) });
      }
      return ran;
    },
    async poll(over: Partial<Extract<JobMessage, { kind: 'poll' }>> = {}) {
      await f.jobs.send([{ kind: 'poll', seedId: 1, lease: 0, reason: 'schedule', ...over }]);
      return r.drain();
    },
  };
  return r;
}

describe('registry HTTP API against real Git', () => {
  it('registers a pointer, queues tag verification, and serves signed publication plus seed metadata', async () => {
    const r = rig({ generate_debounce_s: 1 }, false);
    const full = `${r.owner}/${r.name}`;
    fs.writeFileSync(path.join(r.work, 'SEED.md'), 'Public fixture page.\n');
    const commit = r.commit('1.2.0');
    r.tag('v1.2.0', commit, { annotated: true, message: 'A release note' });

    const token = await newApiToken(r.f.random);
    await r.d1.prepare("INSERT INTO api_tokens (account_id, token_hash, prefix, scopes, created_at) VALUES (1, ?, 'test', ?, 1)")
      .bind(await credentialHash(token), JSON.stringify(['publish'])).run();
    const key = generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');
    const env = {
      DB: r.d1, INDEX: r.bucket.asR2(), ENVIRONMENT: 'test', INDEX_SIGNING_KEY: key,
      IP_HMAC_KEY: 'test-only-public-ip-key-for-registry-fixture',
      SEAL_KEY: 'TEST-ONLY-seal-key-for-registry-fixture', // public test value
    } as Env;
    async function request(pathname: string, init: RequestInit = {}) {
      const pending: Promise<unknown>[] = [];
      const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as ExecutionContext;
      const response = await handleFetch(new Request(`https://seeds.example.test${pathname}`, init), env, r.f.deps, ctx);
      await Promise.all(pending);
      return response;
    }

    const publish = await request('/api/v1/seeds', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'idempotency-key': 'publish-fixture' },
      body: JSON.stringify({ name: r.name, git: r.url }),
    });
    expect(publish.status, await publish.clone().text()).toBe(202);
    expect(await publish.json()).toMatchObject({ seed: full, status: 'pending' });
    const ran = await r.drain(env);
    expect(ran.map(({ job }) => job.kind)).toEqual(['mail', 'poll', 'verify', 'generate']);
    const versionPath = `/api/v1/seeds/${full}/versions/1.2.0`;
    expect(await (await request(versionPath)).json()).toMatchObject({ status: 'listed', index_serial: null });
    expect(await (await request('/api/v1/seeds')).json()).toEqual({ seeds: [], next: null });

    r.f.clock.advanceSeconds(90);
    await runJob({ kind: 'generate' }, env, r.f.deps);
    const version = await request(versionPath);
    expect(version.status, await version.clone().text()).toBe(200);
    expect(await version.json()).toMatchObject({
      status: 'listed', index_serial: 1, commit, page_text: { markdown: 'Public fixture page.\n', source: 'SEED.md', truncated: false },
      notes: 'A release note', hash: expect.stringMatching(/^sha256:/), tree: expect.stringMatching(/^git-sha1:/),
    });
    const catalog = await request(`/api/v1/seeds?q=${r.name}`);
    expect(await catalog.json()).toMatchObject({ seeds: [{ seed: full, latest: '1.2.0', license: 'MIT' }], next: null });
    const detail = await request(`/api/v1/seeds/${full}`);
    expect(await detail.json()).toMatchObject({ seed: full, owner: { username: r.owner, verified: false, created_at: 1 }, index_serial: 1 });
    const head = await request('/index/head.toml');
    expect(head.status).toBe(200);
    expect(await head.text()).toContain('serial = 1');
    const signature = await request('/index/head.toml.sig');
    expect(signature.status).toBe(200);
    expect(await signature.text()).toContain('BEGIN SSH SIGNATURE');
  });
});

describe('against real git: the tag rules of 4.4', () => {
  it('(1)(10) a lightweight and an annotated tag are recorded once with git\'s own tree id; a pre-release has is_pre', async () => {
    const r = rig();
    const c1 = r.commit('1.0.0');
    r.tag('v1.0.0', c1);
    const c2 = r.commit('1.1.0', 'y = 2\n');
    r.tag('v1.1.0', c2, { annotated: true, message: 'Notes\n\nmail ada@example.com\n' });
    const c3 = r.commit('1.2.0-pre.1', 'z = 3\n');
    r.tag('1.2.0-pre.1', c3);
    r.tag('latest', c3);
    const ran = await r.poll();
    expect(ran.map((x) => x.job.kind).filter((k) => k === 'verify')).toHaveLength(3);
    const versions = r.q<{ version: string; commit_oid: string; tree_oid: string; is_pre: number; content_hash: string; notes: string | null }>('SELECT version, commit_oid, tree_oid, is_pre, content_hash, notes FROM versions ORDER BY version');
    expect(versions.map((v) => [v.version, v.commit_oid, v.is_pre])).toEqual([['1.0.0', c1, 0], ['1.1.0', c2, 0], ['1.2.0-pre.1', c3, 1]]);
    expect(versions[0]?.tree_oid).toBe(`git-sha1:${git(r.work, ['rev-parse', `${c1}^{tree}`]).trim()}`);
    expect(versions[1]?.notes).toContain('[address removed]'); // an address in a tag message never reaches the registry
    expect(r.q('SELECT tag FROM tags')).toHaveLength(3); // `latest` is ignored: no row
    expect(r.one<{ status: string }>('SELECT status FROM seeds')?.status).toBe('active');
    expect(r.q('SELECT idx FROM log_entries')).toHaveLength(3);
    // read again: nothing is recorded or queued twice
    r.f.clock.advanceSeconds(86_400);
    expect((await r.poll()).map((x) => x.job.kind)).toEqual(['poll']);
    expect(r.q('SELECT id FROM versions')).toHaveLength(3);
  });

  it('(3) a moved tag, with `git tag -f`: the recorded commit and hash stay, the move is flagged, the owner is told once', async () => {
    const r = rig();
    const c1 = r.commit('1.0.0');
    r.tag('v1.0.0', c1);
    await r.poll();
    const v = r.one<Record<string, unknown>>('SELECT * FROM versions');
    r.f.clock.advanceSeconds(3600);
    const c2 = r.commit('1.0.0', 'other = 1\n');
    r.tag('v1.0.0', c2);
    const ran = await r.poll();
    expect(ran.map((x) => x.job.kind)).toEqual(['poll', 'generate']);
    expect(r.one('SELECT * FROM versions')).toEqual(v);
    expect(r.one<{ commit_oid: string; moved_commit_oid: string; state: string }>("SELECT commit_oid, moved_commit_oid, state FROM tags WHERE tag = 'v1.0.0'")).toEqual({ commit_oid: c1, moved_commit_oid: c2, state: 'recorded' });
    expect(r.q('SELECT kind, old_commit, new_commit FROM tag_events')).toEqual([{ kind: 'moved', old_commit: c1, new_commit: c2 }]);
    expect(r.f.notifier.mailsOf('tag_moved')).toHaveLength(1);
  });

  it('(4)(5) a deleted tag keeps its version and is cleared when it is back at the same commit; an annotated tag re-created on the same commit is nothing', async () => {
    const r = rig();
    const c1 = r.commit('1.0.0');
    r.tag('v1.0.0', c1, { annotated: true, message: 'first' });
    await r.poll();
    const tagBefore = r.one<Record<string, unknown>>('SELECT * FROM tags');
    const v = r.one('SELECT * FROM versions');
    r.f.clock.advanceSeconds(3600);
    r.untag('v1.0.0');
    await r.poll();
    expect(r.one<{ gone_at: number }>("SELECT gone_at FROM tags WHERE tag = 'v1.0.0'")?.gone_at).toBe(r.f.clock.nowSeconds());
    expect(r.one('SELECT * FROM versions')).toEqual(v);
    r.f.clock.advanceSeconds(3600);
    r.tag('v1.0.0', c1, { annotated: true, message: 'a different message, a different tag object' });
    const ran = await r.poll();
    expect(ran.map((x) => x.job.kind)).toEqual(['poll']);
    const tagAfter = r.one<Record<string, unknown>>('SELECT * FROM tags');
    expect({ ...tagAfter, last_seen_at: 0 }).toEqual({ ...tagBefore, last_seen_at: 0 });
    expect(r.q('SELECT id FROM tag_events')).toEqual([]);
    expect(r.one('SELECT * FROM versions')).toEqual(v);
  });

  it('(6)(7) two tags of one version: the same commit is an alias, another commit is a conflict; a manifest naming another seed or version is rejected for good', async () => {
    const r = rig();
    const c1 = r.commit('1.0.0');
    r.tag('v1.0.0', c1);
    r.tag('1.0.0', c1);
    const c2 = r.commit('1.1.0', 'b = 1\n');
    r.tag('v1.1.0', c2);
    await r.poll();
    r.f.clock.advanceSeconds(60);
    const other = r.commit('1.1.0', 'b = 2\n');
    r.tag('1.1.0', other);
    const bad1 = r.commit('9.9.9', 'm = 1\n');
    r.tag('v1.2.0', bad1);
    const bad2 = r.commit('1.3.0', 'm = 2\n', 'someone/else');
    r.tag('v1.3.0', bad2);
    await r.poll();
    expect(r.q('SELECT version FROM versions ORDER BY version')).toEqual([{ version: '1.0.0' }, { version: '1.1.0' }]);
    expect(r.q<{ tag: string; state: string; reason: string | null }>('SELECT tag, state, reason FROM tags ORDER BY tag')).toEqual([
      { tag: '1.0.0', state: 'recorded', reason: null },
      { tag: '1.1.0', state: 'conflict', reason: 'conflict' },
      { tag: 'v1.0.0', state: 'recorded', reason: null },
      { tag: 'v1.1.0', state: 'recorded', reason: null },
      { tag: 'v1.2.0', state: 'rejected', reason: 'manifest_version_mismatch' },
      { tag: 'v1.3.0', state: 'rejected', reason: 'manifest_name_mismatch' },
    ]);
    expect(r.one<{ commit_oid: string }>("SELECT commit_oid FROM versions WHERE version = '1.1.0'")?.commit_oid).toBe(c2);
    expect(r.f.notifier.mailsOf('tag_rejected')).toHaveLength(2);
    r.f.clock.advanceSeconds(7 * 86_400);
    await housekeeping(r.f.deps, { DB: r.d1, INDEX: new MemoryBucket().asR2(), BACKUPS: new MemoryBucket().asR2() });
    expect((await r.poll()).filter((x) => x.job.kind === 'verify')).toEqual([]); // never retried
  });

  it('(9) the first listing of 60 tags with a cap of 20: the newest 20 are verified, 40 skipped_backfill; an ask for an old one verifies it', async () => {
    const r = rig({ backfill_max_versions: 20, verify_per_poll: 20 });
    for (let i = 0; i < 60; i++) {
      const c = r.commit(`1.${i}.0`, `i = ${i}\n`);
      r.tag(`v1.${i}.0`, c);
    }
    await r.poll();
    expect(r.q<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM tags GROUP BY state ORDER BY state')).toEqual([{ state: 'recorded', n: 20 }, { state: 'skipped_backfill', n: 40 }]);
    expect(r.one<{ lo: string }>("SELECT version AS lo FROM versions ORDER BY id LIMIT 1")?.lo).toMatch(/^1\./);
    expect(await ask(r.f.deps, r.d1, 1, '1.3.0')).toEqual({ state: 'pending', queued: true });
    await r.drain();
    expect(r.one<{ state: string }>("SELECT state FROM tags WHERE tag = 'v1.3.0'")?.state).toBe('recorded');
    expect(r.q('SELECT id FROM versions')).toHaveLength(21);
  }, 120_000);

  it('a repository that goes away is a failure of health, never a deletion; a 404 repository can come back', async () => {
    const r = rig();
    const c1 = r.commit('1.0.0');
    r.tag('v1.0.0', c1);
    await r.poll();
    r.db.sqlite.exec(`UPDATE seeds SET read_url = '${host.url('does-not-exist')}'`);
    r.f.clock.advanceSeconds(86_400);
    const ran = await r.poll();
    expect(ran[0]?.out).toMatchObject({ status: 'failed', failure: 'gone' });
    expect(r.one<{ gone_at: number | null; state: string }>('SELECT gone_at, state FROM tags')).toEqual({ gone_at: null, state: 'recorded' });
    expect(r.one<{ health: string; poll_failures: number }>('SELECT health, poll_failures FROM seeds')).toEqual({ health: 'failing', poll_failures: 1 });
    r.db.sqlite.exec(`UPDATE seeds SET read_url = '${r.url}'`);
    r.f.clock.advanceSeconds(86_400);
    await r.poll();
    expect(r.one<{ health: string; poll_failures: number }>('SELECT health, poll_failures FROM seeds')).toEqual({ health: 'ok', poll_failures: 0 });
  });
});
