// The whole read of one tag (src/seed/read.ts) through the REAL git reader against an in-memory smart-HTTP host: acceptance 1 (a lightweight and an
// annotated tag give one record, with the hash of the same tree), 2, 3 (the rejections and their codes), 6, 9 (seed-page data) and 10 (a large
// tree is recorded with its tree oid and no hash, and is never downloaded in full).
import { describe, expect, it } from 'vitest';
import { concat, utf8 } from '../../src/git/bytes';
import { type ReadInput, type ReadOutcome, readVersion } from '../../src/seed/read';
import { seedHashV1 } from '../../src/seed/hash';
import { Settings, memorySettings } from '../../src/settings';
import { readSettingsOf } from '../../src/verify';
import { lineText, parsePkts } from '../../src/git/pktline';
import { FakeGitFetcher } from '../fakes/fake-git-fetcher';
import { type FileSpec, MemRepo } from '../fakes/git-objects';

// a PEM header, built at run time: the repository's own guards scan every file for the real thing
const PEM = (label: string): string => `${'-'.repeat(5)}BEGIN ${label}${'-'.repeat(5)}`;
const URL1 = 'https://git.test/dave/thing';
const MANIFEST = '[seed]\nname = "dave/thing"\nversion = "1.2.0"\ntomato = "1.0"\ndescription = "A thing"\nlicense = "MIT"\n';
const BASE: FileSpec[] = [
  { path: 'tomato.toml', content: MANIFEST },
  { path: 'src/thing.tom', content: 'def f() -> int:\n    return 1\n' },
];

/** Bytes that do not compress (a xorshift stream). */
function noise(n: number, seed = 1): Uint8Array {
  let x = seed >>> 0 || 1;
  return Uint8Array.from({ length: n }, () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x & 255;
  });
}

async function settings(over: Record<string, unknown> = {}) {
  return readSettingsOf(await Settings.load(memorySettings(over)));
}

interface Setup {
  g: FakeGitFetcher;
  repo: MemRepo;
  commit: string;
  annotated: string;
  input: ReadInput;
  tree: string;
}

async function setup(files: FileSpec[], opts: { format?: 'sha1' | 'sha256'; subdir?: string; tagMessage?: string; host?: { filter?: boolean; anySha1?: boolean }; tagTarget?: 'commit' | 'tree' } = {}): Promise<Setup> {
  const repo = new MemRepo(opts.format ?? 'sha1');
  const tree = await repo.fromFiles(files);
  const commit = await repo.commit({ tree, date: 1_733_000_000, message: 'a private commit message', author: 'Ada Lovelace <ada@example.invalid>' });
  const annotated = await repo.tag({ object: opts.tagTarget === 'tree' ? tree : commit, type: opts.tagTarget ?? 'commit', name: 'v1.2.0', message: opts.tagMessage ?? 'Release 1.2.0\n' });
  const g = new FakeGitFetcher();
  g.host.add(URL1, repo, [{ name: 'refs/tags/v1.2.0', oid: annotated }, { name: 'refs/tags/1.2.0', oid: commit }], opts.host ?? {});
  return { g, repo, commit, annotated, tree, input: { readUrl: URL1, subdir: opts.subdir ?? '', seedName: 'dave/thing', tagVersion: '1.2.0', tagOid: annotated } };
}

const reasonOf = (o: ReadOutcome): string => (o.kind === 'reject' ? o.reason : o.kind === 'record' ? 'recorded' : o.kind);
const read = async (s: Setup, over: Record<string, unknown> = {}, input: Partial<ReadInput> = {}): Promise<ReadOutcome> => readVersion(s.g, { ...s.input, ...input }, await settings(over));

