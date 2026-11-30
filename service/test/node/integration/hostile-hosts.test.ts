// Hostile hosts over a REAL socket on 127.0.0.1 (acceptance 4 and 5): each attack stops at its cap, in bounded time, with bounded bytes written by
// the host and bounded memory in the reader. The host is the in-memory host of test/fakes/fake-git-host.ts behind a Node server that can also
// stream for ever, drip a byte at a time, or redirect.
import { afterEach, describe, expect, it } from 'vitest';
import { fetchHttp } from '../../../src/adapters/fetch-http';
import { concat, utf8 } from '../../../src/git/bytes';
import type { GitHttpConfig } from '../../../src/git/discover';
import { httpGitFetcher } from '../../../src/git/fetch';
import { httpTagSource } from '../../../src/git/lsrefs';
import { FLUSH, pkt } from '../../../src/git/pktline';
import { urlPolicyFor } from '../../../src/git/url';
import { readVersion } from '../../../src/seed/read';
import { Settings, memorySettings } from '../../../src/settings';
import { readSettingsOf } from '../../../src/verify';
import { MemRepo, PackBuilder, deflate, deflateZeros, growDelta } from '../../fakes/git-objects';
import { type Behaviour, type NodeHost, startNodeHost } from '../tools/nodehost';

const cfg: GitHttpConfig = { policy: urlPolicyFor('test', 512), maxRedirects: 2, userAgent: 'tomato-seed-registry-test/1' };
const http = fetchHttp((u, i) => fetch(u, i));
const fetcher = httpGitFetcher(http, async () => cfg);
const tags = httpTagSource(http, async () => cfg);
const LIM = { maxTags: 2000, maxBytes: 2_000_000, maxMs: 2000 };

const hosts: NodeHost[] = [];
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.close();
});
async function start(b: Behaviour = {}): Promise<NodeHost> {
  const h = await startNodeHost(b);
  hosts.push(h);
  return h;
}

const MANIFEST = '[seed]\nname = "dave/thing"\nversion = "1.2.0"\ntomato = "1.0"\n';
async function seedRepo(h: NodeHost, name = 'thing.git') {
  const repo = new MemRepo();
  const tree = await repo.fromFiles([{ path: 'tomato.toml', content: MANIFEST }, { path: 'src/thing.tom', content: 'x = 1\n' }]);
  const commit = await repo.commit({ tree, date: 1 });
  const hosted = h.fake.add(`${h.base}/${name}`, repo, [{ name: 'refs/tags/v1.2.0', oid: commit }]);
  return { url: `${h.base}/${name}`, commit, hosted };
}
async function read(url: string, tagOid: string, over: Record<string, unknown> = {}) {
  const settings = readSettingsOf(await Settings.load(memorySettings({ fetch_max_ms: 3000, ...over })));
  const t0 = performance.now();
  const out = await readVersion(fetcher, { readUrl: url, subdir: '', seedName: 'dave/thing', tagVersion: '1.2.0', tagOid }, settings);
  return { out, ms: performance.now() - t0 };
}

describe('a hostile pack in a real response', () => {
  it('a BOMB (a pack of 200 KB that inflates to 200 MB): refused as a bad pack at the declared size, in bounded time and memory', async () => {
    const h = await start();
    const { url, commit, hosted } = await seedRepo(h);
    const b = new PackBuilder();
    b.raw(3, 10, await deflateZeros(200_000_000));
    hosted.packOverride = await b.finish();
    const before = process.memoryUsage().arrayBuffers;
    const { out, ms } = await read(url, commit);
    expect(out).toMatchObject({ kind: 'transient', reason: 'bad_pack' });
    expect(ms).toBeLessThan(3000);
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(80_000_000);
    expect(h.written()).toBeLessThan(500_000);
  });
  it('a pack that DECLARES 2 GB: `seed_too_large_to_verify` before one byte is inflated (counters: inflated bytes 0)', async () => {
    const h = await start();
    const { url, commit, hosted } = await seedRepo(h);
    const b = new PackBuilder();
    b.raw(3, 2_000_000_000, await deflate(new Uint8Array(10)));
    hosted.packOverride = await b.finish();
    const { out, ms } = await read(url, commit);
    expect(out).toMatchObject({ kind: 'reject', reason: 'seed_too_large_to_verify' });
    expect(ms).toBeLessThan(2000);
  });
  it('a 10,000-deep delta chain, a delta loop and a 50 MB blob each stop at their cap', async () => {
    const h = await start();
    const { url, commit, hosted } = await seedRepo(h);
    const chain = new PackBuilder();
    await chain.add('blob', utf8.encode('seed'));
    let len = 4;
    for (let i = 1; i <= 10_000; i++) {
      await chain.ofsDelta(i - 1, growDelta(len, utf8.encode('x')));
      len++;
    }
    hosted.packOverride = await chain.finish();
    let r = await read(url, commit, { pack_max_objects: 20_000 });
    expect(r.out).toMatchObject({ kind: 'reject', reason: 'seed_too_large_to_verify' }); // delta_too_deep is a read cap
    expect(r.ms).toBeLessThan(10_000);
    const loop = new PackBuilder();
    await loop.refDelta('b'.repeat(40), growDelta(5, utf8.encode('x')));
    await loop.refDelta('a'.repeat(40), growDelta(5, utf8.encode('x')));
    hosted.packOverride = await loop.finish();
    r = await read(url, commit);
    expect(r.out).toMatchObject({ kind: 'transient', reason: 'bad_pack' });
    const big = new PackBuilder();
    await big.add('blob', new Uint8Array(50_000_000));
    hosted.packOverride = await big.finish();
    r = await read(url, commit);
    expect(r.out).toMatchObject({ kind: 'reject', reason: 'seed_too_large_to_verify' });
    expect(r.ms).toBeLessThan(3000);
  });
});

