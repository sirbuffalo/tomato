// The seams and their fakes (architecture section 19): what each fake promises, so later stages can lean on it.
import { describe, expect, it } from 'vitest';
import { cloudflareTurnstile, SITEVERIFY_URL } from '../../src/adapters/cloudflare-turnstile';
import { systemClock } from '../../src/adapters/system-clock';
import { systemRandom } from '../../src/adapters/system-random';
import { FakeClock } from '../fakes/fake-clock';
import { FakeGitFetcher } from '../fakes/fake-git-fetcher';
import { MemRepo } from '../fakes/git-objects';
import { FakeHuman } from '../fakes/fake-human';
import { FakeMailer } from '../fakes/fake-mailer';
import { FakeRandom } from '../fakes/fake-random';
import { FakeTagSource } from '../fakes/fake-tag-source';
import { TURNSTILE_TEST_SECRET_FAIL, TURNSTILE_TEST_SECRET_PASS, TURNSTILE_TEST_SECRET_SPENT, fakeSiteverify } from '../fakes/fake-turnstile';

const LIMITS = { maxTags: 2, maxBytes: 1000, maxMs: 1000 };
const FETCH_LIMITS = { maxBytes: 1e6, maxMs: 1000, maxObjects: 100, maxObjectBytes: 1e6, maxInflatedBytes: 1e6, maxDeltaDepth: 50 };

describe('Clock', () => {
  it('the fake moves only when told: "six hours later" is one line', () => {
    const c = new FakeClock(Date.UTC(2026, 5, 1));
    const t0 = c.nowSeconds();
    expect(c.nowSeconds()).toBe(t0);
    c.advanceSeconds(6 * 3600);
    expect(c.nowSeconds()).toBe(t0 + 21_600);
    expect(c.nowMs()).toBe((t0 + 21_600) * 1000);
  });
  it('the system clock agrees with Date within a second', () => {
    expect(Math.abs(systemClock.nowSeconds() - Date.now() / 1000)).toBeLessThan(2);
  });
});

describe('Random', () => {
  it('the fake is deterministic by seed and the lengths are right', () => {
    expect(new FakeRandom(7).hex(8)).toBe(new FakeRandom(7).hex(8));
    expect(new FakeRandom(7).hex(8)).not.toBe(new FakeRandom(8).hex(8));
    expect(new FakeRandom(1).bytes(5)).toHaveLength(5);
    expect(new FakeRandom(1).hex(5)).toHaveLength(10);
    for (let i = 0; i < 100; i++) expect(new FakeRandom(i + 1).int(7)).toBeLessThan(7);
  });
  it('the system one gives the lengths, differs between calls, and int stays in range', () => {
    expect(systemRandom.bytes(100_000)).toHaveLength(100_000);
    expect(systemRandom.hex(16)).toMatch(/^[0-9a-f]{32}$/);
    expect(systemRandom.hex(16)).not.toBe(systemRandom.hex(16));
    const seen = new Set<number>();
    for (let i = 0; i < 300; i++) seen.add(systemRandom.int(3));
    expect([...seen].sort()).toEqual([0, 1, 2]);
    expect(() => systemRandom.int(0)).toThrow(RangeError);
  });
});

describe('Mailer', () => {
  const msg = { to: 'a@example.test', from: 'no-reply@example.test', subject: 's', text: 't', html: '<p>t</p>' };
  it('the fake keeps what was sent and can fail the next sends', async () => {
    const m = new FakeMailer();
    m.failNext({ ok: false, retryable: true, reason: 'provider_down' });
    expect(await m.send(msg)).toEqual({ ok: false, retryable: true, reason: 'provider_down' });
    expect(await m.send(msg)).toMatchObject({ ok: true });
    expect(m.sent).toHaveLength(1);
  });
});

describe('Human', () => {
  it('the fake passes, or fails with each reason, and records the purpose', async () => {
    const h = new FakeHuman();
    const req = new Request('https://seeds.test/');
    expect(await h.requireHuman(req, 'signup', { ip: '192.0.2.1' })).toEqual({ ok: true });
    for (const reason of ['missing', 'invalid', 'expired', 'replayed', 'unavailable'] as const) {
      h.mode = reason;
      expect(await h.requireHuman(req, 'list_seed', { ip: '192.0.2.1' })).toEqual({ ok: false, reason });
    }
    expect(h.calls.map((c) => c.purpose)).toEqual(['signup', 'list_seed', 'list_seed', 'list_seed', 'list_seed', 'list_seed']);
  });
});