describe('a version record', () => {
  it('a lightweight tag and an annotated tag verify to the SAME record; the hash is seed hash v1 of the tree; the tree oid is recorded with its algorithm', async () => {
    const s = await setup(BASE, { tagMessage: '' });
    const light = await read(s, {}, { tagOid: s.commit });
    const ann = await read(s, {}, { tagOid: s.annotated });
    expect(light.kind).toBe('record');
    expect(ann.kind).toBe('record');
    if (light.kind !== 'record' || ann.kind !== 'record') return;
    const strip = (r: typeof light.record) => ({ ...r, stats: undefined });
    expect(strip(ann.record)).toEqual(strip(light.record));
    expect(light.record.commitOid).toBe(s.commit);
    expect(light.record.treeOid).toBe(`git-sha1:${s.tree}`);
    expect(light.record.publishedAt).toBe(1_733_000_000);
    expect(light.record.contentHash).toBe(await seedHashV1(BASE.map((f) => ({ path: f.path, executable: false, content: utf8.encode(f.content as string) }))));
    expect(light.record.manifest).toMatchObject({ name: 'dave/thing', version: '1.2.0', description: 'A thing', license: 'MIT', modules: ['thing'] });
  });
  it('a SHA-256 repository: the tree oid says git-sha256 and has 64 digits', async () => {
    const s = await setup(BASE, { format: 'sha256' });
    const r = await read(s);
    expect(r.kind).toBe('record');
    if (r.kind === 'record') {
      expect(r.record.treeOid).toBe(`git-sha256:${s.tree}`);
      expect(r.record.treeOid).toHaveLength(75);
      expect(r.record.commitOid).toHaveLength(64);
      expect(r.record.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    }
  });
  it('never stores a name or an email: not the commit message, the author, nor the tagger', async () => {
    const s = await setup(BASE, { tagMessage: 'Release 1.2.0\n\nthanks to grace@example.com\n' });
    const r = await read(s);
    if (r.kind !== 'record') throw new Error('not recorded');
    const text = JSON.stringify(r.record);
    for (const secret of ['private commit message', 'Ada', 'Lovelace', 'ada@example', 'Hopper', 'Grace', 'grace@example']) expect(text).not.toContain(secret);
    expect(r.record.notes).toBe('Release 1.2.0\n\nthanks to [address removed]');
    expect(r.record.notesSource).toBe('tag');
  });
  it('a tag that moved since the poller saw it is `stale`: nothing is recorded', async () => {
    const s = await setup(BASE);
    expect(await read(s, {}, { expectedCommit: 'e'.repeat(40) })).toMatchObject({ kind: 'stale', commitOid: s.commit });
  });
});

describe('rejections, each with its stable code (acceptance 2 and 3)', () => {
  const files = (extra: FileSpec[], without: string[] = []): FileSpec[] => [...BASE.filter((f) => !without.includes(f.path)), ...extra];
  it('tomato.toml naming another seed or version; a missing manifest; no [seed]; a [project] table', async () => {
    expect(reasonOf(await read(await setup([{ path: 'tomato.toml', content: MANIFEST.replace('dave/thing', 'dave/other') }, BASE[1] as FileSpec])))).toBe('manifest_name_mismatch');
    expect(reasonOf(await read(await setup([{ path: 'tomato.toml', content: MANIFEST.replace('1.2.0', '1.2.1') }, BASE[1] as FileSpec])))).toBe('manifest_version_mismatch');
    expect(reasonOf(await read(await setup([BASE[1] as FileSpec])))).toBe('not_a_seed');
    expect(reasonOf(await read(await setup([{ path: 'tomato.toml', content: '[build]\nmode = "debug"\n' }])))).toBe('not_a_seed');
    expect(reasonOf(await read(await setup([{ path: 'tomato.toml', content: '[project]\nname = "x"\nversion = "1.2.0"\ntomato = "1.0"\n' }])))).toBe('not_a_seed');
    expect(reasonOf(await read(await setup([{ path: 'tomato.toml', content: `${MANIFEST}\n[project]\nname = "x"\nversion = "1.2.0"\ntomato = "1.0"\n` }, BASE[1] as FileSpec])))).toBe('manifest_invalid');
  });
  it('a git or path dependency', async () => {
    const dep = (line: string) => [{ path: 'tomato.toml', content: `${MANIFEST}\n[seeds]\n${line}\n` }, BASE[1] as FileSpec];
    expect(reasonOf(await read(await setup(dep('"a/b" = { git = "https://example.com/a/b.git", rev = "' + 'a'.repeat(40) + '" }'))))).toBe('unregistered_dependency');
    expect(reasonOf(await read(await setup(dep('"a/b" = { path = "../b" }'))))).toBe('unregistered_dependency');
  });
  it('a symlink, a submodule, a case collision, `.git`, `..`', async () => {
    expect(reasonOf(await read(await setup(files([{ path: 'src/link.tom', mode: '120000', content: 'thing.tom' }]))))).toBe('bad_tree');
    expect(reasonOf(await read(await setup(files([{ path: 'vendor/sub', mode: '160000', oid: 'a'.repeat(40) }]))))).toBe('bad_tree');
    expect(reasonOf(await read(await setup(files([{ path: 'README.md', content: 'a' }, { path: 'readme.md', content: 'b' }]))))).toBe('bad_tree');
    expect(reasonOf(await read(await setup(files([{ path: '.git/config', content: 'x' }]))))).toBe('bad_tree');
    expect(reasonOf(await read(await setup(files([{ path: 'a/.GIT/x', content: 'x' }]))))).toBe('bad_tree');
    // `..` cannot be written by `git add`, only by a hostile host: build the tree by hand
    const repo = new MemRepo();
    const blob = await repo.blob('x');
    const manifest = await repo.blob(MANIFEST);
    const src = await repo.tree([{ mode: '100644', name: 'thing.tom', oid: blob }]);
    const tree = await repo.tree([{ mode: '100644', name: 'tomato.toml', oid: manifest }, { mode: '40000', name: 'src', oid: src }, { mode: '100644', name: '..', oid: blob }]);
    const commit = await repo.commit({ tree, date: 1 });
    const g = new FakeGitFetcher();
    g.host.add(URL1, repo, [{ name: 'refs/tags/v1.2.0', oid: commit }]);
    expect(reasonOf(await readVersion(g, { readUrl: URL1, subdir: '', seedName: 'dave/thing', tagVersion: '1.2.0', tagOid: commit }, await settings()))).toBe('bad_tree');
  });
  it('a binary or non-UTF-8 .tom file, and a private-key block (the files of a small tree are read and scanned)', async () => {
    expect(reasonOf(await read(await setup(files([{ path: 'src/thing_bin.tom', content: Uint8Array.of(0x64, 0x65, 0x66, 0x00, 0x01) }]))))).toBe('not_text');
    expect(reasonOf(await read(await setup(files([{ path: 'src/thing_latin.tom', content: Uint8Array.of(0x63, 0xe9, 0x0a) }]))))).toBe('not_text');
    expect(reasonOf(await read(await setup(files([{ path: 'src/thing_key.tom', content: `# oops\n${PEM('RSA PRIVATE KEY')}\nMIIE\n` }]))))).toBe('secret_in_tree');
    expect(reasonOf(await read(await setup(files([{ path: 'deploy/id.pem', content: `${PEM('OPENSSH PRIVATE KEY')}\nAAAA\n` }]))))).toBe('secret_in_tree');
    expect(reasonOf(await read(await setup(files([{ path: 'notes.txt', content: `${PEM('CERTIFICATE')}\nzzzz\n` }]))))).toBe('recorded'); // a certificate is public
  });
  it('a bad module set, a manifest that is too large, a tag that names a tree', async () => {
    expect(reasonOf(await read(await setup([{ path: 'tomato.toml', content: MANIFEST }, { path: 'src/other.tom', content: 'x' }])))).toBe('bad_modules');
    expect(reasonOf(await read(await setup([{ path: 'tomato.toml', content: MANIFEST + '#'.repeat(70_000) }, BASE[1] as FileSpec])))).toBe('manifest_too_large');
    expect(reasonOf(await read(await setup([{ path: 'tomato.toml', content: MANIFEST + '#'.repeat(1_100_000) }, BASE[1] as FileSpec])))).toBe('manifest_too_large'); // over max_file_bytes: never even delivered
    expect(reasonOf(await read(await setup(BASE, { tagTarget: 'tree' })))).toBe('tag_not_a_commit');
  });
  it('a repository URL that breaks the rules, and a host that cannot be read', async () => {
    const s = await setup(BASE);
    expect(reasonOf(await read(s, {}, { readUrl: 'https://127.0.0.1/x' }))).toBe('bad_git_url');
    s.g.host.hosted.get(URL1)!.protocol = 0;
    expect(reasonOf(await read(s))).toBe('host_unsupported');
  });
});

describe('a host that refuses the wanted object is host_unsupported (acceptance 6)', () => {
  it('the tag object is not advertised any more', async () => {
    const s = await setup(BASE, { host: { anySha1: false } });
    expect(reasonOf(await read(s, {}, { tagOid: s.tree }))).toBe('host_unsupported');
  });
});

describe('transient failures are not verdicts on the seed', () => {
  it('a 5xx, a 404, a 429 and a timeout come back as `transient`', async () => {
    const s = await setup(BASE);
    for (const [status, reason] of [[500, 'unreachable'], [404, 'not_found'], [401, 'not_found']] as const) {
      s.g.host.respond = () => ({ status, header: () => null, body: null });
      expect(await read(s), String(status)).toMatchObject({ kind: 'transient', reason });
    }
    s.g.host.respond = () => ({ status: 429, header: (n) => (n === 'retry-after' ? '90' : null), body: null });
    expect(await read(s)).toMatchObject({ kind: 'transient', reason: 'rate_limited', retryAfterSeconds: 90 });
    const slow = await setup(BASE);
    slow.g.host.respond = (req) => new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('x'))));
    expect(await read(slow, { fetch_max_ms: 100 })).toMatchObject({ kind: 'transient', reason: 'timeout' });
  });
  it('a pack that is damaged is `bad_pack` (tried again), not a rejection', async () => {
    const s = await setup(BASE);
    s.g.host.hosted.get(URL1)!.packOverride = utf8.encode('not a pack');
    expect(await read(s)).toMatchObject({ kind: 'transient', reason: 'bad_pack' });
  });
});

