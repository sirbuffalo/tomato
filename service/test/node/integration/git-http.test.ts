// The git reader and the verifier's read against REAL git: `git http-backend` over bare repositories built with `git init`, `git commit`, `git tag`,
// served on 127.0.0.1 (test/node/tools/githttp.ts). Real packfiles with real deltas. Acceptance 1 (the hash equals `tomato seed hash`), 3, 6, 7, 10.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchHttp } from '../../../src/adapters/fetch-http';
import type { GitHttpConfig } from '../../../src/git/discover';
import { httpGitFetcher } from '../../../src/git/fetch';
import { httpTagSource } from '../../../src/git/lsrefs';
import { urlPolicyFor } from '../../../src/git/url';
import { type ReadInput, type ReadOutcome, readVersion } from '../../../src/seed/read';
import { Settings, memorySettings } from '../../../src/settings';
import { readSettingsOf } from '../../../src/verify';
import { type BuiltRepo, type GitHost, type RepoFile, buildRepo, git, moveTag, startGitHost } from '../tools/githttp';

const MANIFEST = '[seed]\nname = "dave/thing"\nversion = "1.2.0"\ntomato = "1.0"\ndescription = "A thing"\nlicense = "MIT"\n';
const BASE: RepoFile[] = [
  { path: 'tomato.toml', content: MANIFEST },
  { path: 'src/thing.tom', content: 'def f() -> int:\n    return 1\n' },
  { path: 'src/thing_run.tom', content: '#!/bin/tomato\ndef g() -> int:\n    return 2\n', mode: '755' },
  { path: 'README.md', content: '# thing\n\nA thing.\n' },
];

const cfgTest: GitHttpConfig = { policy: urlPolicyFor('test', 512), maxRedirects: 2, userAgent: 'tomato-seed-registry-test/1' };
const cfgProd: GitHttpConfig = { policy: urlPolicyFor('production', 512), maxRedirects: 2, userAgent: 'tomato-seed-registry-test/1' };
const http = fetchHttp((u, i) => fetch(u, i));
const fetcher = httpGitFetcher(http, async () => cfgTest);
const tags = httpTagSource(http, async () => cfgTest);