describe('TagSource', () => {
  it('the fake serves in-memory repositories, shows a moved and a deleted tag, and fails on request', async () => {
    const s = new FakeTagSource();
    const url = 'https://git.test/dave/thing';
    s.setTags(url, [{ name: 'v1.0.0', oid: 'a'.repeat(40), commit: 'a'.repeat(40) }]);
    expect(await s.listTags(url, LIMITS)).toMatchObject({ ok: true, tags: [{ name: 'v1.0.0' }] });
    s.setTags(url, [{ name: 'v1.0.0', oid: 'b'.repeat(40), commit: 'b'.repeat(40) }]); // git tag -f
    expect(await s.listTags(url, LIMITS)).toMatchObject({ ok: true, tags: [{ commit: 'b'.repeat(40) }] });
    s.setTags(url, []); // git tag -d
    expect(await s.listTags(url, LIMITS)).toEqual({ ok: true, tags: [] });
    expect(await s.listTags('https://git.test/none', LIMITS)).toEqual({ ok: false, error: 'not_found' });
    s.failures.set(url, 'rate_limited');
    expect(await s.listTags(url, LIMITS)).toEqual({ ok: false, error: 'rate_limited' });
    expect(s.reads.get(url)).toBe(4);
  });
  it('the fake honours tags_max', async () => {
    const s = new FakeTagSource();
    s.setTags('u', ['a', 'b', 'c'].map((n) => ({ name: n, oid: n, commit: n })));
    expect(await s.listTags('u', LIMITS)).toEqual({ ok: false, error: 'too_many_tags' });
  });
});

describe('GitFetcher', () => {
  it('the fake is the real fetcher over an in-memory smart-HTTP host: it reads a skeleton, then a blob by id, and refuses an unknown want', async () => {
    const g = new FakeGitFetcher();
    const repo = new MemRepo();
    const tree = await repo.fromFiles([{ path: 'tomato.toml', content: '[seed]\nname = "dave/thing"\n' }, { path: 'src/thing.tom', content: 'x = 1\n' }]);
    const commit = await repo.commit({ tree, date: 1_700_000_000 });
    g.host.add('https://git.test/dave/thing', repo, [{ name: 'refs/tags/v1.0.0', oid: commit }]);
    const opened = await g.open('https://git.test/dave/thing', FETCH_LIMITS);
    if (!opened.ok) throw new Error('open failed');
    expect(opened.session.partialFetch).toBe(true);
    const sk = await opened.session.fetchSkeleton(commit);
    expect(sk).toMatchObject({ ok: true, skeleton: { commitOid: commit, commit: { treeOid: tree, authorDate: 1_700_000_000 } } });
    if (!sk.ok) throw new Error('skeleton failed');
    expect(sk.skeleton.blobs.size).toBe(0); // blob:none: not one blob came
    expect(sk.skeleton.trees.size).toBe(2);
    expect(await opened.session.fetchSkeleton('f'.repeat(40))).toEqual({ ok: false, error: 'want_refused' });
    expect(g.opens).toEqual(['https://git.test/dave/thing']);
    expect(await g.open('https://git.test/none', FETCH_LIMITS)).toEqual({ ok: false, error: 'not_found' });
  });
});

describe('TurnstileApi through a fake fetch that follows Cloudflare\'s published test secrets', () => {
  it('passes, fails and reports a spent token', async () => {
    const f = fakeSiteverify();
    const api = cloudflareTurnstile(f);
    expect(await api.verify({ secret: TURNSTILE_TEST_SECRET_PASS, token: 'tok', remoteIp: '192.0.2.5', idempotencyKey: 'k1' })).toEqual({ ok: true });
    expect(await api.verify({ secret: TURNSTILE_TEST_SECRET_FAIL, token: 'tok' })).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await api.verify({ secret: TURNSTILE_TEST_SECRET_SPENT, token: 'tok' })).toMatchObject({ ok: false, reason: 'replayed', errorCodes: ['timeout-or-duplicate'] });
    expect(f.calls[0]).toEqual({ url: SITEVERIFY_URL, fields: { secret: TURNSTILE_TEST_SECRET_PASS, response: 'tok', remoteip: '192.0.2.5', idempotency_key: 'k1' } });
  });
  it('treats an unreachable, failing or garbled siteverify as `unavailable` (the caller fails closed)', async () => {
    const f = fakeSiteverify();
    const api = cloudflareTurnstile(f);
    for (const mode of ['network_error', 'http_500', 'not_json'] as const) {
      f.mode = mode;
      expect(await api.verify({ secret: TURNSTILE_TEST_SECRET_PASS, token: 't' })).toMatchObject({ ok: false, reason: 'unavailable' });
    }
  });
  it('preserves the verified hostname and action and rejects a non-object response', async () => {
    const api = cloudflareTurnstile(async () => Response.json({ success: true, hostname: 'seeds.example', action: 'signup' }));
    expect(await api.verify({ secret: 'secret', token: 'token' })).toEqual({ ok: true, hostname: 'seeds.example', action: 'signup' });
    const malformed = cloudflareTurnstile(async () => Response.json(null));
    expect(await malformed.verify({ secret: 'secret', token: 'token' })).toMatchObject({ ok: false, reason: 'unavailable' });
  });
});
