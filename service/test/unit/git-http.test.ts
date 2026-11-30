// The git reader's HTTP side, against an in-memory host (test/fakes/fake-git-host.ts): ls-refs (v2 and the v0 fallback), the guard (URL rules at
// every hop, redirects, no credentials, size and time caps) and the fetch session's failures. Acceptance 4 (a 100,000-tag list, a slow host),
// 5 (redirects, IP literals, user-info), 6 (a host that refuses the wanted object) and 7 (no Authorization or Cookie header).
import { describe, expect, it } from 'vitest';
import { concat, utf8 } from '../../src/git/bytes';
import { FLUSH, pkt } from '../../src/git/pktline';
import { HttpFailure, guardedRequest } from '../../src/git/http';
import { httpTagSource } from '../../src/git/lsrefs';
import { urlPolicyFor } from '../../src/git/url';
import type { HttpClient, HttpRequest } from '../../src/seams/http';
import { FakeGitFetcher, TEST_GIT_CONFIG } from '../fakes/fake-git-fetcher';
import { FakeGitHost, bodyOf, response } from '../fakes/fake-git-host';
import { MemRepo, PackBuilder, packOf } from '../fakes/git-objects';

const URL1 = 'https://git.test/dave/thing';
const LIMITS = { maxTags: 2000, maxBytes: 2_000_000, maxMs: 2000 };
const FETCH = { maxBytes: 8_000_000, maxMs: 2000, maxObjects: 5000, maxObjectBytes: 1_000_000, maxInflatedBytes: 5_000_000, maxDeltaDepth: 50 };

async function repoWithTags() {
  const repo = new MemRepo();
  const tree = await repo.fromFiles([{ path: 'tomato.toml', content: 'x' }]);
  const c1 = await repo.commit({ tree, date: 1_700_000_000, message: 'one' });
  const c2 = await repo.commit({ tree, parents: [c1], date: 1_700_000_100, message: 'two' });
  const annotated = await repo.tag({ object: c2, name: 'v1.1.0', message: 'release 1.1.0' });
  return { repo, c1, c2, annotated };
}