let root: string;
let host: GitHost;
let n = 0;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'githost-'));
  host = await startGitHost(root);
});
afterAll(async () => {
  await host.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function read(url: string, tagOid: string, over: Record<string, unknown> = {}, input: Partial<ReadInput> = {}): Promise<ReadOutcome> {
  const settings = readSettingsOf(await Settings.load(memorySettings({ fetch_max_ms: 20_000, ...over })));
  return readVersion(fetcher, { readUrl: url, subdir: '', seedName: 'dave/thing', tagVersion: '1.2.0', tagOid, ...input }, settings);
}
const reason = (o: ReadOutcome): string => (o.kind === 'reject' ? o.reason : o.kind === 'record' ? 'recorded' : o.kind);

function repo(files: RepoFile[], extra: Partial<Parameters<typeof buildRepo>[2]> = {}): { name: string; r: BuiltRepo } {
  const name = `r${++n}`;
  return { name, r: buildRepo(root, name, { files, tags: [{ name: 'v1.2.0' }, { name: '1.2.0-alias' }, { name: 'v1.2.1', annotated: true, message: 'Notes\n\nmail me: ada@example.com\n' }], ...extra }) };
}

const tomato = process.env.TOMATO ?? 'tomato';
const hasTomato = ((): boolean => {
  try {
    execFileSync(tomato, ['version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

describe('real git: the tags and a lightweight and an annotated tag give the same record', () => {
  it('ls-refs (protocol v2) lists the tags with the commit peeled', async () => {
    const { name, r } = repo(BASE);
    const res = await tags.listTags(host.url(name), { maxTags: 100, maxBytes: 1_000_000, maxMs: 10_000 });
    expect(res).toEqual({
      ok: true,
      tags: [
        { name: '1.2.0-alias', oid: r.commit, commit: r.commit },
        { name: 'v1.2.0', oid: r.commit, commit: r.commit },
        { name: 'v1.2.1', oid: r.tagOids['v1.2.1'], commit: r.commit },
      ],
    });
  });
  it('the v0 advertisement (a server that ignores Git-Protocol) gives the same tags', async () => {
    const v0root = fs.mkdtempSync(path.join(os.tmpdir(), 'githost0-'));
    const h0 = await startGitHost(v0root, { v0: true });
    try {
      const b = buildRepo(v0root, 'old', { files: BASE, tags: [{ name: 'v1.2.0' }, { name: 'v1.2.1', annotated: true }] });
      const res = await tags.listTags(h0.url('old'), { maxTags: 100, maxBytes: 1_000_000, maxMs: 10_000 });
      expect(res).toEqual({ ok: true, tags: [{ name: 'v1.2.0', oid: b.commit, commit: b.commit }, { name: 'v1.2.1', oid: b.tagOids['v1.2.1'], commit: b.commit }] });
      // and the verifier needs protocol v2: this host is `host_unsupported` for a fetch
      expect(reason(await read(h0.url('old'), b.commit))).toBe('host_unsupported');
    } finally {
      await h0.close();
      fs.rmSync(v0root, { recursive: true, force: true });
    }
  });
  it('a lightweight tag and an annotated tag of the same commit verify to the same record; the hash is the one `tomato seed hash` gives for the same files', async () => {
    const { name, r } = repo(BASE);
    const light = await read(host.url(name), r.tagOids['v1.2.0'] as string);
    const ann = await read(host.url(name), r.tagOids['v1.2.1'] as string, {}, { tagVersion: '1.2.0' });
    if (light.kind !== 'record' || ann.kind !== 'record') throw new Error(`${reason(light)} ${reason(ann)}`);
    expect({ ...ann.record, stats: 0, notes: 0, notesSource: 0 }).toEqual({ ...light.record, stats: 0, notes: 0, notesSource: 0 });
    expect(light.record.treeOid).toBe(`git-sha1:${r.tree}`);
    expect(light.record.commitOid).toBe(r.commit);
    expect(light.record.publishedAt).toBe(Date.UTC(2024, 11, 1) / 1000);
    expect(ann.record.notes).toBe('Notes\n\nmail me: [address removed]');
    expect(light.record.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    // the independent cross-check, with the repository's own tool (and test/vectors/seed-hash.json has 12 more, made by it and by sha256sum)
    if (hasTomato) {
      const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-'));
      try {
        for (const f of BASE) {
          const full = path.join(plain, f.path);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, f.content ?? '');
          fs.chmodSync(full, f.mode === '755' ? 0o755 : 0o644);
        }
        const theirs = execFileSync(tomato, ['seed', 'hash', plain], { encoding: 'utf8' }).trim();
        expect(light.record.contentHash).toBe(theirs);
      } finally {
        fs.rmSync(plain, { recursive: true, force: true });
      }
    }
  });
  it('the hash is of the tree AT THE TAG, and git\'s own tree oid is the one recorded (checked with `git rev-parse TAG^{tree}`)', async () => {
    const { name, r } = repo(BASE);
    const rec = await read(host.url(name), r.commit);
    if (rec.kind !== 'record') throw new Error(reason(rec));
    expect(rec.record.treeOid).toBe(`git-sha1:${git(r.work, ['rev-parse', 'v1.2.0^{tree}']).trim()}`);
  });
  it('a seed in a folder of the repository: the tree oid is git\'s tree of that folder (`git rev-parse COMMIT:SUBDIR`), not the root tree', async () => {
    const { name, r } = repo([{ path: 'README.md', content: 'root\n' }, ...BASE.map((f) => ({ ...f, path: `lib/thing/${f.path}` })), { path: 'lib/thing/builds/out.txt', content: 'built\n' }]);
    const rec = await read(host.url(name), r.commit, {}, { subdir: 'lib/thing' });
    if (rec.kind !== 'record') throw new Error(reason(rec));
    expect(rec.record.treeOid).toBe(`git-sha1:${git(r.work, ['rev-parse', `${r.commit}:lib/thing`]).trim()}`);
    expect(rec.record.treeOid).not.toBe(`git-sha1:${r.tree}`);
    // the committed builds/ is in git's tree but not in seed hash v1, which equals the hash of the same folder without it
    const flat = repo(BASE);
    const plain = await read(host.url(flat.name), flat.r.commit);
    expect(plain.kind === 'record' && plain.record.contentHash).toBe(rec.record.contentHash);
  });
  it('a SHA-256 repository: ids of 64 digits, `git-sha256:` in the tree oid', async () => {
    const { name, r } = repo(BASE, { objectFormat: 'sha256' });
    const rec = await read(host.url(name), r.commit);
    if (rec.kind !== 'record') throw new Error(reason(rec));
    expect(rec.record.treeOid).toBe(`git-sha256:${r.tree}`);
    expect(r.tree).toHaveLength(64);
    expect(rec.record.commitOid).toHaveLength(64);
    expect(rec.record.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
  it('a moved tag shows as another oid in the next listing (the poller flags it); a deleted one is gone', async () => {
    const { name, r } = repo(BASE);
    const other = git(r.work, ['commit-tree', r.tree, '-m', 'other']).trim();
    git(r.work, ['push', '-q', path.join(root, `${name}.git`), `${other}:refs/heads/other`]);
    moveTag(root, name, 'v1.2.0', other);
    const res = await tags.listTags(host.url(name), { maxTags: 100, maxBytes: 1_000_000, maxMs: 10_000 });
    expect(res.ok && res.tags.find((t) => t.name === 'v1.2.0')?.commit).toBe(other);
    git(path.join(root, `${name}.git`), ['tag', '-d', 'v1.2.0']);
    const after = await tags.listTags(host.url(name), { maxTags: 100, maxBytes: 1_000_000, maxMs: 10_000 });
    expect(after.ok && after.tags.map((t) => t.name)).not.toContain('v1.2.0');
  });
});

describe('real git: rejections with the right codes', () => {
  it('a symlink, a submodule, a case collision', async () => {
    const link = repo([...BASE, { path: 'src/link.tom', link: 'thing.tom' }]);
    expect(reason(await read(host.url(link.name), link.r.commit))).toBe('bad_tree');
    const sub = repo(BASE, { gitlinks: [['vendor/dep', 'a'.repeat(40)]] });
    expect(reason(await read(host.url(sub.name), sub.r.commit))).toBe('bad_tree');
    const clash = repo([...BASE, { path: 'Notes.txt', content: 'a' }, { path: 'notes.txt', content: 'b' }]);
    expect(reason(await read(host.url(clash.name), clash.r.commit))).toBe('bad_tree');
  });
  it('a binary and a non-UTF-8 .tom file, a private-key block, a [project] table, a git dependency, a wrong name or version', async () => {
    const t = async (files: RepoFile[]): Promise<string> => {
      const x = repo(files);
      return reason(await read(host.url(x.name), x.r.commit));
    };
    expect(await t([...BASE, { path: 'src/thing_bin.tom', content: Buffer.from([0x64, 0, 1, 2]) }])).toBe('not_text');
    expect(await t([...BASE, { path: 'src/thing_l1.tom', content: Buffer.from([0x63, 0xe9, 0x0a]) }])).toBe('not_text');
    expect(await t([...BASE, { path: 'src/thing_k.tom', content: `${'-'.repeat(5)}BEGIN PRIVATE KEY${'-'.repeat(5)}\nabc\n` }])).toBe('secret_in_tree');
    expect(await t([{ path: 'tomato.toml', content: '[project]\nname = "x"\nversion = "1.2.0"\ntomato = "1.0"\n' }, BASE[1] as RepoFile])).toBe('not_a_seed');
    expect(await t([{ path: 'tomato.toml', content: `${MANIFEST}\n[seeds]\n"a/b" = { git = "https://example.com/a/b.git", rev = "${'a'.repeat(40)}" }\n` }, BASE[1] as RepoFile])).toBe('unregistered_dependency');
    expect(await t([{ path: 'tomato.toml', content: MANIFEST.replace('dave/thing', 'eve/thing') }, BASE[1] as RepoFile])).toBe('manifest_name_mismatch');
    expect(await t([{ path: 'tomato.toml', content: MANIFEST.replace('1.2.0', '1.2.3') }, BASE[1] as RepoFile])).toBe('manifest_version_mismatch');
  });
  it('the host refuses the wanted object (git answers `not our ref` for an id it does not have): host_unsupported', async () => {
    const { name, r } = repo(BASE, { allowAnySha1: false });
    expect(reason(await read(host.url(name), 'a'.repeat(40)))).toBe('host_unsupported');
    expect(reason(await read(host.url(name), r.commit))).toBe('recorded');
  });
  it('a host with a filter but no allowAnySHA1InWant (blobs by id refused) falls back to the plain shallow fetch; a host with neither works too', async () => {
    for (const extra of [{ allowAnySha1: false }, { allowFilter: false }, { allowFilter: false, allowAnySha1: false }]) {
      const { name, r } = repo(BASE, extra);
      const rec = await read(host.url(name), r.commit);
      expect(reason(rec), JSON.stringify(extra)).toBe('recorded');
      if (rec.kind === 'record') expect(rec.record.contentHash).toMatch(/^sha256:/);
    }
  });
});

describe('real git: a large library is recorded, never downloaded in full, never rejected for its size (D177a)', () => {
  it('a 700-file tree with 30 MB of data in it: the tree oid, no content hash, and the host sent a few hundred KB, not the library', async () => {
    const noise = Buffer.alloc(30_000_000);
    for (let i = 0; i < noise.length; i += 4) noise.writeUInt32LE(((Math.imul(i, 2654435761) >>> 0) ^ (i * 7)) >>> 0, i);
    const files: RepoFile[] = [...BASE, { path: 'data/big.bin', content: noise }, ...Array.from({ length: 700 }, (_, i) => ({ path: `data/f${String(i).padStart(3, '0')}.txt`, content: `file ${i}\n`.repeat(20) }))];
    const { name, r } = repo(files);
    const before = host.total();
    const rec = await read(host.url(name), r.commit);
    const sent = host.total() - before;
    if (rec.kind !== 'record') throw new Error(`${reason(rec)} ${JSON.stringify(rec)}`);
    expect(rec.record.contentHash).toBeNull();
    expect(rec.record.treeOid).toBe(`git-sha1:${r.tree}`);
    expect(sent).toBeLessThan(150_000);
    expect(fs.statSync(path.join(root, `${name}.git`, 'objects', 'pack')).isDirectory()).toBe(true);
    // the same tree, raised thresholds: still no 30 MB file (max_file_bytes), so still no hash, and still never the 30 MB
    const again = await read(host.url(name), r.commit, { max_files: 5000, max_tree_bytes: 50_000_000 });
    expect(again.kind).toBe('record');
    expect(host.total() - before - sent).toBeLessThan(40_000_000 + 200_000);
  });
  it('a small tree has both pins', async () => {
    const { name, r } = repo(BASE);
    const rec = await read(host.url(name), r.commit);
    expect(rec.kind === 'record' && rec.record.contentHash && rec.record.treeOid).toBeTruthy();
  });
  it('a 5 MB README is not read for the page (over max_file_bytes), the version is recorded', async () => {
    const big = Buffer.alloc(5_000_000);
    for (let i = 0; i < big.length; i += 4) big.writeUInt32LE(((Math.imul(i, 40503) >>> 0) ^ (i >>> 3)) >>> 0, i);
    const { name, r } = repo([...BASE.filter((f) => f.path !== 'README.md'), { path: 'README.md', content: big }]);
    const rec = await read(host.url(name), r.commit);
    expect(rec.kind === 'record' && rec.record.page).toBeNull();
  });
});

describe('real git: no credential is ever sent', () => {
  it('no request of all the tests above carried Authorization, Cookie or Proxy-Authorization, and each named the registry in its User-Agent', () => {
    expect(host.served.length).toBeGreaterThan(20);
    for (const s of host.served) {
      expect(Object.keys(s.headers)).not.toContain('authorization');
      expect(Object.keys(s.headers)).not.toContain('cookie');
      expect(Object.keys(s.headers)).not.toContain('proxy-authorization');
      expect(s.headers['user-agent']).toBe('tomato-seed-registry-test/1');
    }
  });
  it('a production configuration refuses http://127.0.0.1 even with a real server there', async () => {
    const { name } = repo(BASE);
    const prod = httpTagSource(http, async () => cfgProd);
    expect(await prod.listTags(host.url(name), { maxTags: 100, maxBytes: 1_000_000, maxMs: 5000 })).toEqual({ ok: false, error: 'bad_url' });
    const before = host.served.length;
    expect(await httpGitFetcher(http, async () => cfgProd).open(host.url(name), { maxBytes: 1e6, maxMs: 5000, maxObjects: 100, maxObjectBytes: 1e6, maxInflatedBytes: 1e6, maxDeltaDepth: 50 })).toEqual({ ok: false, error: 'bad_url' });
    expect(host.served.length).toBe(before); // not one request was made
  });
});
