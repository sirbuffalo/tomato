// The pure parts of the verifier: seed hash v1 against the vectors (made by `tomato seed hash` AND a sha256sum loop, which agree: tools/make-hash-vectors.mjs),
// the tree rules, the manifest checks of 4.3, the page text and the release notes (28.2).
import { describe, expect, it } from 'vitest';
import { utf8 } from '../../src/git/bytes';
import { type RawTreeEntry, parseCommit, parseTagObject, parseTree } from '../../src/git/objects';
import { seedHashV1 } from '../../src/seed/hash';
import { type ManifestLimits, checkManifest } from '../../src/seed/manifest';
import { buildPageText, changelogSection, cleanNotes, cutUtf8, removeAddresses, usableText } from '../../src/seed/pagetext';
import { walkSeedFolder } from '../../src/git/tree';
import vectors from '../vectors/seed-hash.json';
import { MemRepo } from '../fakes/git-objects';

describe('seed hash v1', () => {
  it('equals the vectors made by `tomato seed hash` and by a sha256sum loop (12 trees)', async () => {
    expect(vectors.length).toBeGreaterThanOrEqual(12);
    for (const v of vectors) {
      const files = v.files
        .filter((f) => !f.path.startsWith('builds/'))
        .map((f) => ({ path: f.path, executable: f.mode === '755', content: Uint8Array.from(f.content_hex.join('').match(/../g) ?? [], (h) => parseInt(h, 16)) }));
      expect(await seedHashV1(files), v.name).toBe(v.hash);
      // the order the files are given in does not matter
      expect(await seedHashV1([...files].reverse()), v.name).toBe(v.hash);
    }
  });
  it('is `sha256:` and 64 lowercase hex digits, and changes with a byte, a mode or a name', async () => {
    const base = [{ path: 'a', executable: false, content: utf8.encode('x') }];
    const h = await seedHashV1(base);
    expect(h).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await seedHashV1([{ ...(base[0] as (typeof base)[number]), content: utf8.encode('y') }])).not.toBe(h);
    expect(await seedHashV1([{ ...(base[0] as (typeof base)[number]), executable: true }])).not.toBe(h);
    expect(await seedHashV1([{ ...(base[0] as (typeof base)[number]), path: 'b' }])).not.toBe(h);
  });
});

const entry = (mode: string, name: string, oid = '1'.repeat(40)): RawTreeEntry => ({ mode, name: utf8.encode(name), oid });
const treeOf = (entries: RawTreeEntry[]) => ({ entries });