describe('ls-refs: the tags of a repository, as `git ls-remote --tags` gives them', () => {
  it('protocol v2: a lightweight and an annotated tag, peeled; other refs are not asked for', async () => {
    const { repo, c1, c2, annotated } = await repoWithTags();
    const host = new FakeGitHost();
    host.add(URL1, repo, [{ name: 'refs/heads/main', oid: c2 }, { name: 'refs/tags/v1.0.0', oid: c1 }, { name: 'refs/tags/v1.1.0', oid: annotated }]);
    const src = httpTagSource(host, async () => TEST_GIT_CONFIG);
    expect(await src.listTags(URL1, LIMITS)).toEqual({
      ok: true,
      tags: [
        { name: 'v1.0.0', oid: c1, commit: c1 },
        { name: 'v1.1.0', oid: annotated, commit: c2 },
      ],
    });
    expect(host.requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual(['GET /dave/thing/info/refs', 'POST /dave/thing/git-upload-pack']);
  });
  it('a host that speaks only v0/v1: the advertisement is parsed, `^{}` lines are the peeled commits', async () => {
    const { repo, c1, c2, annotated } = await repoWithTags();
    const host = new FakeGitHost();
    host.add(URL1, repo, [{ name: 'refs/tags/v1.0.0', oid: c1 }, { name: 'refs/tags/v1.1.0', oid: annotated }, { name: 'refs/heads/main', oid: c2 }], { protocol: 0 });
    const src = httpTagSource(host, async () => TEST_GIT_CONFIG);
    expect(await src.listTags(URL1, LIMITS)).toEqual({
      ok: true,
      tags: [
        { name: 'v1.0.0', oid: c1, commit: c1 },
        { name: 'v1.1.0', oid: annotated, commit: c2 },
      ],
    });
    expect(host.requests).toHaveLength(1); // the advertisement is all it needs
  });
  it('a sha256 repository: 64-digit ids', async () => {
    const repo = new MemRepo('sha256');
    const tree = await repo.fromFiles([{ path: 'a', content: 'x' }]);
    const c = await repo.commit({ tree, date: 1 });
    const host = new FakeGitHost();
    host.add(URL1, repo, [{ name: 'refs/tags/v1.0.0', oid: c }]);
    const r = await httpTagSource(host, async () => TEST_GIT_CONFIG).listTags(URL1, LIMITS);
    expect(r).toMatchObject({ ok: true, tags: [{ name: 'v1.0.0', commit: c }] });
    expect(c).toHaveLength(64);
  });
  it('a dumb host, a web page, a missing or private repository, a throttle and a server error each give their own error', async () => {
    const host = new FakeGitHost();
    const src = httpTagSource(host, async () => TEST_GIT_CONFIG);
    host.respond = () => response(200, utf8.encode('<html>hi</html>'), { 'content-type': 'text/html' });
    expect(await src.listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'host_unsupported' });
    host.respond = () => response(200, utf8.encode('abc\tdef\n'), { 'content-type': 'text/plain' });
    expect(await src.listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'host_unsupported' });
    // 404 and 410: a missing repository; 401 and 403: a private one (the registry reads public repositories only; the health mail names which, 27.2)
    for (const [status, error] of [[401, 'private'], [403, 'private'], [404, 'not_found'], [410, 'not_found']] as const) {
      host.respond = () => response(status, null);
      expect(await src.listTags(URL1, LIMITS), String(status)).toEqual({ ok: false, error });
    }
    host.respond = () => response(429, null, { 'retry-after': '120' });
    expect(await src.listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'rate_limited', retryAfterSeconds: 120 });
    host.respond = () => response(403, null, { 'retry-after': '30' });
    expect(await src.listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'rate_limited', retryAfterSeconds: 30 });
    host.respond = () => response(503, null);
    expect(await src.listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'unreachable' });
    host.respond = () => response(418, null);
    expect(await src.listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'host_unsupported' });
    host.respond = () => {
      throw new Error('connection reset');
    };
    expect(await src.listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'unreachable' });
  });
  it('a 100,000-tag list stops at ls_refs_max_bytes (bytes pulled are counted) and at tags_max', async () => {
    const { repo, c1 } = await repoWithTags();
    const host = new FakeGitHost();
    host.add(URL1, repo, []);
    // a v2 host whose ls-refs answer is 100,000 tags, 5 MB, streamed in 64 KB pieces
    const lines = Array.from({ length: 100_000 }, (_, i) => pkt(`${c1} refs/tags/v${i}.0.0\n`));
    const big = concat([...lines, FLUSH]);
    let pulled = 0;
    const base = host.request.bind(host);
    host.respond = (req) => {
      if (req.method !== 'POST') return undefined;
      let at = 0;
      return {
        status: 200,
        header: (n) => (n === 'content-type' ? 'application/x-git-upload-pack-result' : null),
        body: new ReadableStream<Uint8Array>({
          pull(c) {
            if (at >= big.length) return c.close();
            const piece = big.subarray(at, at + 65_536);
            at += piece.length;
            pulled += piece.length;
            c.enqueue(piece);
          },
        }),
      };
    };
    void base;
    const src = httpTagSource(host, async () => TEST_GIT_CONFIG);
    const t0 = performance.now();
    expect(await src.listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'response_too_large' });
    expect(pulled).toBeLessThanOrEqual(LIMITS.maxBytes + 2 * 65_536);
    expect(performance.now() - t0).toBeLessThan(3000);
    // with room for the bytes, the COUNT stops it
    const r = await src.listTags(URL1, { maxTags: 2000, maxBytes: 100_000_000, maxMs: 5000 });
    expect(r).toEqual({ ok: false, error: 'too_many_tags' });
  });
  it('a slow host (one byte every few ms, for ever) is cut at the wall-time cap, and its stream is not left open', async () => {
    const host = new FakeGitHost();
    let cancelled = false;
    host.respond = () => ({
      status: 200,
      header: (n) => (n === 'content-type' ? 'application/x-git-upload-pack-advertisement' : null),
      body: new ReadableStream<Uint8Array>({
        async pull(c) {
          await new Promise((r) => setTimeout(r, 5));
          c.enqueue(new Uint8Array([48]));
        },
        cancel() {
          cancelled = true;
        },
      }),
    });
    const src = httpTagSource(host, async () => TEST_GIT_CONFIG);
    const t0 = performance.now();
    expect(await src.listTags(URL1, { maxTags: 100, maxBytes: 1_000_000, maxMs: 150 })).toEqual({ ok: false, error: 'timeout' });
    const took = performance.now() - t0;
    expect(took).toBeGreaterThanOrEqual(100);
    expect(took).toBeLessThan(1500);
    await new Promise((r) => setTimeout(r, 50));
    expect(cancelled).toBe(true);
  });
  it('a host that never answers at all is cut at the same cap', async () => {
    const host = new FakeGitHost();
    host.respond = (req) => new Promise((_, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    const t0 = performance.now();
    expect(await httpTagSource(host, async () => TEST_GIT_CONFIG).listTags(URL1, { maxTags: 10, maxBytes: 1000, maxMs: 100 })).toEqual({ ok: false, error: 'timeout' });
    expect(performance.now() - t0).toBeLessThan(1500);
  });
  it('malformed answers are `bad_response`, never an exception: bad lengths, bad ids, a truncated pkt-line', async () => {
    const { repo } = await repoWithTags();
    for (const body of [utf8.encode('zzzz'), concat([pkt('version 2\n'), pkt('ls-refs\n'), FLUSH, utf8.encode('00')]), utf8.encode('0008ab')]) {
      const host = new FakeGitHost();
      host.add(URL1, repo, []);
      host.respond = () => response(200, body, { 'content-type': 'application/x-git-upload-pack-advertisement' });
      const r = await httpTagSource(host, async () => TEST_GIT_CONFIG).listTags(URL1, LIMITS);
      expect(r).toMatchObject({ ok: false });
    }
    const host = new FakeGitHost();
    host.add(URL1, repo, [{ name: 'refs/tags/v1.0.0', oid: 'zz'.repeat(20) }]);
    expect(await httpTagSource(host, async () => TEST_GIT_CONFIG).listTags(URL1, LIMITS)).toEqual({ ok: false, error: 'bad_response' });
  });
});

