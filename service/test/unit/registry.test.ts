import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { parse } from 'smol-toml';
import { beforeEach, describe, expect, it } from 'vitest';
import { handleFetch } from '../../src/app';
import { hex, utf8 } from '../../src/crypto/bytes';
import { base64, decodeBase64, LOG_ORIGIN } from '../../src/log/checkpoint';
import { decodeHash, hashLeaf, verifyInclusion } from '../../src/log/merkle';
import { bundleLeaves, checkPrefix, restoreTail } from '../../src/log/restore';
import { runJob } from '../../src/jobs/consumer';
import { requestGenerate } from '../../src/poll/generate';
import { generate } from '../../src/registry/generate';
import { readPublication } from '../../src/registry/publication';
import { memorySettings } from '../../src/settings';
import { fakeDeps } from '../fakes/deps';
import { addAccount, addSeed, addTag, one, run, T0 } from './db-helpers';

async function testEnv() {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
  const testKey = base64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey) as ArrayBuffer));
  return { bindings: { ...env, ENVIRONMENT: 'test', INDEX_SIGNING_KEY: testKey, IP_HMAC_KEY: 'test-only-key-for-ip-hashing-used-by-fixtures' }, pair };
}

const dirty = () => run('UPDATE index_state SET dirty = 1');
async function testFetch(bindings: Awaited<ReturnType<typeof testEnv>>['bindings'], f: ReturnType<typeof fakeDeps>, path: string, headers?: HeadersInit) {
  const ctx = createExecutionContext();
  const response = await handleFetch(new Request(`https://index.test/index/${path}`, headers ? { headers } : {}), bindings, f.deps, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

describe('signed registry publication', () => {
  beforeEach(async () => {
    const { objects } = await env.INDEX.list();
    if (objects.length > 0) await env.INDEX.delete(objects.map(({ key }) => key));
    await env.DB.batch([
      env.DB.prepare('DROP TRIGGER log_entries_no_delete'),
      env.DB.prepare('DROP TRIGGER log_heads_no_delete'),
      env.DB.prepare('DELETE FROM log_entries'),
      env.DB.prepare('DELETE FROM log_heads'),
      env.DB.prepare('DELETE FROM index_pieces'),
      env.DB.prepare('DELETE FROM rate_counters'),
      env.DB.prepare('DELETE FROM index_state'),
      env.DB.prepare('INSERT INTO index_state (id) VALUES (1)'),
      env.DB.prepare("CREATE TRIGGER log_entries_no_delete BEFORE DELETE ON log_entries BEGIN SELECT RAISE(ABORT, 'immutable:log_entries'); END"),
      env.DB.prepare("CREATE TRIGGER log_heads_no_delete BEFORE DELETE ON log_heads BEGIN SELECT RAISE(ABORT, 'immutable:log_heads'); END"),
    ]);
  });
  it('writes the head last, survives a spent lease and publishes monotonically', async () => {
    const { bindings } = await testEnv();
    const f = fakeDeps(memorySettings({ index_keep_serials: 2 }));
    await dirty();
    expect((await Promise.all([generate(bindings, f.deps), generate(bindings, f.deps)])).sort()).toEqual(['idle', 'published']);
    const first = await readPublication(env.INDEX, 'head.toml');
    expect(first?.snapshot.serial).toBe(1);
    f.clock.advanceSeconds(60);
    await dirty();
    await run('UPDATE index_state SET lease_until = ?, dirty = 0', f.clock.nowSeconds() - 1);
    expect(await requestGenerate(f.deps, env.DB)).toBe(true);
    const original = bindings.INDEX;
    const killed = new Proxy(original, {
      get(target, key, receiver) {
        if (key === 'put') {
          return async (...args: Parameters<R2Bucket['put']>) => {
            if (args[0] === 'log/checkpoint') throw new Error('simulated stop after pieces');
            return target.put(...args);
          };
        }
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(generate({ ...bindings, INDEX: killed }, f.deps)).rejects.toThrow('simulated stop');
    expect((await readPublication(env.INDEX, 'head.toml'))?.head).toBe(first?.head);
    expect(await runJob({ kind: 'generate' }, bindings, f.deps)).toBe('published');
    const next = await readPublication(env.INDEX, 'head.toml');
    expect(next?.snapshot.serial).toBe(2);
    expect(next?.snapshot.previous).toBe(first?.hash);
    await dirty();
    f.clock.advanceSeconds(59);
    expect(await generate(bindings, f.deps)).toBe('idle');
    expect((await readPublication(env.INDEX, 'head.toml'))?.head).toBe(next?.head);

    f.clock.advanceSeconds(1);
    // Drop the D1 bookkeeping batch after publishing the R2 head.
    let batches = 0;
    const interrupted = new Proxy(bindings.DB, {
      get(target, key, receiver) {
        if (key === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            if (++batches === 2) throw new Error('simulated stop after head');
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    await expect(generate({ ...bindings, DB: interrupted }, f.deps)).rejects.toThrow('simulated stop after head');
    const third = (await readPublication(env.INDEX, 'head.toml'))!;
    expect(third.snapshot.serial).toBe(3);
    expect(await one('SELECT serial FROM index_state')).toEqual({ serial: 2 });
    expect(await generate(bindings, f.deps)).toBe('reconciled');
    expect((await readPublication(env.INDEX, 'head.toml'))?.head).toBe(third.head);
    expect(await env.INDEX.get('heads/1.toml')).toBeNull();
    expect(await one('SELECT COUNT(DISTINCT serial) AS n FROM index_pieces')).toEqual({ n: 2 });
  }, 60_000);

  it('publishes a single serial for a thousand generation requests within one minute', async () => {
    const { bindings } = await testEnv();
    const f = fakeDeps();
    const start = f.clock.nowSeconds();
    for (let batch = 0; batch < 40; batch++) {
      f.clock.setSeconds(start + batch);
      if (batch === 20) expect(await runJob({ kind: 'generate' }, bindings, f.deps)).toBe('published');
      await dirty();
      await Promise.all(Array.from({ length: 25 }, () => requestGenerate(f.deps, env.DB)));
    }
    f.clock.setSeconds(start + 59);
    expect(await runJob({ kind: 'generate' }, bindings, f.deps)).toBe('idle');
    expect(await one('SELECT serial, dirty FROM index_state')).toEqual({ serial: 1, dirty: 1 });
    expect(f.jobs.history.map(({ delaySeconds }) => delaySeconds)).toEqual([20, 60]);
  }, 120_000);

  it('has reproducible pieces, publishes only the changed shard and excludes private fields', async () => {
    const { bindings, pair } = await testEnv();
    const f = fakeDeps();
    const owner = await addAccount({ username: 'dave' });
    const seed = await addSeed(owner, 'thing', 'active');
    const tag = await addTag(seed, 'v1.0.0');
    await run('UPDATE seeds SET first_listed_at = ?, health = ?, unreachable_since = ? WHERE id = ?', T0, 'unreachable', T0, seed);
    await run(`INSERT INTO versions (seed_id, version, is_pre, tag_id, commit_oid, tree_oid, tomato_min, modules, requires, published_at, listed_at)
      VALUES (?, '1.0.0', 0, ?, ?, ?, '0.51', '["thing"]', '{}', ?, ?)`, seed, tag, 'a'.repeat(40), 'git-sha1:' + 'b'.repeat(40), T0, T0);
    await run(`INSERT INTO yanks (version_id, by, kind, reason, created_at)
      SELECT id, 'owner', 'bug', 'Write a@example.invalid', ? FROM versions WHERE seed_id = ?`, T0, seed);
    await dirty();
    await generate(bindings, f.deps);
    const first = (await readPublication(env.INDEX, 'head.toml'))!;
    for (const piece of first.snapshot.pieces) {
      const data = await (await env.INDEX.get(piece.path))!.text();
      expect(data).not.toMatch(/@example\.invalid/);
    }
    const [origin, size, root, gap, line] = first.checkpoint.split('\n');
    expect([origin, Number(size), hex(decodeBase64(root!)), gap]).toEqual([LOG_ORIGIN, first.snapshot.log.size, first.snapshot.log.root, '']);
    expect(await crypto.subtle.verify('Ed25519', pair.publicKey, decodeBase64(line!.split(' ')[2]!).slice(4), utf8(`${origin}\n${size}\n${root}\n`))).toBe(true);

    f.clock.advanceSeconds(60);
    await run('UPDATE accounts SET pin = ? WHERE id = ?', 'new-pin', owner);
    await dirty();
    await generate(bindings, f.deps);
    const next = (await readPublication(env.INDEX, 'head.toml'))!;
    expect(next.snapshot.pieces.filter((piece, i) => piece.sha256 !== first.snapshot.pieces[i]?.sha256)).toHaveLength(1);
    expect(next.checkpoint).toBe(first.checkpoint);
  }, 60_000);

  it('serves a conditional head and checks the quota only on valid proof misses', async () => {
    const { bindings } = await testEnv();
    const f = fakeDeps(memorySettings({ 'rate.log_proof_per_ip_per_hour': 1 }));
    const seed = await addSeed(await addAccount());
    for (const idx of [0, 1]) await run('INSERT INTO log_entries (idx, kind, seed_id, leaf, leaf_hash, at) VALUES (?, ?, ?, ?, ?, ?)',
      idx, 'version', seed, `v1 fixture ${idx}\n`, 'a'.repeat(64), T0);
    await dirty();
    await generate(bindings, f.deps);
    const head = await testFetch(bindings, f, 'head.toml');
    expect(head.status).toBe(200);
    expect(head.headers.get('cache-control')).toBe('public, max-age=30, stale-while-revalidate=300');
    expect(head.headers.get('strict-transport-security')).toContain('includeSubDomains');
    const etag = head.headers.get('etag')!;
    const cached = await testFetch(bindings, f, 'head.toml', { 'if-none-match': etag });
    expect(cached.status).toBe(304);
    expect(await cached.text()).toBe('');
    for (const path of ['log/proof/inclusion/3/0', 'log/proof/inclusion/2/2', 'log/proof/consistency/2/1']) {
      const response = await testFetch(bindings, f, path);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: 'log_proof_not_found' });
    }
    expect(await one('SELECT COUNT(*) AS n FROM rate_counters WHERE key LIKE ?', '%:log-proof')).toEqual({ n: 0 });
    const valid = await testFetch(bindings, f, 'log/proof/inclusion/2/0');
    expect(valid.status).toBe(200);
    expect(valid.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(parse(new TextDecoder().decode(await valid.arrayBuffer()))).toMatchObject({ kind: 'inclusion', size: 2, index: 0 });
    expect((await testFetch(bindings, f, 'log/proof/inclusion/2/0')).status).toBe(200);
    expect((await testFetch(bindings, f, 'log/proof/inclusion/2/1')).status).toBe(429);
  }, 60_000);

  it('checks every proof from the Worker against a 1,000-entry head and restores a verified tail', async () => {
    const { bindings, pair } = await testEnv();
    const f = fakeDeps(memorySettings({ 'rate.log_proof_per_ip_per_hour': 2_000 }));
    const seed = await addSeed(await addAccount());
    const leaves = Array.from({ length: 1000 }, (_, i) => `v1 fixture ${i}\n`);
    await run(`INSERT INTO log_entries (idx, kind, seed_id, leaf, leaf_hash, at)
      SELECT CAST(key AS INTEGER), 'version', ?, value, ?, ? FROM json_each(?) ORDER BY CAST(key AS INTEGER)`, seed, 'a'.repeat(64), T0, JSON.stringify(leaves));
    await dirty();
    await generate(bindings, f.deps);
    const publication = (await readPublication(env.INDEX, 'head.toml'))!;
    const root = decodeHash(publication.snapshot.log.root);
    expect(publication.snapshot.log.size).toBe(leaves.length);
    const [body, signatures] = publication.checkpoint.split('\n\n');
    const noteRoot = decodeBase64(body!.split('\n')[2]!);
    expect(noteRoot).toEqual(root);
    const signature = decodeBase64(signatures!.trim().split(' ')[2]!).slice(4);
    expect(await crypto.subtle.verify('Ed25519', pair.publicKey, signature, utf8(body + '\n'))).toBe(true);
    let reads = 0;
    const counted = new Proxy(bindings.INDEX, {
      get(target, key, receiver) {
        if (key === 'get') return async (path: string) => { reads++; return target.get(path); };
        const value = Reflect.get(target, key, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    expect((await testFetch({ ...bindings, INDEX: counted }, f, 'log/proof/inclusion/1001/0')).status).toBe(404);
    expect(reads).toBe(0);
    expect((await testFetch({ ...bindings, INDEX: counted }, f, 'log/proof/inclusion/999/3')).status).toBe(200);
    expect(reads).toBeLessThanOrEqual(5);
    for (let start = 0; start < leaves.length; start += 20) {
      await Promise.all(leaves.slice(start, start + 20).map(async (leaf, offset) => {
        const index = start + offset;
        const response = await testFetch(bindings, f, `log/proof/inclusion/1000/${index}`);
        expect(response.status).toBe(200);
        const proof = parse(new TextDecoder().decode(await response.arrayBuffer())).path as string[];
        const hash = await hashLeaf(utf8(leaf));
        const hashes = proof.map(decodeHash);
        expect(await verifyInclusion(hash, 1000, index, root, hashes)).toBe(true);
        expect(await verifyInclusion(hash, 1000, index, noteRoot, hashes)).toBe(true);
      }));
    }
    const source = () => bundleLeaves(async (key) => {
      const object = await env.INDEX.get(key);
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    }, 1000);
    await checkPrefix(source(), publication.snapshot.log);
    const prefix = async function* () { for (const leaf of leaves.slice(0, -2)) yield utf8(leaf); };
    const restored: string[] = [];
    await restoreTail(prefix(), publication.snapshot.log, source, async (index, line) => {
      expect(index).toBe(998 + restored.length);
      restored.push(line);
    });
    expect(restored).toEqual(leaves.slice(-2));
  }, 120_000);
});
