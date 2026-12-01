import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { expect, it } from 'vitest';
import { fetchHttp } from '../../src/adapters/fetch-http';
import { handleFetch } from '../../src/app';
import type { Env } from '../../src/env';
import { httpGitFetcher } from '../../src/git/fetch';
import { httpTagSource } from '../../src/git/lsrefs';
import { urlPolicyFor } from '../../src/git/url';
import { runJob } from '../../src/jobs/consumer';
import { decodeBase64 } from '../../src/log/checkpoint';
import { decodeHash, hashLeaf, verifyConsistency, verifyInclusion } from '../../src/log/merkle';
import { pollTick } from '../../src/poll/tick';
import { readPublication } from '../../src/registry/publication';
import { d1Settings } from '../../src/settings';
import { fakeDeps } from '../../test/fakes/deps';
import { NodeD1 } from '../../test/node/tools/d1sqlite';
import { buildRepo, startGitHost } from '../../test/node/tools/githttp';
import { SqliteObjects } from './sqlite-objects';

const MIGRATIONS = join(import.meta.dirname, '../../migrations');
const ORIGIN = 'https://seeds.test';
const OWNER = 'marigold';
const EMAIL = 'fixture@example.invalid';
const CAP = 64 * 1024 * 1024;

interface Sample {
  phase: string;
  cpuMs: number;
  wallMs: number;
  gitRequests: number;
  gitBytes: number;
}