describe('the seed page data (acceptance 9, 28.2)', () => {
  const with_ = (extra: FileSpec[]): FileSpec[] => [...BASE, ...extra];
  it('SEED.md wins over README.md; README.md alone; a non-UTF-8 SEED.md falls back to README.md; neither gives no page text', async () => {
    let r = await read(await setup(with_([{ path: 'SEED.md', content: '# seed page\n' }, { path: 'README.md', content: '# readme\n' }])));
    expect(r.kind === 'record' && r.record.page?.source).toBe('SEED.md');
    r = await read(await setup(with_([{ path: 'README.md', content: '# readme\n' }])));
    expect(r.kind === 'record' && r.record.page?.source).toBe('README.md');
    r = await read(await setup(with_([{ path: 'SEED.md', content: Uint8Array.of(0xff, 0xfe, 0x00) }, { path: 'README.md', content: '# readme\n' }])));
    expect(r.kind === 'record' && r.record.page?.source).toBe('README.md');
    r = await read(await setup(with_([{ path: 'SEED.md', content: Uint8Array.of(0xff, 0xfe) }])));
    expect(r.kind === 'record' && r.record.page).toBeNull();
    r = await read(await setup(BASE));
    expect(r.kind === 'record' && r.record.page).toBeNull();
    // the file name is a setting
    r = await read(await setup(with_([{ path: 'SEEDPAGE.md', content: 'x' }, { path: 'SEED.md', content: 'y' }])), { seed_page_file: 'SEEDPAGE.md' });
    expect(r.kind === 'record' && r.record.page?.source).toBe('SEEDPAGE.md');
  });
  it('a 1 MB page text is cut at page_text_max_bytes and says so', async () => {
    const r = await read(await setup(with_([{ path: 'SEED.md', content: 'line of text\n'.repeat(76_000) }])));
    if (r.kind !== 'record' || r.record.page === null) throw new Error('no page');
    expect(r.record.page.truncated).toBe(true);
    expect(r.record.page.size).toBeLessThanOrEqual(65_536);
    expect(r.record.page.size).toBeGreaterThan(60_000);
  });
  it('a page text file over max_file_bytes is never read: no page text, and the version is still recorded', async () => {
    const r = await read(await setup(with_([{ path: 'SEED.md', content: 'x'.repeat(1_200_000) }])));
    expect(r.kind === 'record' && r.record.page).toBeNull();
  });
  it('notes: the annotated tag\'s message (PGP block cut, address replaced); else the CHANGELOG section of that version', async () => {
    const withPgp = 'Notes for 1.2.0\n\nmail me: ada@example.com\n-----BEGIN PGP SIGNATURE-----\nabc\n-----END PGP SIGNATURE-----\n';
    let r = await read(await setup(BASE, { tagMessage: withPgp }));
    expect(r.kind === 'record' && [r.record.notes, r.record.notesSource]).toEqual(['Notes for 1.2.0\n\nmail me: [address removed]', 'tag']);
    const log = '# Changelog\n\n## [1.2.0] - 2026-01-01\n- fixed a thing\n\n## [1.1.0]\nold\n';
    const s = await setup(with_([{ path: 'CHANGELOG.md', content: log }]), { tagMessage: '' });
    r = await read(s, {}, { tagOid: s.commit }); // a lightweight tag has no message
    expect(r.kind === 'record' && [r.record.notes, r.record.notesSource]).toEqual(['- fixed a thing', 'CHANGELOG.md']);
    r = await read(s); // an annotated tag with an empty message falls back too
    expect(r.kind === 'record' && r.record.notesSource).toBe('CHANGELOG.md');
    const none = await setup(BASE, { tagMessage: '' });
    r = await read(none, {}, { tagOid: none.commit });
    expect(r.kind === 'record' && [r.record.notes, r.record.notesSource]).toEqual([null, null]);
    const bigLog = await setup(with_([{ path: 'CHANGELOG.md', content: `## 1.2.0\nx\n${'y\n'.repeat(200_000)}` }]), { tagMessage: '' });
    r = await read(bigLog, {}, { tagOid: bigLog.commit });
    expect(r.kind === 'record' && r.record.notes).toBeNull(); // over changelog_file_max_bytes: no notes, never a rejection
  });
  it('[test-seeds] and the dependency lists equal the manifest\'s; targets and the rest', async () => {
    const toml = `${MANIFEST}\n[seeds]\n"acme/json5" = "1.0.0"\n"acme/str-util" = "0.4.1"\n\n[test-seeds]\n"acme/fixtures" = "2.0.0"\n`;
    const r = await read(await setup([{ path: 'tomato.toml', content: toml }, BASE[1] as FileSpec]));
    if (r.kind !== 'record') throw new Error('not recorded');
    expect(r.record.manifest.requires.map((x) => [x.name, x.key, x.min])).toEqual([['acme/json5', 'acme/json5', '1.0.0'], ['acme/str-util', 'acme/str_util', '0.4.1']]);
    expect(r.record.manifest.requiresTest.map((x) => [x.name, x.min])).toEqual([['acme/fixtures', '2.0.0']]);
  });
  it('a seed in a `path` folder reads that folder\'s files, not the root\'s; nothing outside it is checked', async () => {
    const s = await setup(
      [
        { path: 'README.md', content: 'ROOT readme' },
        { path: 'outside-link', mode: '120000', content: 'x' }, // outside the seed: not looked at
        { path: 'seeds/thing/tomato.toml', content: MANIFEST },
        { path: 'seeds/thing/src/thing.tom', content: 'x = 1\n' },
        { path: 'seeds/thing/SEED.md', content: 'FOLDER page' },
        { path: 'seeds/other/tomato.toml', content: MANIFEST.replace('dave/thing', 'dave/other') },
      ],
      { subdir: 'seeds/thing' },
    );
    const r = await read(s);
    if (r.kind !== 'record') throw new Error(`not recorded: ${reasonOf(r)}`);
    expect(new TextDecoder().decode(r.record.page?.text)).toBe('FOLDER page');
    // the hash is that of the folder alone, the same as if its files were at a root
    expect(r.record.contentHash).toBe(await seedHashV1([{ path: 'tomato.toml', executable: false, content: utf8.encode(MANIFEST) }, { path: 'src/thing.tom', executable: false, content: utf8.encode('x = 1\n') }, { path: 'SEED.md', executable: false, content: utf8.encode('FOLDER page') }]));
    // the pin is the FOLDER's tree (`COMMIT:SUBDIR`), not the repository's root tree: the same as the tree of a repository holding only those files
    const alone = await setup([{ path: 'tomato.toml', content: MANIFEST }, { path: 'src/thing.tom', content: 'x = 1\n' }, { path: 'SEED.md', content: 'FOLDER page' }]);
    expect(r.record.treeOid).toBe(`git-sha1:${alone.tree}`);
    expect(r.record.treeOid).not.toBe(`git-sha1:${s.tree}`);
    expect(reasonOf(await read(s, {}, { subdir: 'seeds/missing' }))).toBe('not_a_seed');
  });
  it('no .tom file is parsed, compiled or run: a module that is not a program at all is fine', async () => {
    const r = await read(await setup([BASE[0] as FileSpec, { path: 'src/thing.tom', content: 'this is ((( not tomato at all {{{\n\u0001'.replace('\u0001', '') }]));
    expect(r.kind).toBe('record');
  });
});