describe('a hostile body', () => {
  it('a 100,000-tag list is cut at ls_refs_max_bytes: the host managed to write only a little more than the cap before the client hung up', async () => {
    const commit = 'a'.repeat(40);
    const body = concat([...Array.from({ length: 100_000 }, (_, i) => pkt(`${commit} refs/tags/v${i}.0.0\n`)), FLUSH]);
    const h = await start({
      custom: (req) => (req.method === 'GET' ? { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, body: concat([pkt('version 2\n'), pkt('ls-refs\n'), FLUSH]) } : { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-result' }, body }),
    });
    const t0 = performance.now();
    expect(await tags.listTags(`${h.base}/x.git`, LIM)).toEqual({ ok: false, error: 'response_too_large' });
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(body.length).toBeGreaterThan(5_000_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(h.written()).toBeLessThan(LIM.maxBytes + 3_000_000); // the cap, plus what was already in the socket buffers
  });
  it('an endless body is cut at the byte cap; a body that drips a byte at a time is cut at the wall-time cap; a host that never answers likewise', async () => {
    const adv = { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, body: concat([pkt('version 2\n'), pkt('ls-refs\n'), FLUSH]) };
    const endless = await start({ custom: (req) => (req.method === 'GET' ? adv : { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-result' }, body: { endless: true, chunk: new Uint8Array(65_536).fill(48) } }) });
    const t0 = performance.now();
    expect(await tags.listTags(`${endless.base}/x.git`, LIM)).toEqual({ ok: false, error: 'response_too_large' });
    expect(performance.now() - t0).toBeLessThan(3000);
    const drip = await start({ custom: (req) => (req.method === 'GET' ? adv : { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-result' }, body: { endless: true, chunk: new Uint8Array([48]), delayMs: 5 } }) });
    const t1 = performance.now();
    expect(await tags.listTags(`${drip.base}/x.git`, { ...LIM, maxMs: 300 })).toEqual({ ok: false, error: 'timeout' });
    expect(performance.now() - t1).toBeGreaterThanOrEqual(250);
    expect(performance.now() - t1).toBeLessThan(2500);
    await new Promise((r) => setTimeout(r, 100));
    expect(drip.hungUp()).toBe(1); // the client hung up: no connection is left open
    // a slow host during the fetch of a pack
    const slow = await start({ custom: (req) => (req.method === 'GET' ? { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-advertisement' }, body: concat([pkt('version 2\n'), pkt('fetch=shallow filter\n'), FLUSH]) } : { status: 200, headers: { 'content-type': 'application/x-git-upload-pack-result' }, body: { endless: true, chunk: new Uint8Array([48]), delayMs: 5 } }) });
    const r = await read(`${slow.base}/x.git`, 'a'.repeat(40), { fetch_max_ms: 300 });
    expect(r.out).toMatchObject({ kind: 'transient', reason: 'timeout' });
    expect(r.ms).toBeLessThan(2500);
  });
});

describe('redirects and URLs (acceptance 5)', () => {
  it('a redirect to http:, to 169.254.169.254, to localhost or to a file: URL is refused and nothing is sent there', async () => {
    for (const to of ['http://169.254.169.254/latest/meta-data/', 'http://example.org/x', 'https://127.0.0.1/x', 'file:///etc/passwd', 'https://user:pw@example.org/x']) {
      const h = await start({ custom: () => ({ status: 302, headers: { location: to } }) });
      expect(await tags.listTags(`${h.base}/x.git`, LIM), to).toEqual({ ok: false, error: 'bad_redirect' });
    }
  });
  it('two redirects between loopback test hosts are followed, a third is not', async () => {
    const real = await start();
    const { url } = await seedRepo(real);
    const hop2 = await start({ custom: () => ({ status: 302, headers: { location: `${url}/info/refs?service=git-upload-pack` } }) });
    const hop1 = await start({ custom: () => ({ status: 301, headers: { location: `${hop2.base}/info/refs?service=git-upload-pack` } }) });
    const res = await tags.listTags(`${hop1.base}/x.git`, LIM);
    expect(res).toMatchObject({ ok: true, tags: [{ name: 'v1.2.0' }] });
    const hop0 = await start({ custom: () => ({ status: 302, headers: { location: `${hop1.base}/x.git/info/refs?service=git-upload-pack` } }) });
    expect(await tags.listTags(`${hop0.base}/x.git`, LIM)).toEqual({ ok: false, error: 'bad_redirect' });
  });
  it('an IP literal, localhost, a port, user-info, file:, ssh: and ext:: are refused with no request at all (production rules)', async () => {
    const h = await start();
    const prod = httpTagSource(http, async () => ({ ...cfg, policy: urlPolicyFor('production', 512) }));
    for (const u of ['https://127.0.0.1/x.git', 'https://localhost/x.git', 'https://example.com:8443/x.git', 'https://u:p@example.com/x.git', 'file:///etc/passwd', 'ssh://git@example.com/x.git', 'ext::sh -c touch% /tmp/x', `${h.base}/x.git`]) {
      expect(await prod.listTags(u, LIM), u).toEqual({ ok: false, error: 'bad_url' });
    }
    expect(h.fake.requests).toEqual([]);
  });
});
