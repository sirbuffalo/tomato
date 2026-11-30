import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { hex, utf8 } from '../../../src/crypto/bytes';
import { decodeBase64, LOG_ORIGIN } from '../../../src/log/checkpoint';
import { decodeHash, emptyRoot } from '../../../src/log/merkle';
import { writeTiles } from '../../../src/log/tiles';
import { generate } from '../../../src/registry/generate';
import { encodeHead, readPublication, type Snapshot } from '../../../src/registry/publication';
import { registrySigner } from '../../../src/registry/sign';
import { tar } from '../../../src/registry/tree';
import { appendLog, buildLeaf } from '../../../src/translog';
import { fakeDeps } from '../../fakes/deps';
import { NodeD1 } from '../tools/d1sqlite';
import { TestIndexBucket } from '../tools/index-bucket';

const SERVICE = resolve(import.meta.dirname, '../../..');
const MIGRATIONS = join(SERVICE, 'migrations');
const NOW = 1_800_000_000;
const digest = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function command(file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): string {
  const result = spawnSync(file, args, { ...options, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${file} ${args[0]} failed: ${result.stderr || result.stdout || result.error?.message}`);
  return result.stdout.trim();
}

function write(root: string, path: string, bytes: string | Uint8Array): void {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

function exportBucket(root: string, bucket: TestIndexBucket): void {
  for (const [key, row] of bucket.objects) {
    write(root, key, row.data);
    if (row.customMetadata?.signature) write(root, key + '.sig', row.customMetadata.signature);
    if (key.startsWith('heads/') && row.customMetadata?.checkpoint) {
      write(root, key.replace(/\.toml$/, '.checkpoint'), row.customMetadata.checkpoint);
    }
  }
}

describe('generated registry interop', () => {
  it('round trips through OpenSSH and Tomato, restores identical bytes, and mirrors serials without refetching stable shards', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'tomato-stage4-interop-'));
    try {
      const registry = join(scratch, 'registry');
      const project = join(scratch, 'project');
      const seed = join(scratch, 'seed');
      const home = join(scratch, 'tomato-home');
      const mirror = join(scratch, 'mirror');
      const signing = join(scratch, 'signing');
      const rotation = join(scratch, 'rotation');
      const pub = join(signing, 'signing.pub');
      const env = { ...process.env, TOMATO_HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' };
      const git = (where: string, ...args: string[]): string => command('git', ['-C', where, ...args], { env });
      const tomato = (...args: string[]): string => command('tomato', args, { cwd: project, env });
      const keygen = join(SERVICE, 'tools/keygen');
      command(keygen, [signing], { env });
      command(keygen, [rotation], { env });
      const testKey = readFileSync(join(signing, 'signing.pkcs8.b64'), 'utf8').trim();
      const nextTestKey = readFileSync(join(rotation, 'signing.pkcs8.b64'), 'utf8').trim();
      const keyLine = readFileSync(pub, 'utf8').trim();
      expect(command('ssh-keygen', ['-lf', pub], { env })).toContain('SHA256:');

      write(project, 'tomato.toml', '[project]\nname = "registry_interop"\nversion = "1.0.0"\ntomato = "0.51"\n');
      write(seed, 'tomato.toml', '[seed]\nname = "dave/thing"\nversion = "1.0.0"\ntomato = "0.51"\nmodules = ["thing"]\n');
      write(seed, 'src/thing.tom', 'export def value() -> int:\n    return 42\n');
      const rawHash = tomato('seed', 'hash', seed).match(/[0-9a-f]{64}/)?.[0];
      expect(rawHash).toMatch(/^[0-9a-f]{64}$/);
      git(seed, 'init', '-q');
      const insideRepo = spawnSync(keygen, [join(seed, 'signing')], { env, encoding: 'utf8' });
      expect(insideRepo.status).toBe(2);
      expect(insideRepo.stderr).toContain('outside git repositories');
      git(seed, 'add', '.');
      git(seed, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'Fixture');
      const commit = git(seed, 'rev-parse', 'HEAD');
      const tree = 'git-sha1:' + git(seed, 'rev-parse', 'HEAD^{tree}');
      const hash = 'sha256:' + rawHash;

      const sql = new NodeD1(MIGRATIONS);
      const db = sql.asD1();
      await db.prepare("INSERT INTO accounts (id, username, skeleton, email, email_hash, created_at, pin) VALUES (1, 'dave', 'dave', ?, ?, ?, 'pin-1')")
        .bind('private@example.invalid', 'a'.repeat(64), NOW).run();
      await db.prepare("INSERT INTO seeds (id, owner_id, name, name_key, git_url, read_url, status, created_at, first_listed_at, health, unreachable_since) VALUES (1, 1, 'thing', 'thing', ?, 'https://fixture.example/thing.git', 'active', ?, ?, 'unreachable', ?)")
        .bind('file://' + seed, NOW, NOW, NOW).run();
      await db.prepare("INSERT INTO tags (id, seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at, state, moved_seen_at) VALUES (1, 1, 'v1.0.0', '1.0.0', ?, ?, ?, ?, 'recorded', ?)")
        .bind(commit, commit, NOW, NOW, NOW).run();
      await db.batch([
        db.prepare(`INSERT INTO versions (seed_id, version, is_pre, tag_id, commit_oid, tree_oid, content_hash, tomato_min, modules, requires, published_at, listed_at)
          VALUES (1, '1.0.0', 0, 1, ?, ?, ?, '0.51', '["thing"]', '{}', ?, ?)`).bind(commit, tree, hash, NOW, NOW),
        db.prepare('UPDATE index_state SET dirty = 1'),
      ]);
      const event = { kind: 'version', seed: 'dave/thing', version: '1.0.0', commit, tree, hash, at: NOW } as const;
      await appendLog(db, [{ seedId: 1, event }]);
      const logLines = [buildLeaf(event), ...Array.from({ length: 99 }, (_, i) => `v1 fixture ${i}\n`)];
      for (const [index, leaf] of logLines.entries()) {
        if (index === 0) continue;
        const hash = digest(Buffer.concat([Buffer.of(0), Buffer.from(leaf)]));
        await db.prepare("INSERT INTO log_entries (idx, kind, seed_id, leaf, leaf_hash, at) VALUES (?, 'version', 1, ?, ?, ?)")
          .bind(index, leaf, hash, NOW).run();
      }

      const dump = join(scratch, 'fixture.sqlite');
      sql.sqlite.prepare('VACUUM INTO ?').run(dump);
      const f = fakeDeps();
      f.clock.setSeconds(NOW);
      const bucket = new TestIndexBucket();
      const keys = { INDEX_SIGNING_KEY: testKey, INDEX_SIGNING_KEY_NEXT: nextTestKey };
      const publicationEnv = { DB: db, INDEX: bucket.asR2(), ...keys };
      expect(await generate(publicationEnv, f.deps)).toBe('published');
      const first = (await readPublication(bucket.asR2(), 'head.toml'))!;
      const restored = new NodeD1(MIGRATIONS, dump);
      const alternate = new TestIndexBucket();
      expect(await generate({ DB: restored.asD1(), INDEX: alternate.asR2(), ...keys }, f.deps)).toBe('published');
      expect([...alternate.objects].map(([path, object]) => [path, object.data, object.customMetadata]))
        .toEqual([...bucket.objects].map(([path, object]) => [path, object.data, object.customMetadata]));
      restored.sqlite.close();

      exportBucket(registry, bucket);
      const signers = join(scratch, 'allowed-signers');
      writeFileSync(signers, `tomato ${keyLine}\n`);
      const verifyArgs = ['-Y', 'verify', '-f', signers, '-I', 'tomato', '-n', 'tomato-seeds-index-v1', '-s', join(registry, 'head.toml.sig')];
      expect(execFileSync('ssh-keygen', verifyArgs, { input: first.head, encoding: 'utf8' })).toContain('Good');
      expect(spawnSync('ssh-keygen', verifyArgs, { input: 'F' + first.head.slice(1) }).status).not.toBe(0);

      const [body, signatures] = first.checkpoint.split('\n\n');
      const notes = signatures!.trimEnd().split('\n');
      expect(notes).toHaveLength(2);
      expect(body!.split('\n')).toEqual([LOG_ORIGIN, '100', Buffer.from(first.snapshot.log.root, 'hex').toString('base64')]);
      for (const [index, file] of [pub, join(rotation, 'signing.pub')].entries()) {
        const publicBlob = Buffer.from(readFileSync(file, 'utf8').split(' ')[1]!, 'base64');
        const raw = publicBlob.subarray(19);
        const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
        const signature = decodeBase64(notes[index]!.split(' ')[2]!);
        const id = digest(Buffer.concat([Buffer.from(LOG_ORIGIN + '\n'), Buffer.of(1), raw])).slice(0, 8);
        expect(hex(signature.slice(0, 4))).toBe(id);
        expect(verify(null, Buffer.from(body + '\n'), publicKey, signature.slice(4))).toBe(true);
      }

      expect(tomato('seed', 'registry', 'add', 'test', registry, '--key', keyLine)).toContain('serial 1');
      expect(tomato('seed', 'registry', 'update', 'test')).toContain('serial 1');
      expect(tomato('seed', 'registry', 'list')).toContain('test');
      tomato('seed', 'add', 'dave/thing');
      expect(readFileSync(join(project, 'tomato.lock'), 'utf8')).toContain(commit);
      tomato('seed', 'install');
      tomato('seed', 'verify');

      mkdirSync(mirror);
      git(mirror, 'init', '-q');
      const witness = join(scratch, 'witness-test-key');
      command('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', witness], { env });
      git(mirror, 'config', 'user.name', 'Test witness');
      git(mirror, 'config', 'user.email', 'witness@example.invalid');
      git(mirror, 'config', 'gpg.format', 'ssh');
      git(mirror, 'config', 'user.signingkey', witness);
      const mirrorTool = join(SERVICE, 'tools/mirror');
      command(mirrorTool, [registry, mirror, pub], { env });
      expect(git(mirror, 'rev-list', '--count', 'HEAD')).toBe('1');

      await db.prepare("UPDATE accounts SET pin = 'pin-2' WHERE id = 1").run();
      await db.prepare('UPDATE index_state SET dirty = 1').run();
      f.clock.advanceSeconds(60);
      expect(await generate(publicationEnv, f.deps)).toBe('published');
      const second = (await readPublication(bucket.asR2(), 'head.toml'))!;
      expect(second.snapshot.pieces.filter((piece, i) => piece.sha256 !== first.snapshot.pieces[i]?.sha256)).toHaveLength(1);
      exportBucket(registry, bucket);
      expect(tomato('seed', 'registry', 'update', 'test')).toContain('serial 1 -> 2');
      for (const piece of second.snapshot.pieces) {
        if (first.snapshot.pieces.some((old) => old.path === piece.path)) rmSync(join(registry, piece.path), { force: true });
      }
      command(mirrorTool, [registry, mirror, pub], { env });
      command(mirrorTool, [registry, mirror, pub], { env });
      expect(git(mirror, 'rev-list', '--count', 'HEAD')).toBe('2');

      const signer = await registrySigner(keys);
      const extra = tar([{ path: 'unknown.toml', content: utf8('future = true\n') }], 10_000);
      const extraHash = digest(extra);
      const extraPath = `pieces/${extraHash}.tar`;
      const snapshot: Snapshot = { ...second.snapshot, serial: 3, previous: second.hash,
        pieces: [...second.snapshot.pieces, { shard: 'ff', path: extraPath, sha256: extraHash, size: extra.length }] };
      exportBucket(registry, bucket);
      write(registry, extraPath, extra);
      const future = encodeHead(snapshot).replace('format = 1\n', 'format = 1\nfuture = 1\n');
      write(registry, 'head.toml', future);
      write(registry, 'head.toml.sig', await signer.signHead(utf8(future)));
      expect(tomato('seed', 'registry', 'update', 'test')).toContain('serial 2 -> 3');
      expect(readFileSync(join(home, 'seeds/index/test/tree/unknown.toml'), 'utf8')).toBe('future = true\n');

      // Generate correctly signed alternatives with an edited prefix or a shorter log.
      // The mirror already holds serial 2, so each candidate must fail without a third commit.
      const rewritten = [...logLines, ...Array.from({ length: 20 }, (_, i) => `v1 new ${i}\n`)];
      rewritten[60] = 'v1 fixture rewritten\n';
      const forked = [...logLines];
      forked[60] = 'v1 fixture fork\n';
      for (const lines of [rewritten, forked, logLines.slice(0, -1)]) {
        const alternateLog = await writeTiles((async function* () { yield* lines.map(utf8); })(),
          { size: 0, root: emptyRoot }, async (path, data) => write(registry, path, data));
        const bad = encodeHead({ ...second.snapshot, serial: 3, previous: second.hash, log: { origin: LOG_ORIGIN, ...alternateLog } });
        write(registry, 'head.toml', bad);
        write(registry, 'head.toml.sig', await signer.signHead(utf8(bad)));
        write(registry, 'log/checkpoint', await signer.signCheckpoint(LOG_ORIGIN, alternateLog.size, decodeHash(alternateLog.root)));
        const refused = spawnSync(mirrorTool, [registry, mirror, pub], { env, encoding: 'utf8' });
        expect(refused.status).toBe(1);
        expect(refused.stderr).toMatch(/rewritten|smaller/);
        expect(git(mirror, 'rev-list', '--count', 'HEAD')).toBe('2');
      }
      // The witness's SSH signature is actually present on both commits.
      expect(git(mirror, 'cat-file', 'commit', 'HEAD')).toContain('gpgsig');
      expect(git(mirror, 'cat-file', 'commit', 'HEAD^')).toContain('gpgsig');
      sql.sqlite.close();
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