it('rehearses signup, Git polling, signed publication, proofs, quota failure and restore', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'seeds-free-hosting-'));
  mkdirSync(join(scratch, 'git'));
  const host = await startGitHost(join(scratch, 'git'));
  const base = join(scratch, 'registry.sqlite');
  const dump = join(scratch, 'backup.sqlite');
  const samples: Sample[] = [];
  const schema = new NodeD1(MIGRATIONS);
  schema.sqlite.prepare('VACUUM INTO ?').run(base);
  schema.sqlite.close();
  let sql = new NodeD1(MIGRATIONS, base);
  sql.sqlite.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
  const initialBytes = statSync(base).size;
  let objects = new SqliteObjects(sql.sqlite, CAP);
  const keys = generateKeyPairSync('ed25519');
  const publicJwk = keys.publicKey.export({ format: 'jwk' });
  const publicBlob = Buffer.concat([
    Buffer.from('0000000b7373682d6564323535313900000020', 'hex'),
    Buffer.from(publicJwk.x!, 'base64url'),
  ]);
  const allowed = join(scratch, 'allowed-signers');
  const signatureFile = join(scratch, 'head.sig');
  writeFileSync(allowed, `seeds ssh-ed25519 ${publicBlob.toString('base64')}\n`);
  const bindings = {
    INDEX_SIGNING_KEY: keys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    SEAL_KEY: 'TEST-ONLY free hosting rehearsal seal key',
    EMAIL_HMAC_KEY: 'TEST-ONLY free hosting rehearsal email HMAC key',
    IP_HMAC_KEY: 'TEST-ONLY free hosting rehearsal IP HMAC key',
  };
  const bind = () => ({ DB: sql.asD1(), INDEX: objects.asR2(), ENVIRONMENT: 'test', ...bindings }) as Env;
  sql.sqlite.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)').run('site_origin', JSON.stringify(ORIGIN));
  const f = fakeDeps({ loadAll: () => d1Settings(sql.asD1()).loadAll() });
  const cfg = { policy: urlPolicyFor('test', 512), maxRedirects: 2, userAgent: 'seeds-free-hosting-rehearsal' };
  const gitHttp = fetchHttp((url, init) => fetch(url, init));
  f.deps.tagSource = httpTagSource(gitHttp, async () => cfg);
  f.deps.gitFetcher = httpGitFetcher(gitHttp, async () => cfg);
  let warmCache = false;
  const fakeCache = f.deps.indexCache;
  f.deps.indexCache = {
    match: (request) => warmCache ? fakeCache.match(request) : Promise.resolve(undefined),
    async put(request, response) {
      if (warmCache) await fakeCache.put(request, response);
      else void response.body?.cancel();
    },
  };

  async function measure<T>(phase: string, work: () => Promise<T>): Promise<T> {
    const requests = host.served.length;
    const bytes = host.total();
    const wall = performance.now();
    const cpu = process.cpuUsage();
    const value = await work();
    const elapsed = process.cpuUsage(cpu);
    samples.push({
      phase, cpuMs: (elapsed.user + elapsed.system) / 1000, wallMs: performance.now() - wall,
      gitRequests: host.served.length - requests, gitBytes: host.total() - bytes,
    });
    return value;
  }

  const cookies = new Map<string, string>();
  async function request(path: string, form?: Record<string, string>, extras?: HeadersInit): Promise<Response> {
    const headers = new Headers(extras);
    headers.set('cf-connecting-ip', '198.51.100.24');
    headers.set('cookie', [...cookies].map(([name, value]) => name + '=' + value).join('; '));
    if (form) headers.set('content-type', 'application/x-www-form-urlencoded');
    const tasks: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => tasks.push(p) } as unknown as ExecutionContext;
    const result = await handleFetch(new Request(ORIGIN + path, form ? {
      method: 'POST', body: new URLSearchParams(form), headers,
    } : { headers }), bind(), f.deps, ctx);
    for (const line of result.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const eq = pair!.indexOf('=');
      cookies.set(pair!.slice(0, eq), pair!.slice(eq + 1));
    }
    await Promise.all(tasks);
    return result;
  }

  async function signup() {
    const page = await (await request('/signup')).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(page)?.[1];
    expect(csrf).toBeTruthy();
    expect((await request('/signup', { username: OWNER, email: EMAIL, csrf: csrf! })).status).toBe(200);
    await runJob({ kind: 'mail' }, bind(), f.deps);
    const link = new URL(f.mailer.lastLink(EMAIL));
    const form = await (await request(link.pathname + link.search)).text();
    const fields = Object.fromEntries([...form.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)]
      .map((m) => [m[1]!, m[2]!.replaceAll('&amp;', '&')]));
    const complete = await request('/auth/link', fields);
    expect(complete.status).toBe(200);
    expect(/<li><code>[A-Z2-7-]+<\/code><\/li>/.test(await complete.text())).toBe(true);
    expect(sql.sqlite.prepare('SELECT username FROM accounts').get()).toMatchObject({ username: OWNER });
  }

  async function publishFixture(i: number, files: number, fileBytes: number) {
    const phase = files < 10 ? 'small' : '250 files';
    const name = `plant${i}`;
    const repo = buildRepo(host.root, name, {
      tags: [{ name: 'v1.0.0', annotated: i % 2 === 0 }],
      files: [
        { path: 'tomato.toml', content: `[seed]\nname = "${OWNER}/${name}"\nversion = "1.0.0"\ntomato = "0.51"\nmodules = ["${name}"]\n` },
        { path: `src/${name}.tom`, content: 'export def count() -> int:\n    return 42\n' },
        { path: 'README.md', content: `# Plant ${i}\n\nA small tested seed.\n` },
        ...Array.from({ length: files }, (_, n) => ({ path: `data/${n}.bin`, content: randomBytes(fileBytes) })),
      ],
    });
    rmSync(repo.work, { recursive: true });
    const time = f.clock.nowSeconds();
    const url = host.url(name);
    // On this baseline the Stage 7 listing route is absent. Insert its pending-row handoff.
    sql.sqlite.prepare(`INSERT INTO seeds
      (owner_id, name, name_key, git_url, read_url, status, created_at, host, next_poll_at)
      VALUES ((SELECT id FROM accounts WHERE username = ?), ?, ?, ?, ?, 'pending', ?, ?, ?)`)
      .run(OWNER, name, name, url, url, time, '127.0.0.1', time);
    const tick = await pollTick(f.deps, sql.asD1());
    expect(tick.sent).toBe(1);
    const poll = f.jobs.take().find((j) => j.kind === 'poll')!;
    await measure(`poll ${phase}`, () => runJob(poll, bind(), f.deps));
    const jobs = f.jobs.take().filter((j) => j.kind === 'verify');
    expect(jobs).toHaveLength(1);
    const verified = await measure(`verify ${phase}`, () => runJob(jobs[0]!, bind(), f.deps));
    expect(verified, JSON.stringify(verified)).toMatchObject({ status: 'recorded' });
    expect(sql.sqlite.prepare('SELECT tree_oid, content_hash FROM versions WHERE commit_oid = ?').get(repo.commit))
      .toMatchObject({ tree_oid: 'git-sha1:' + repo.tree, content_hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) });
    const docs = sql.sqlite.prepare('SELECT sha256 FROM version_docs JOIN versions ON version_id = versions.id WHERE commit_oid = ?')
      .get(repo.commit) as { sha256: string };
    expect(await (await objects.get(`pagetext/${docs.sha256}.md`))?.text()).toContain(`# Plant ${i}`);
    expect(f.jobs.take().some((j) => j.kind === 'generate')).toBe(true);
    expect(await measure('publish', () => runJob({ kind: 'generate' }, bind(), f.deps))).toBe('published');
    f.clock.advanceSeconds(61);
  }

  async function read(path: string): Promise<string> {
    const response = await request('/index/' + path);
    expect(response.status).toBe(200);
    return response.text();
  }

  try {
    await measure('signup with fake mail', signup);
    for (let i = 1; i <= 20; i++) await publishFixture(i, i <= 10 ? 5 : 250, i <= 10 ? 1024 : 4096);
    const last = (await readPublication(objects.asR2(), 'head.toml'))!;
    expect(last.snapshot.serial).toBe(20);
    expect(last.snapshot.log.size).toBe(20);
    const head = await read('head.toml');
    writeFileSync(signatureFile, await read('head.toml.sig'));
    expect(execFileSync('ssh-keygen', ['-Y', 'verify', '-f', allowed, '-I', 'seeds', '-n',
      'tomato-seeds-index-v1', '-s', signatureFile], { input: head, encoding: 'utf8' })).toContain('Good');
    for (const piece of last.snapshot.pieces) {
      const res = await request('/index/' + piece.path);
      expect(res.status).toBe(200);
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.length).toBe(piece.size);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(piece.sha256);
    }
    const checkpoint = await read('log/checkpoint');
    expect(checkpoint).toBe(last.checkpoint);
    const [message, note] = checkpoint.trimEnd().split('\n\n');
    expect(message?.split('\n')[2]).toBe(Buffer.from(last.snapshot.log.root, 'hex').toString('base64'));
    const checkpointSignature = decodeBase64(note!.split(' ')[2]!).slice(4);
    expect(verify(null, Buffer.from(message + '\n'), createPublicKey({ key: publicJwk, format: 'jwk' }), checkpointSignature)).toBe(true);
    const prev = (await readPublication(objects.asR2(), 'heads/19.toml'))!;
    const leaf = sql.sqlite.prepare('SELECT leaf FROM log_entries WHERE idx = 19').get() as { leaf: string };
    const inclusion = [20, 19] as const;
    const consistent = [19, 20] as const;
    const proof = async (kind: string, [left, right]: readonly [number, number]) => {
      const result = parse(await read(`log/proof/${kind}/${left}/${right}`));
      return (result.path as string[]).map(decodeHash);
    };
    const latestRoot = decodeHash(last.snapshot.log.root);
    expect(await verifyInclusion(await hashLeaf(Buffer.from(leaf.leaf)), ...inclusion, latestRoot,
      await proof('inclusion', inclusion))).toBe(true);
    expect(await verifyConsistency(...consistent, decodeHash(prev.snapshot.log.root), latestRoot,
      await proof('consistency', consistent))).toBe(true);
    for (let i = 0; i < 30; i++) {
      await measure('uncached head', () => read('head.toml'));
      await measure('uncached inclusion proof', () => proof('inclusion', inclusion));
    }
    warmCache = true;
    await read('head.toml');
    for (let i = 0; i < 30; i++) await measure('cached head', () => read('head.toml'));
    warmCache = false;

    const usage = objects.usage();
    sql.sqlite.exec("UPDATE accounts SET pin = 'rehearsal' WHERE username = 'marigold'; UPDATE index_state SET dirty = 1;");
    objects.maxBytes = usage.bytes;
    await expect(runJob({ kind: 'generate' }, bind(), f.deps)).rejects.toThrow('Object capacity reached');
    expect(await read('head.toml')).toBe(head);
    expect(await read('log/checkpoint')).toBe(checkpoint);
    expect((await request('/index/heads/21.toml')).status).toBe(404);
    expect(await verifyInclusion(await hashLeaf(Buffer.from(leaf.leaf)), ...inclusion, latestRoot,
      await proof('inclusion', inclusion))).toBe(true);
    objects.maxBytes = CAP;
    expect(await runJob({ kind: 'generate' }, bind(), f.deps)).toBe('published');
    const next = (await readPublication(objects.asR2(), 'head.toml'))!;
    expect(next.snapshot.previous).toBe(last.hash);
    expect(next.snapshot.serial).toBe(21);

    await measure('backup', async () => { sql.sqlite.prepare('VACUUM INTO ?').run(dump); });
    const backupBytes = statSync(dump).size;
    sql.sqlite.close();
    await measure('restore', async () => {
      sql = new NodeD1(MIGRATIONS, dump);
      objects = new SqliteObjects(sql.sqlite, CAP);
      expect(sql.sqlite.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' });
      expect(await read('head.toml')).toBe(next.head);
      expect(await read('head.toml.sig')).toBe(next.signature);
      expect(await read('log/checkpoint')).toBe(next.checkpoint);
      expect(await verifyConsistency(...consistent, decodeHash(prev.snapshot.log.root), latestRoot,
        await proof('consistency', consistent))).toBe(true);
    });

    const round = (v: number) => +v.toFixed(2);
    const percent = (values: number[], fraction: number) =>
      round(values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1]!);
    console.table([...new Set(samples.map((s) => s.phase))].map((phase) => {
      const rows = samples.filter((s) => s.phase === phase);
      return {
        phase, n: rows.length,
        cpuP50Ms: percent(rows.map((s) => s.cpuMs), 0.5), cpuP95Ms: percent(rows.map((s) => s.cpuMs), 0.95),
        wallP50Ms: percent(rows.map((s) => s.wallMs), 0.5), wallP95Ms: percent(rows.map((s) => s.wallMs), 0.95),
        gitReqP50: percent(rows.map((s) => s.gitRequests), 0.5), gitBytesP50: percent(rows.map((s) => s.gitBytes), 0.5),
      };
    }));
    console.log({ initialBytes, backupBytes, ...objects.usage(), maxRssKiB: process.resourceUsage().maxRSS });
  } finally {
    sql.sqlite.close();
    await host.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});