/** The `want` lines the host was sent, of every fetch request. */
function wantsSent(g: FakeGitFetcher): { blob: number; total: number } {
  let total = 0;
  for (const r of g.host.requests) {
    if (r.method !== 'POST') continue;
    const pk = parsePkts(r.body, 100_000);
    for (const p of pk) if (p.kind === 'data' && lineText(p.data).startsWith('want ')) total++;
  }
  return { blob: 0, total };
}

describe('a LARGE tree: recorded with its tree oid and no hash, never downloaded in full (D177a, acceptance 10)', () => {
  const many = (n: number): FileSpec[] => [...BASE, ...Array.from({ length: n }, (_, i) => ({ path: `data/f${i}.txt`, content: `file ${i}\n` }))];
  it('over max_files: the version is recorded, with the tree oid and NO content hash; only the manifest (and docs) were wanted by id', async () => {
    const s = await setup([...many(800), { path: 'README.md', content: 'readme' }]);
    const r = await read(s); // max_files is 500
    if (r.kind !== 'record') throw new Error(`not recorded: ${reasonOf(r)}`);
    expect(r.record.contentHash).toBeNull();
    expect(r.record.treeOid).toBe(`git-sha1:${s.tree}`);
    expect(r.record.manifest.modules).toEqual(['thing']);
    expect(r.record.page?.source).toBe('README.md');
    // the requests: the discovery, one skeleton, then the manifest and README by id; not the 800 modules
    const wants = wantsSent(s.g).total;
    expect(wants).toBe(1 + 1 + 1); // the tag, the manifest, the README (the notes come from the tag)
    expect(r.record.stats.requests).toBeLessThanOrEqual(5);
  });
  it('the same tree under max_files has both a tree oid and the hash, which is the seed hash v1 of every file', async () => {
    const files = many(30);
    const s = await setup(files);
    const r = await read(s);
    if (r.kind !== 'record') throw new Error('not recorded');
    expect(r.record.contentHash).toBe(await seedHashV1(files.map((f) => ({ path: f.path, executable: false, content: utf8.encode(f.content as string) }))));
    expect(wantsSent(s.g).total).toBeGreaterThan(30); // here every blob was wanted
    const small = await read(await setup(files), { max_files: 5 });
    expect(small.kind === 'record' && small.record.contentHash).toBeNull(); // the threshold is a setting
  });
  it('a tree within max_files but over the byte caps (max_tree_bytes, max_file_bytes, fetch_max_bytes): no hash, still recorded', async () => {
    const heavy = [...BASE, { path: 'data/a.bin', content: noise(900_000, 1) }, { path: 'data/b.bin', content: noise(900_000, 2) }];
    for (const over of [{ max_tree_bytes: 1_000_000 }, { fetch_max_bytes: 100_000 }, { max_file_bytes: 100_000 }]) {
      const r = await read(await setup(heavy), over);
      expect(r.kind === 'record' && r.record.contentHash, JSON.stringify(over)).toBeNull();
      expect(r.kind, JSON.stringify(over)).toBe('record');
    }
  });
  it('a 50 MB file in the tree: never fetched, the version has a tree oid and no hash', async () => {
    const s = await setup([...BASE, { path: 'data/huge.bin', content: new Uint8Array(30_000_000) }]);
    const r = await read(s);
    if (r.kind !== 'record') throw new Error(`not recorded: ${reasonOf(r)}`);
    expect(r.record.contentHash).toBeNull();
    const served = s.g.host.requests.length;
    expect(served).toBeLessThanOrEqual(5);
  });
  it('trees too many for the read caps: seed_too_large_to_verify, a limit of the verifier', async () => {
    const dirs = Array.from({ length: 60 }, (_, i) => ({ path: `d${i}/f.txt`, content: `${i}` }));
    const s = await setup([...BASE, ...dirs]);
    expect(reasonOf(await read(s, { pack_max_objects: 20 }))).toBe('seed_too_large_to_verify');
    expect(reasonOf(await read(s, { max_depth: 1, ...{} }))).toBe('recorded'); // the folders are one deep
    expect(reasonOf(await read(s, { tree_max_entries: 100 }))).toBe('seed_too_large_to_verify');
  });
  it('a host with no partial fetch: the skeleton brings the blobs under the same caps; over them it is host_unsupported', async () => {
    const small = await setup(BASE, { host: { filter: false } });
    const r = await read(small);
    expect(r.kind === 'record' && r.record.contentHash).not.toBeNull();
    const big = await setup([...BASE, ...Array.from({ length: 20 }, (_, i) => ({ path: `data/f${i}.bin`, content: noise(5000, i + 1) }))], { host: { filter: false } });
    expect(reasonOf(await read(big, { max_tree_bytes: 20_000 }))).toBe('host_unsupported');
  });
  it('a host that will not send a blob by id (allowFilter, not allowAnySHA1InWant): the plain shallow fetch is the fallback', async () => {
    const s = await setup(BASE, { host: { filter: true, anySha1: false } });
    const r = await read(s);
    if (r.kind !== 'record') throw new Error(`not recorded: ${reasonOf(r)}`);
    expect(r.record.contentHash).not.toBeNull();
    const big = await setup([...BASE, ...Array.from({ length: 20 }, (_, i) => ({ path: `data/f${i}.bin`, content: noise(5000, i + 1) }))], { host: { filter: true, anySha1: false } });
    expect(reasonOf(await read(big, { max_tree_bytes: 20_000 }))).toBe('host_unsupported');
  });
  void concat;
});