describe('the guard: URL rules at every hop, no credentials, caps', () => {
  const policy = urlPolicyFor('production', 512);
  const limits = { maxBytes: 1000, maxMs: 500, maxRedirects: 2, userAgent: 'ua' };
  const client = (f: (req: HttpRequest) => ReturnType<HttpClient['request']>): HttpClient & { seen: string[] } => {
    const seen: string[] = [];
    return { seen, request: (req) => (seen.push(`${req.method} ${req.url}`), f(req)) };
  };
  const fresh = (): ReturnType<typeof response> => response(200, utf8.encode('fine'), { 'content-type': 'text/plain' });

  it('refuses a bad first URL before any request is made', async () => {
    for (const u of ['https://127.0.0.1/x', 'https://localhost/x', 'https://u:p@example.com/x', 'https://example.com:8443/x', 'file:///x', 'ssh://git@example.com/x', 'ext::sh -c x', 'http://example.com/x']) {
      const c = client(async () => fresh());
      await expect(guardedRequest(c, { method: 'GET', url: u }, policy, limits), u).rejects.toMatchObject({ code: 'bad_url' });
      expect(c.seen, u).toEqual([]);
    }
  });
  it('follows a redirect to another public https URL, resolving a relative Location, and re-checks every hop', async () => {
    const c = client(async (req) => (req.url === 'https://a.example.com/x' ? response(302, null, { location: '/moved' }) : req.url === 'https://a.example.com/moved' ? response(301, null, { location: 'https://b.example.org/y' }) : fresh()));
    const r = await guardedRequest(c, { method: 'GET', url: 'https://a.example.com/x' }, policy, limits);
    expect(r.finalUrl).toBe('https://b.example.org/y');
    expect(c.seen).toHaveLength(3);
  });
  it('refuses a redirect to http, to 169.254.169.254, to localhost, to another port, to a file: URL; the target is never contacted', async () => {
    for (const to of ['http://example.org/x', 'http://169.254.169.254/latest/meta-data/', 'https://169.254.169.254/', 'https://localhost/x', 'https://example.org:8443/x', 'file:///etc/passwd', 'https://user@example.org/x', '//169.254.169.254/x']) {
      const c = client(async (req) => (req.url === 'https://a.example.com/x' ? response(302, null, { location: to }) : fresh()));
      await expect(guardedRequest(c, { method: 'GET', url: 'https://a.example.com/x' }, policy, limits), to).rejects.toMatchObject({ code: 'bad_redirect' });
      expect(c.seen, to).toEqual(['GET https://a.example.com/x']);
    }
  });
  it('at most two redirects, a loop, a redirect with no place to go, and a POST redirected by 302 are refused', async () => {
    const chain = client(async (req) => response(302, null, { location: `${req.url}x` }));
    await expect(guardedRequest(chain, { method: 'GET', url: 'https://a.example.com/x' }, policy, limits)).rejects.toMatchObject({ code: 'bad_redirect' });
    expect(chain.seen).toHaveLength(3); // the first request and two redirects
    const none = client(async () => response(302, null));
    await expect(guardedRequest(none, { method: 'GET', url: 'https://a.example.com/x' }, policy, limits)).rejects.toMatchObject({ code: 'bad_redirect' });
    const post = client(async () => response(302, null, { location: 'https://b.example.com/y' }));
    await expect(guardedRequest(post, { method: 'POST', url: 'https://a.example.com/x', body: utf8.encode('x') }, policy, limits)).rejects.toMatchObject({ code: 'bad_redirect' });
    const keep = client(async (req) => (req.url.endsWith('/x') ? response(307, null, { location: 'https://b.example.com/y' }) : fresh()));
    expect((await guardedRequest(keep, { method: 'POST', url: 'https://a.example.com/x', body: utf8.encode('x') }, policy, limits)).finalUrl).toBe('https://b.example.com/y');
  });
  it('NO request carries an Authorization, Cookie or Proxy-Authorization header, and a caller cannot add one', async () => {
    const { repo, c1, annotated } = await repoWithTags();
    const g = new FakeGitFetcher();
    g.host.add(URL1, repo, [{ name: 'refs/tags/v1.0.0', oid: c1 }, { name: 'refs/tags/v1.1.0', oid: annotated }]);
    const opened = await g.open(URL1, FETCH);
    if (!opened.ok) throw new Error('open');
    await opened.session.fetchSkeleton(annotated);
    await httpTagSource(g.host, async () => TEST_GIT_CONFIG).listTags(URL1, LIMITS);
    expect(g.host.requests.length).toBeGreaterThanOrEqual(4);
    for (const r of g.host.requests) {
      expect(Object.keys(r.headers).map((h) => h.toLowerCase())).not.toContain('authorization');
      expect(Object.keys(r.headers).map((h) => h.toLowerCase())).not.toContain('cookie');
      expect(Object.keys(r.headers).map((h) => h.toLowerCase())).not.toContain('proxy-authorization');
      expect(r.headers['user-agent']).toBe(TEST_GIT_CONFIG.userAgent);
    }
    for (const bad of ['Authorization', 'cookie', 'Proxy-Authorization']) {
      await expect(guardedRequest(client(async () => fresh()), { method: 'GET', url: URL1, headers: { [bad]: 'x' } }, policy, limits)).rejects.toThrow(/never sends/);
    }
  });
  it('stops reading at the byte cap (counted while streaming) and cancels the rest', async () => {
    let pulled = 0;
    let cancelled = false;
    const c = client(async () => ({
      status: 200,
      header: () => null,
      body: new ReadableStream<Uint8Array>({
        pull(ctl) {
          pulled += 100;
          ctl.enqueue(new Uint8Array(100));
        },
        cancel() {
          cancelled = true;
        },
      }),
    }));
    await expect(guardedRequest(c, { method: 'GET', url: URL1 }, policy, limits)).rejects.toMatchObject({ code: 'too_large' });
    expect(pulled).toBeLessThanOrEqual(1300);
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelled).toBe(true);
  });
  it('maps status codes: 404 not_found, 429 rate_limited, 500 unreachable, a thrown error unreachable', async () => {
    const run = (res: () => Promise<ReturnType<typeof response>>): Promise<unknown> => guardedRequest(client(res), { method: 'GET', url: URL1 }, policy, limits).catch((e) => (e instanceof HttpFailure ? e.code : 'other'));
    expect(await run(async () => response(404, null))).toBe('not_found');
    expect(await run(async () => response(429, null))).toBe('rate_limited');
    expect(await run(async () => response(500, null))).toBe('unreachable');
    expect(await run(async () => Promise.reject(new Error('x')))).toBe('unreachable');
    void bodyOf;
  });
});