describe('tree rules (design section 6)', () => {
  const limits = { maxDepth: 16, maxEntries: 1000 };
  const walk = (entries: Record<string, RawTreeEntry[]>, subdir = '') => {
    const trees = new Map(Object.entries(entries).map(([k, v]) => [k, treeOf(v)]));
    return walkSeedFolder(trees, 'root', subdir, limits);
  };
  const refused = (r: ReturnType<typeof walk>): string => (r.ok ? 'ok' : r.fault.kind);

  it('walks files and folders, with modes', () => {
    const r = walk({ root: [entry('100644', 'tomato.toml'), entry('40000', 'src', 'src'), entry('40000', 'builds', 'b')], src: [entry('100755', 'x.tom')], b: [entry('100644', 'out')] });
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.files.map((f) => [f.path, f.executable, f.inBuilds]).sort()).toEqual([['builds/out', false, true], ['src/x.tom', true, false], ['tomato.toml', false, false]].sort());
  });
  it('refuses a symlink, a submodule and an odd mode', () => {
    expect(refused(walk({ root: [entry('120000', 'link')] }))).toBe('bad_tree');
    expect(refused(walk({ root: [entry('160000', 'sub')] }))).toBe('bad_tree');
    expect(refused(walk({ root: [entry('100664', 'odd')] }))).toBe('bad_tree');
    expect(refused(walk({ root: [entry('40000', 'd', 'd')], d: [entry('120000', 'deep-link')] }))).toBe('bad_tree');
  });
  it('refuses `..`, `.`, `.git` in any case, a backslash, a control character, bad UTF-8, an empty name', () => {
    for (const name of ['..', '.', '.git', '.GIT', '.Git', 'a\\b', 'a\nb', 'a\u0007b', 'a\u007fb']) {
      expect(refused(walk({ root: [entry('100644', name)] })), JSON.stringify(name)).toBe('bad_tree');
    }
    expect(refused(walk({ root: [{ mode: '100644', name: Uint8Array.of(0xff, 0xfe), oid: '1'.repeat(40) }] }))).toBe('bad_tree');
    expect(refused(walk({ root: [{ mode: '100644', name: new Uint8Array(0), oid: '1'.repeat(40) }] }))).toBe('bad_tree');
    expect(refused(walk({ root: [entry('40000', '.git', 'd')], d: [entry('100644', 'x')] }))).toBe('bad_tree');
    expect(refused(walk({ root: [entry('100644', 'x'.repeat(300))] }))).toBe('bad_tree');
  });
  it('refuses two paths equal when case is folded (not inside a top-level builds/), and two entries of one name', () => {
    expect(refused(walk({ root: [entry('100644', 'README.md'), entry('100644', 'readme.md')] }))).toBe('bad_tree');
    expect(refused(walk({ root: [entry('40000', 'A', 'a'), entry('40000', 'a', 'b')], a: [entry('100644', 'x')], b: [entry('100644', 'X')] }))).toBe('bad_tree');
    expect(refused(walk({ root: [entry('100644', 'a'), entry('100644', 'a')] }))).toBe('bad_tree');
    // different folders with different files are no clash; builds/ is not checked
    expect(refused(walk({ root: [entry('40000', 'A', 'a'), entry('40000', 'a', 'b')], a: [entry('100644', 'x')], b: [entry('100644', 'y')] }))).toBe('ok');
    expect(refused(walk({ root: [entry('40000', 'builds', 'b')], b: [entry('100644', 'Out'), entry('100644', 'out')] }))).toBe('ok');
  });
  it('a seed in a folder of the repository reads that folder, and nothing outside it is looked at', () => {
    const tree = { root: [entry('120000', 'link-outside'), entry('40000', 'seeds', 's')], s: [entry('40000', 'thing', 't')], t: [entry('100644', 'tomato.toml')] };
    const r = walk(tree, 'seeds/thing');
    expect(r).toMatchObject({ ok: true });
    if (r.ok) expect(r.files.map((f) => f.path)).toEqual(['tomato.toml']);
    expect(refused(walk(tree, 'seeds/other'))).toBe('not_a_seed');
    expect(refused(walk({ root: [entry('100644', 'seeds')] }, 'seeds'))).toBe('bad_tree');
  });
  it('a tree the host did not send is `incomplete`; a malformed one is bad_tree; read caps are `too_large`', () => {
    expect(refused(walk({ root: [entry('40000', 'd', 'missing')] }))).toBe('incomplete');
    expect(refused(walkSeedFolder(new Map([['root', null]]), 'root', '', limits))).toBe('bad_tree');
    expect(refused(walkSeedFolder(new Map([['root', treeOf([entry('100644', 'a'), entry('100644', 'b'), entry('100644', 'c')])]]), 'root', '', { maxDepth: 16, maxEntries: 2 }))).toBe('too_large');
    const deep: Record<string, RawTreeEntry[]> = { root: [entry('40000', 'd', 'n1')] };
    for (let i = 1; i < 20; i++) deep[`n${i}`] = [entry('40000', 'd', `n${i + 1}`)];
    deep.n20 = [entry('100644', 'f')];
    expect(refused(walk(deep))).toBe('too_large');
  });
  it('a tree that shares one subtree many times cannot make the walk explode: the visited entries are capped', () => {
    // T0 has two entries naming T1, T1 two naming T2, ... : 2^16 paths from 17 tiny trees
    const t: Record<string, RawTreeEntry[]> = {};
    for (let i = 0; i < 16; i++) t[i === 0 ? 'root' : `t${i}`] = [entry('40000', 'a', `t${i + 1}`), entry('40000', 'b', `t${i + 1}`)];
    t.t16 = [entry('100644', 'leaf')];
    const t0 = performance.now();
    expect(refused(walkSeedFolder(new Map(Object.entries(t).map(([k, v]) => [k, treeOf(v)])), 'root', '', { maxDepth: 20, maxEntries: 5000 }))).toBe('too_large');
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe('git objects', () => {
  it('parses a tree, a commit (the author DATE only) and a tag (the message only)', async () => {
    const repo = new MemRepo();
    const blob = await repo.blob('x');
    const tree = await repo.tree([{ mode: '100644', name: 'a.txt', oid: blob }, { mode: '40000', name: 'dir', oid: await repo.tree([{ mode: '100755', name: 'run', oid: blob }]) }]);
    const t = parseTree((repo.objects.get(tree) as { data: Uint8Array }).data, 'sha1');
    expect(t.entries.map((e) => [e.mode, new TextDecoder().decode(e.name), e.oid.length])).toEqual([['100644', 'a.txt', 40], ['40000', 'dir', 40]]);
    const commit = await repo.commit({ tree, date: 1_733_000_000, author: 'Ada Lovelace <ada@example.invalid>', message: 'secret commit message' });
    expect(parseCommit((repo.objects.get(commit) as { data: Uint8Array }).data, 'sha1')).toEqual({ treeOid: tree, authorDate: 1_733_000_000 });
    const tag = await repo.tag({ object: commit, name: 'v1.0.0', message: 'notes\n', tagger: 'Grace Hopper <grace@example.invalid>' });
    const parsed = parseTagObject((repo.objects.get(tag) as { data: Uint8Array }).data, 'sha1');
    expect(parsed).toEqual({ targetOid: commit, targetType: 'commit', message: 'notes\n' });
    expect(JSON.stringify(parsed)).not.toContain('Hopper');
  });
  it('refuses a malformed tree or commit', () => {
    expect(() => parseTree(utf8.encode('100644 name'), 'sha1')).toThrow();
    expect(() => parseTree(utf8.encode('10x644 name\0' + 'a'.repeat(20)), 'sha1')).toThrow();
    expect(() => parseTree(utf8.encode('100644 a/b\0' + 'a'.repeat(20)), 'sha1')).toThrow();
    expect(() => parseTree(utf8.encode('0100644 name\0' + 'a'.repeat(20)), 'sha1')).toThrow();
    expect(() => parseCommit(utf8.encode('author x 1 +0000\n\nm'), 'sha1')).toThrow();
    expect(() => parseCommit(utf8.encode(`tree ${'a'.repeat(40)}\n\nm`), 'sha1')).toThrow();
  });
});

const LIM: ManifestLimits = { maxBytes: 65_536, descriptionMaxChars: 500, licenseMaxChars: 100, stringMaxChars: 256, depsMax: 100, modulesMax: 200, targetsMax: 8, acceptTargets: false };
const CTX = { seedName: 'dave/thing', tagVersion: '1.2.0', paths: new Set(['tomato.toml', 'src/thing.tom', 'src/thing_extra.tom']) };
const GOOD = '[seed]\nname = "dave/thing"\nversion = "1.2.0"\ntomato = "1.0"\ndescription = "A thing"\nlicense = "MIT"\n';
const check = (toml: string, ctx = CTX, lim = LIM) => checkManifest(utf8.encode(toml), ctx, lim);
const why = (toml: string, ctx = CTX, lim = LIM): string => {
  const r = check(toml, ctx, lim);
  return r.ok ? 'ok' : r.reason;
};

describe('tomato.toml (4.3)', () => {
  it('reads a good manifest: modules from src/, requirements sorted by name key', () => {
    const r = check(`${GOOD}\n[seeds]\n"other/str-util" = "0.4.1"\n"acme/json5" = "1.0.0-rc.1"\n\n[test-seeds]\n"other/fixtures" = "1.0.0"\n`);
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    expect(r.manifest).toMatchObject({ name: 'dave/thing', version: '1.2.0', tomatoMin: '1.0', description: 'A thing', license: 'MIT', modules: ['thing', 'thing_extra'], targets: null });
    expect(r.manifest.requires.map((x) => [x.name, x.key, x.min])).toEqual([['acme/json5', 'acme/json5', '1.0.0-rc.1'], ['other/str-util', 'other/str_util', '0.4.1']]);
    expect(r.manifest.requiresTest.map((x) => x.name)).toEqual(['other/fixtures']);
  });
  it('another seed or another version: the matching codes', () => {
    expect(why(GOOD.replace('dave/thing', 'dave/other'))).toBe('manifest_name_mismatch');
    expect(why(GOOD.replace('1.2.0', '1.2.1'))).toBe('manifest_version_mismatch');
  });
  it('a missing [seed] is not_a_seed; a [project] table too; both is invalid', () => {
    expect(why('[build]\nmode = "debug"\n')).toBe('not_a_seed');
    expect(why('[project]\nname = "p"\nversion = "1.0.0"\ntomato = "1.0"\n')).toBe('not_a_seed');
    expect(why(`${GOOD}\n[project]\nname = "p"\nversion = "1.0.0"\ntomato = "1.0"\n`)).toBe('manifest_invalid');
    expect(why('')).toBe('not_a_seed');
  });
  it('a git or path dependency in [seeds] or [test-seeds] is unregistered_dependency', () => {
    expect(why(`${GOOD}\n[seeds]\n"a/b" = { git = "https://example.com/a/b.git", rev = "${'a'.repeat(40)}" }\n`)).toBe('unregistered_dependency');
    expect(why(`${GOOD}\n[seeds]\n"a/b" = { path = "../b" }\n`)).toBe('unregistered_dependency');
    expect(why(`${GOOD}\n[test-seeds]\n"a/b" = { path = "../b" }\n`)).toBe('unregistered_dependency');
  });
  it('bad shapes: invalid TOML, unknown tables and keys, wrong types, bad versions, bad names', () => {
    for (const toml of ['[seed', 'name = ', `${GOOD}\n[sedes]\nx = 1\n`, `${GOOD}colour = "red"\n`, `${GOOD}\n[limits]\nx = 1\n`, GOOD.replace('"1.2.0"', '1.2'), GOOD.replace('tomato = "1.0"', 'tomato = "one"'), GOOD.replace('"A thing"', '5'), `${GOOD}\n[seeds]\n"nobody" = "1.0.0"\n`, `${GOOD}\n[seeds]\n"a/b" = "1.0"\n`, `${GOOD}\n[seeds]\n"a/b" = 3\n`, `${GOOD}\n[seeds.test]\n"a/b" = "1.0.0"\n`, `${GOOD}\n[seeds]\n"Dave/b" = "1.0.0"\n`, `${GOOD}\n[build]\n`.replace('[build]', 'build = 3')]) {
      expect(why(toml), toml).toBe('manifest_invalid');
    }
  });
  it('limits: size, long strings, too many dependencies, modules and targets', () => {
    expect(why(GOOD + '#'.repeat(70_000))).toBe('manifest_too_large');
    expect(why(GOOD.replace('A thing', 'x'.repeat(501)))).toBe('manifest_field_too_long');
    expect(why(GOOD.replace('MIT', 'x'.repeat(101)))).toBe('manifest_field_too_long');
    expect(why(`${GOOD}\n[seeds]\n"a/${'b'.repeat(60)}" = "1.0.0"\n`, CTX, { ...LIM, stringMaxChars: 20 })).toBe('manifest_field_too_long');
    const deps = Array.from({ length: 101 }, (_, i) => `"ab/d${i}" = "1.0.0"`).join('\n');
    expect(why(`${GOOD}\n[seeds]\n${deps}\n`)).toBe('too_many_dependencies');
    expect(why(`${GOOD}\n[test-seeds]\n${deps}\n`)).toBe('too_many_dependencies');
    expect(why(`${GOOD}\n[seeds]\n${deps.split('\n').slice(0, 100).join('\n')}\n`)).toBe('ok');
    const paths = new Set(['tomato.toml', ...Array.from({ length: 201 }, (_, i) => `src/thing_${i}.tom`)]);
    expect(why(GOOD, { ...CTX, paths })).toBe('too_many_modules');
    expect(why(`${GOOD.replace('[seed]', '[seed]\nmodules = ["thing"]')}`.replace('modules = ["thing"]', `modules = [${Array.from({ length: 201 }, (_, i) => `"thing_${i}"`).join(', ')}]`))).toBe('too_many_modules');
    expect(why(GOOD.replace('[seed]', '[seed]\ntargets = ["native"]'), CTX, { ...LIM, acceptTargets: true })).toBe('ok');
    expect(why(GOOD.replace('[seed]', '[seed]\ntargets = ["native"]'))).toBe('manifest_invalid'); // the compiler's reader refuses the key today
    expect(why(GOOD.replace('[seed]', `[seed]\ntargets = [${Array.from({ length: 9 }, () => '"wasm"').join(', ')}]`), CTX, { ...LIM, acceptTargets: true, targetsMax: 8 })).toBe('too_many_targets');
  });
  it('modules: each is STEM or STEM_*, has its file, is no std name; none at all is refused', () => {
    expect(why(GOOD.replace('[seed]', '[seed]\nmodules = ["thing", "thing_extra"]'))).toBe('ok');
    expect(why(GOOD.replace('[seed]', '[seed]\nmodules = ["other"]'))).toBe('bad_modules');
    expect(why(GOOD.replace('[seed]', '[seed]\nmodules = ["thing_missing"]'))).toBe('bad_modules');
    expect(why(GOOD, { ...CTX, paths: new Set(['tomato.toml']) })).toBe('bad_modules');
    expect(why(GOOD, { ...CTX, paths: new Set(['tomato.toml', 'src/other.tom']) })).toBe('bad_modules');
    expect(why(GOOD.replaceAll('dave/thing', 'dave/json'), { seedName: 'dave/json', tagVersion: '1.2.0', paths: new Set(['src/json.tom']) })).toBe('bad_modules');
  });
  it('bytes that are not text: not_text', () => {
    expect(checkManifest(Uint8Array.of(0xff, 0xfe, 0x41), CTX, LIM)).toMatchObject({ ok: false, reason: 'not_text' });
    expect(checkManifest(utf8.encode(`${GOOD}\u0000`), CTX, LIM)).toMatchObject({ ok: false, reason: 'not_text' });
  });
  it('hostile TOML never throws: deep nesting, huge numbers, repeated keys', () => {
    for (const toml of [`${GOOD}x = ${'['.repeat(5000)}${']'.repeat(5000)}\n`, `${GOOD}x = ${'{ a = '.repeat(2000)}1${' }'.repeat(2000)}\n`, `${GOOD}n = ${'9'.repeat(5000)}\n`, `${GOOD}[seed]\n`, '[a.b.c.d.e.f.g]\n'.repeat(50)]) {
      expect(() => check(toml), toml.slice(0, 40)).not.toThrow();
    }
  });
});

describe('page text and release notes (28.2)', () => {
  it('a text file is used, a file that is not text is not, and a long one is cut on a character boundary and says so', async () => {
    expect(usableText(utf8.encode('hello'))).toBe('hello');
    expect(usableText(Uint8Array.of(0xff, 0xfe))).toBeNull();
    expect(usableText(utf8.encode('a\u0000b'))).toBeNull();
    expect(await buildPageText('SEED.md', Uint8Array.of(0xc3, 0x28), 100)).toBeNull();
    const small = await buildPageText('README.md', utf8.encode('# Hi\n'), 100);
    expect(small).toMatchObject({ source: 'README.md', size: 5, truncated: false });
    const big = await buildPageText('SEED.md', utf8.encode('é'.repeat(100_000)), 65_536);
    expect(big?.truncated).toBe(true);
    expect(big?.size).toBeLessThanOrEqual(65_536);
    expect(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(big?.text)).toMatch(/^é+$/);
    expect(big?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cutUtf8('abc', 10)).toEqual({ text: 'abc', cut: false });
  });
  it('an address is replaced by [address removed]; a version `owner/name@1.2.0` and a handle are not', () => {
    expect(removeAddresses('ask ada@example.com or a.b+c@sub.example.co.uk now')).toBe('ask [address removed] or [address removed] now');
    expect(removeAddresses('see dave/thing@1.2.0 and @dave and a@b')).toBe('see dave/thing@1.2.0 and @dave and a@b');
    expect(removeAddresses('x@y.z')).toBe('x@y.z');
    expect(removeAddresses('@'.repeat(5000)).length).toBe(5000);
    expect(removeAddresses('a'.repeat(20_000) + '@')).toHaveLength(20_001);
  });
  it('notes: a PGP block is cut, addresses are removed, the size is capped, nothing of a tagger remains', () => {
    const msg = 'Release 1.2.0\n\n* fixes the thing (thanks ada@example.com)\n\n-----BEGIN PGP SIGNATURE-----\n\niQEzBAABCAAdFiEE\n-----END PGP SIGNATURE-----\n';
    const n = cleanNotes(msg, 4096);
    expect(n).toBe('Release 1.2.0\n\n* fixes the thing (thanks [address removed])');
    expect(cleanNotes('x'.repeat(10_000), 4096)).toHaveLength(4096);
    expect(cleanNotes('é'.repeat(10_000), 4096)).toMatch(/^é+$/);
    expect(cleanNotes('-----BEGIN SSH SIGNATURE-----\nabc', 100)).toBe('');
  });
  it('the CHANGELOG section of a version: `## 1.2.0`, `## [1.2.0]`, `## v1.2.0 - date`; not 1.2.0-pre.1; to the next ## heading', () => {
    const log = '# Changelog\n\n## [1.3.0] - 2026-02-01\nnewer\n\n## [1.2.0] - 2026-01-01\n- fixed a\n- fixed b\n\n## 1.2.0-pre.1\npre\n\n## 1.1.0\nold\n';
    expect(changelogSection(log, '1.2.0')).toBe('- fixed a\n- fixed b\n');
    expect(changelogSection(log, '1.1.0')).toBe('old\n');
    expect(changelogSection(log, '1.2.0-pre.1')).toBe('pre\n');
    expect(changelogSection('## v2.0.0\nbig\n', '2.0.0')).toBe('big\n');
    expect(changelogSection('## 2.0.0\nbig\n', '2.1.0')).toBeNull();
    expect(changelogSection('## 12.0.0\nbig\n', '2.0.0')).toBeNull();
  });
});