describe('the fetch session', () => {
  it('a host without `shallow` cannot be read (a fetch could bring the whole history); one without `filter` gives the blobs with the skeleton', async () => {
    const { repo, c2 } = await repoWithTags();
    const g = new FakeGitFetcher();
    g.host.add(URL1, repo, [{ name: 'refs/tags/v1.1.0', oid: c2 }], { filter: false });
    const opened = await g.open(URL1, FETCH);
    if (!opened.ok) throw new Error('open');
    expect(opened.session.partialFetch).toBe(false);
    const sk = await opened.session.fetchSkeleton(c2);
    expect(sk).toMatchObject({ ok: true });
    if (sk.ok) expect(sk.skeleton.blobs.size).toBe(1); // tomato.toml came with it
    const noShallow = new FakeGitFetcher();
    noShallow.host.respond = () =>
      response(200, concat([pkt('version 2\n'), pkt('ls-refs\n'), pkt('fetch=filter\n'), FLUSH]), { 'content-type': 'application/x-git-upload-pack-advertisement' });
    expect(await noShallow.open(URL1, FETCH)).toEqual({ ok: false, error: 'host_unsupported' });
  });
  it('a host that refuses the wanted object (not our ref) is `want_refused`', async () => {
    const { repo, c2 } = await repoWithTags();
    const g = new FakeGitFetcher();
    g.host.add(URL1, repo, [{ name: 'refs/tags/v1.1.0', oid: c2 }], { anySha1: false });
    const opened = await g.open(URL1, FETCH);
    if (!opened.ok) throw new Error('open');
    const [c1] = [...repo.objects.keys()];
    expect(await opened.session.fetchSkeleton(c1 as string)).toEqual({ ok: false, error: 'want_refused' });
    expect(await opened.session.fetchSkeleton(c2)).toMatchObject({ ok: true });
    // a blob by id is refused the same way, so the verifier can fall back to the plain fetch
    const blob = [...repo.objects].find(([, o]) => o.type === 'blob')?.[0] as string;
    expect(await opened.session.fetchBlobs([blob])).toEqual({ ok: false, error: 'want_refused' });
  });
  it('failures of the pack are told apart: a bad pack is bad_pack, too many objects or too many bytes is too_large', async () => {
    const { repo, c2 } = await repoWithTags();
    const g = new FakeGitFetcher();
    const hosted = g.host.add(URL1, repo, [{ name: 'refs/tags/v1.1.0', oid: c2 }]);
    const open = async () => {
      const o = await g.open(URL1, { ...FETCH, maxObjects: 1, maxBytes: 3000 });
      if (!o.ok) throw new Error('open');
      return o.session;
    };
    expect(await (await open()).fetchSkeleton(c2)).toEqual({ ok: false, error: 'too_large' }); // a commit and a tree: more than 1 object
    hosted.packOverride = utf8.encode('this is not a pack');
    expect(await (await open()).fetchSkeleton(c2)).toEqual({ ok: false, error: 'bad_pack' });
    const b = new PackBuilder();
    await b.add('blob', new Uint8Array(100_000).map((_, i) => (i * 2654435761) >>> 24)); // does not compress: over maxBytes
    hosted.packOverride = await b.finish();
    expect(await (await open()).fetchSkeleton(c2)).toEqual({ ok: false, error: 'too_large' });
    delete hosted.packOverride;
    void packOf;
  });
});
