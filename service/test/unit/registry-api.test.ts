import { SELF, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { handleFetch } from '../../src/app';
import { describe, expect, it } from 'vitest';
import { turnstileHuman } from '../../src/abuse/human';
import { base64url, utf8 } from '../../src/crypto/bytes';
import { sha256Hex } from '../../src/crypto/hash';
import { REGISTRY_ROUTES } from '../../src/routes/api-registry';
import { tableProblems } from '../../src/routes/guard';
import { housekeeping } from '../../src/poll/tick';
import { TURNSTILE_TEST_SECRET_FAIL, TURNSTILE_TEST_SECRET_PASS, TURNSTILE_TEST_SECRET_SPENT, TURNSTILE_TEST_SITEKEY_PASS } from '../fakes/fake-turnstile';
import { Browser, ORIGIN, all, harness, nextIp, one, signUp, type Harness } from './auth-helpers';

const API = '/api/v1';
const GIT = 'https://git.example.test/author/project.git';
const TEST_POW_HMAC_SECRET = 'TEST-ONLY-public-pow-key-for-registry-api-tests'; // public test value

async function signedIn(h: Harness) {
  const { b, username } = await signUp(h);
  const csrf = b.cookie('__Host-csrf')!;
  const write = (method: string, path: string, body?: unknown, key?: string) =>
    b.send(method, API + path, {
      ...(body === undefined ? {} : { json: body }),
      headers: { 'x-csrf-token': csrf, origin: ORIGIN, ...(key === undefined ? {} : { 'idempotency-key': key }) },
    });
  return { b, username, write };
}

function expectStatus(res: Response, status: number, h: Harness): void {
  expect(res.status, h.errors.map((e) => String((e as Error).stack ?? e)).join('\n')).toBe(status);
}

async function fixtureVersion(h: Harness, username: string, name: string, version = '1.2.0') {
  const db = h.env.DB;
  const seed = (await one<{ id: number }>('SELECT s.id FROM seeds s JOIN accounts a ON a.id = s.owner_id WHERE a.username = ? AND s.name = ?', username, name))!;
  const commit = 'a'.repeat(40);
  const tree = 'git-sha1:' + 'b'.repeat(40);
  const now = h.f.clock.nowSeconds();
  const tag = `v${version}`;
  await db.batch([
    db.prepare("INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, 'recorded')").bind(seed.id, tag, version, commit, commit, now, now),
    db.prepare(`INSERT INTO versions (seed_id, version, tag_id, is_pre, commit_oid, tree_oid, tomato_min, modules, requires, published_at, listed_at, description, license)
      VALUES (?1, ?2, (SELECT id FROM tags WHERE seed_id = ?1 AND tag = ?3), 0, ?4, ?5, '1.0', '["fixture"]', '{}', ?6, ?6, 'Fixture', 'MIT')`).bind(seed.id, version, tag, commit, tree, now),
    db.prepare("UPDATE seeds SET status = 'active', lease_until = 0, first_listed_at = ?, last_ok_poll_at = ? WHERE id = ?").bind(now, now, seed.id),
  ]);
  return { ...seed, tag, commit, tree, version };
}

describe('registry routes', () => {
  it('mounts the registry API in the configured Worker and exposes the expected methods', async () => {
    const res = await SELF.fetch(ORIGIN + '/api/v1/seeds');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ seeds: [], next: null });
    const wrong = await SELF.fetch(ORIGIN + '/api/v1/seeds', { method: 'PUT' });
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get('allow')).toBe('GET, HEAD, POST');
  });

  it('requires sessions and CSRF for every owner write and declares a rate rule for every write', async () => {
    expect(tableProblems(REGISTRY_ROUTES)).toEqual([]);
    for (const route of REGISTRY_ROUTES.filter((r) => r.stateChanging)) {
      expect(route.rate.length).toBeGreaterThan(0);
      expect(route.idempotent).toBe(true);
    }
    const h = harness();
    const { b, username } = await signedIn(h);
    for (const route of REGISTRY_ROUTES.filter((r) => r.stateChanging && r.auth === 'session-or-token')) {
      const path = route.pattern.replace(':owner', username).replace(':name', 'fixture').replace(':version', '1.2.0');
      expectStatus(await b.send(route.method, path, { noCookies: true }), 401, h);
      expectStatus(await b.send(route.method, path), 403, h);
      expectStatus(await b.send(route.method, path, { headers: { 'x-csrf-token': 'wrong' } }), 403, h);
    }
  });

  it('enforces seed ownership, bearer scope and bearer seed restrictions through the routes', async () => {
    const h = harness();
    const owner = await signedIn(h);
    const other = await signedIn(h);
    const name = 'guard-fixture';
    const full = `${owner.username}/${name}`;
    expectStatus(await owner.write('POST', '/seeds', { name, git: GIT }), 202, h);
    expectStatus(await owner.write('POST', '/seeds', { name: 'another-fixture', git: GIT }), 202, h);
    await fixtureVersion(h, owner.username, name);
    for (const [method, path, body] of [
      ['POST', `/seeds/${full}/refresh`, undefined],
      ['PUT', `/seeds/${full}/source`, { git: GIT }],
      ['DELETE', `/seeds/${full}`, undefined],
      ['POST', `/seeds/${full}/versions/1.2.0/yank`, { kind: 'bug', reason: 'Broken release' }],
      ['DELETE', `/seeds/${full}/versions/1.2.0/yank`, undefined],
      ['POST', '/names', { seed: full, name }],
    ] as const) {
      expectStatus(await other.write(method, path, body), 403, h);
    }

    const cli = new Browser(h);
    const makeToken = async (scopes: string[], seeds?: string[]) => {
      const response = await owner.write('POST', '/tokens', { label: 'Test tool', scopes, ...(seeds === undefined ? {} : { seeds }) });
      expectStatus(response, 201, h);
      const { token } = await response.json<{ token: string }>();
      return { authorization: `Bearer ${token}` };
    };
    const reader = await makeToken(['read-account']);
    const restricted = await makeToken(['publish', 'yank', 'names'], [`${owner.username}/another-fixture`]);
    const allowed = await makeToken(['publish'], [`${owner.username}/guard_fixture`]);
    expectStatus(await cli.send('POST', `${API}/seeds/${full}/refresh`, { headers: reader }), 403, h);
    expectStatus(await cli.send('POST', `${API}/seeds/${full}/refresh`, { headers: restricted }), 403, h);
    expectStatus(await cli.send('POST', `${API}/seeds/${full}/versions/1.2.0/yank`, { headers: allowed, json: { kind: 'bug', reason: 'A reason' } }), 403, h);
    expectStatus(await cli.send('POST', `${API}/names`, { headers: restricted, json: { seed: full, name } }), 403, h);
    expectStatus(await cli.send('POST', `${API}/seeds`, { headers: restricted, json: { name: 'different-fixture', git: GIT } }), 403, h);
    expectStatus(await cli.get(`${API}/me`, { headers: restricted }), 403, h);
    expectStatus(await cli.get(`${API}/me`, { headers: reader }), 200, h);
    expectStatus(await cli.send('POST', `${API}/seeds/${full}/refresh`, { headers: allowed }), 202, h);
  });

  const quotaCases = REGISTRY_ROUTES.flatMap((spec) => spec.rate.map((rule) => [rule.setting, spec, rule] as const));
  it.each(quotaCases)('%s gates the route and resets at the next window', async (setting, spec, rule) => {
    const h = harness({ settings: { [setting]: 1 }, secrets: { POW_HMAC_SECRET: TEST_POW_HMAC_SECRET } });
    const { b, username } = await signedIn(h);
    const path = spec.pattern.replace(':owner', username).replace(':name', 'absent-fixture').replace(':version', '1.0.0');
    const send = () => b.send(spec.method, path + (path.endsWith('/challenge') ? '?purpose=list_seed' : ''), {
      headers: { 'x-csrf-token': b.cookie('__Host-csrf')! },
    });
    const first = await send();
    expect(first.status).not.toBe(429);
    const throttled = await send();
    expectStatus(throttled, 429, h);
    const seconds = Number(throttled.headers.get('retry-after'));
    expect(seconds).toBeGreaterThan(0);
    expect(seconds).toBeLessThanOrEqual(rule.windowS);
    expect(await throttled.json()).toMatchObject({ error: 'rate_limited', retry_after: seconds });
    h.f.clock.advanceSeconds(seconds);
    expectStatus(await send(), first.status, h);
  });

  it.each([['rate.token_per_minute', 60], ['rate.token_burst', 1]] as const)('%s limits bearer requests and resets', async (key, interval) => {
    const h = harness({ settings: { [key]: 1 } });
    const { write, b } = await signedIn(h);
    const created = await write('POST', '/tokens', { label: 'Reader', scopes: ['read-account'] });
    expectStatus(created, 201, h);
    const { token } = await created.json<{ token: string }>();
    const send = () => b.get(`${API}/me`, { headers: { authorization: `Bearer ${token}` }, noCookies: true });
    expectStatus(await send(), 200, h);
    const limited = await send();
    expectStatus(limited, 429, h);
    expect(Number(limited.headers.get('retry-after'))).toBeLessThanOrEqual(interval);
    h.f.clock.advanceSeconds(interval);
    expectStatus(await send(), 200, h);
  });

  it('limits source moves per seed and permits another move in the next window', async () => {
    const h = harness({ settings: { 'rate.source_change_per_seed_per_day': 1 } });
    const { username, write } = await signedIn(h);
    const sourceUrl = 'https://new.example.test/public/repo';
    h.f.tagSource.setTags(sourceUrl, []);
    expectStatus(await write('POST', '/seeds', { name: 'moving-fixture', git: GIT }), 202, h);
    h.f.clock.advanceSeconds(700);
    const send = () => write('PUT', `/seeds/${username}/moving-fixture/source`, { git: sourceUrl });
    expectStatus(await send(), 200, h);
    const limited = await send();
    expectStatus(limited, 429, h);
    h.f.clock.advanceSeconds(Number(limited.headers.get('retry-after')));
    expectStatus(await send(), 200, h);
  });

  it('registers a Git pointer and replays the acknowledgement once, with the first poll queued', async () => {
    const h = harness();
    const { username, b, write } = await signedIn(h);
    h.f.jobs.take();
    const body = { name: 'fixture', git: GIT };
    const first = await write('POST', '/seeds', body, 'one-listing');
    expectStatus(first, 202, h);
    const expected = { seed: `${username}/fixture`, status: 'pending', status_url: `${API}/seeds/${username}/fixture` };
    expect(await first.json()).toEqual(expected);
    const replay = await write('POST', '/seeds', body, 'one-listing');
    expect(replay.headers.get('idempotent-replayed')).toBe('true');
    expect(await replay.json()).toEqual(expected);
    expectStatus(await write('POST', '/seeds', { ...body, git: 'https://other.example.test/r' }, 'one-listing'), 422, h);
    expect(h.f.jobs.take().filter((job) => job.kind === 'poll')).toHaveLength(1);
    expect(h.f.human.calls.filter((c) => c.purpose === 'list_seed')).toHaveLength(1);
    expect(await (await b.get(expected.status_url)).json()).toMatchObject({ git: GIT, index_serial: null, versions: [] });
    expectStatus(await write('POST', '/seeds', { ...body, name: 'another-fixture', commit: 'a'.repeat(40) }), 400, h);
  });

  it('enforces the default cap and a live setting change, and lifts the cap after verification', async () => {
    const h = harness();
    const { username, write } = await signedIn(h);
    const account = (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!;
    const stmt = 'INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, ?, ?, ?, ?, 1)';
    await h.env.DB.batch(Array.from({ length: 25 }, (_, i) => h.env.DB.prepare(stmt).bind(account.id, `fixture-${i}`, `fixture_${i}`, GIT, GIT)));
    const res = await write('POST', '/seeds', { name: 'cap-fixture', git: GIT });
    expectStatus(res, 403, h);
    expect(await res.json()).toMatchObject({ error: 'package_cap_reached', cap: 25, used: 25, verify_url: `${ORIGIN}/account/verify` });
    await h.env.DB.prepare('UPDATE accounts SET verified_at = 100 WHERE id = ?').bind(account.id).run();
    expectStatus(await write('POST', '/seeds', { name: 'cap-fixture', git: GIT }), 202, h);
    await h.env.DB.prepare('UPDATE accounts SET verified_at = NULL WHERE id = ?').bind(account.id).run();
    h.settings.package_cap = 26;
    const second = await write('POST', '/seeds', { name: 'other-fixture', git: GIT });
    expectStatus(second, 403, h);
    expect(await second.json()).toMatchObject({ cap: 26, used: 26 });
  });

  it('serializes simultaneous requests carrying the same idempotency key', async () => {
    const h = harness({ settings: { 'rate.list_seed_per_ip_per_day': 50 } });
    const { write } = await signedIn(h);
    const responses = await Promise.all(Array.from({ length: 10 }, () => write('POST', '/seeds', { name: 'concurrent', git: GIT }, 'concurrent-key')));
    expect(responses.map((r) => r.status).every((s) => s === 202 || s === 409)).toBe(true);
    expectStatus(await write('POST', '/seeds', { name: 'concurrent', git: GIT }, 'concurrent-key'), 202, h);
    expect(h.f.jobs.take().filter((job) => job.kind === 'poll')).toHaveLength(1);
  });

  it('coalesces 100 asks under the existing poll lease and queues nothing for bad or unlisted input', async () => {
    const h = harness();
    const { username, write } = await signedIn(h);
    expectStatus(await write('POST', '/seeds', { name: 'fixture', git: GIT }), 202, h);
    h.f.jobs.take();
    h.f.clock.advanceSeconds(700);
    const payload = { seed: `${username}/fixture`, version: '2.0.0' };
    const send = (json: unknown) => new Browser(h, nextIp()).send('POST', `${API}/ask`, { json });
    expectStatus(await send({ ...payload, version: '2' }), 400, h);
    expectStatus(await send({ ...payload, seed: `${username}/unknown-fixture` }), 404, h);
    expect(h.f.jobs.take()).toHaveLength(0);
    const answers = await Promise.all(Array.from({ length: 100 }, () => send(payload)));
    answers.forEach((res) => expectStatus(res, 202, h));
    expect(h.f.jobs.take()).toEqual([expect.objectContaining({ kind: 'poll', reason: 'ask', want: '2.0.0' })]);
  });

  it('verifies recorded pointers on moves, appends yank leaves and queues notices, and withdraws only empty seeds', async () => {
    const h = harness({ settings: { 'rate.source_change_per_seed_per_day': 5 } });
    const { username, write } = await signedIn(h);
    expectStatus(await write('POST', '/seeds', { name: 'fixture', git: GIT }), 202, h);
    const v = await fixtureVersion(h, username, 'fixture');
    const path = `/seeds/${username}/fixture`;
    const destination = 'https://new.example.test/public/repo';
    h.f.tagSource.setTags(destination, []);
    expectStatus(await write('PUT', `${path}/source`, { git: destination }), 409, h);
    h.f.tagSource.setTags(destination, [{ name: v.tag, oid: v.commit, commit: v.commit }]);
    expectStatus(await write('PUT', `${path}/source`, { git: destination, subdir: 'other' }), 409, h);
    expectStatus(await write('PUT', `${path}/source`, { git: destination }, 'move'), 200, h);
    expect((await write('PUT', `${path}/source`, { git: destination }, 'move')).headers.get('idempotent-replayed')).toBe('true');
    expectStatus(await write('DELETE', path), 409, h);
    const yank = `${path}/versions/${v.version}/yank`;
    const reason = { kind: 'bug', reason: 'Broken release' };
    expectStatus(await write('POST', yank, reason, 'yank'), 200, h);
    expect((await write('POST', yank, reason, 'yank')).headers.get('idempotent-replayed')).toBe('true');
    expectStatus(await write('DELETE', yank, undefined, 'unyank'), 200, h);
    expect((await write('DELETE', yank, undefined, 'unyank')).headers.get('idempotent-replayed')).toBe('true');
    expect(await all('SELECT kind FROM log_entries WHERE seed_id = ? ORDER BY idx', v.id)).toEqual([{ kind: 'yank' }, { kind: 'unyank' }]);
    expect(await all("SELECT kind FROM notices WHERE account_id = (SELECT id FROM accounts WHERE username = ?) AND kind = 'owner_yank_changed'", username)).toHaveLength(2);
    expectStatus(await write('POST', '/seeds', { name: 'withdraw-fixture', git: GIT }), 202, h);
    const withdraw = `/seeds/${username}/withdraw-fixture`;
    expectStatus(await write('DELETE', withdraw, undefined, 'withdraw'), 200, h);
    expect((await write('DELETE', withdraw, undefined, 'withdraw')).headers.get('idempotent-replayed')).toBe('true');
    expectStatus(await new Browser(h).get(API + withdraw), 404, h);
  });

  it('follows the signed yank and unyank in catalog, latest version and dependents', async () => {
    const h = harness();
    const { username, write } = await signedIn(h);
    const db = h.env.DB;
    for (const name of ['target-fixture', 'used-by-fixture']) {
      expectStatus(await write('POST', '/seeds', { name, git: GIT }), 202, h);
      const v = await fixtureVersion(h, username, name);
      await db.prepare("INSERT INTO log_entries (idx,kind,seed_id,version,leaf,leaf_hash,at) VALUES ((SELECT COALESCE(MAX(idx)+1,0) FROM log_entries),'version',?,?,'fixture','fixture',?)")
        .bind(v.id, v.version, h.f.clock.nowSeconds()).run();
      if (name === 'used-by-fixture') {
        await db.prepare(`INSERT INTO dependencies (version_id, dep_key, dep_name, min_version, kind)
          SELECT id, ?, ?, '1.0.0', 'seeds' FROM versions WHERE seed_id = ?`).bind(`${username}/target_fixture`, `${username}/target-fixture`, v.id).run();
      }
    }
    const cli = new Browser(h);
    const both = async (visible: boolean) => {
      const catalog = await cli.get(`${API}/seeds?q=${username}/used-by-fixture`);
      expect((await catalog.json<{ seeds: unknown[] }>()).seeds).toHaveLength(visible ? 1 : 0);
      const detail = await cli.get(`${API}/seeds/${username}/used-by-fixture`);
      expect(await detail.json()).toMatchObject({ latest: visible ? '1.2.0' : null });
      const usedBy = await cli.get(`${API}/seeds/${username}/target-fixture/dependents`);
      expect(await usedBy.json()).toMatchObject({ count: visible ? 1 : 0 });
    };
    const signed = (serial: number) => db.prepare('UPDATE index_state SET serial = ?, log_size = (SELECT MAX(idx)+1 FROM log_entries) WHERE id = 1').bind(serial).run();
    const path = `/seeds/${username}/used-by-fixture/versions/1.2.0/yank`;
    await signed(1);
    await both(true);
    expectStatus(await write('POST', path, { kind: 'bug', reason: 'Broken release' }), 200, h);
    await both(true);
    await signed(2);
    await both(false);
    expectStatus(await write('DELETE', path), 200, h);
    await both(false);
    await signed(3);
    await both(true);
  });

  it('replays refresh, asks and short-name requests and releases without granting a name', async () => {
    const h = harness();
    const { b, username, write } = await signedIn(h);
    expectStatus(await write('POST', '/seeds', { name: 'name-fixture', git: GIT }), 202, h);
    const v = await fixtureVersion(h, username, 'name-fixture');
    const full = `${username}/name-fixture`;
    const db = h.env.DB;
    await db.batch([
      db.prepare("INSERT INTO log_entries (idx,kind,seed_id,version,leaf,leaf_hash,at) VALUES ((SELECT COALESCE(MAX(idx)+1,0) FROM log_entries),'version',?,?,'fixture','fixture',?)")
        .bind(v.id, v.version, h.f.clock.nowSeconds()),
      db.prepare('UPDATE index_state SET serial = 1, log_size = (SELECT MAX(idx)+1 FROM log_entries) WHERE id = 1'),
    ]);
    const name = { seed: full, name: 'name-fixture' };
    const request = await write('POST', '/names', name, 'request-name');
    expectStatus(request, 202, h);
    const { id } = await request.json<{ id: string }>();
    expect((await write('POST', '/names', name, 'request-name')).headers.get('idempotent-replayed')).toBe('true');
    expect(await (await b.get(`${API}/names`)).json()).toEqual({ names: [{ id, ...name, status: 'open', reason: null }] });
    expectStatus(await write('DELETE', `/names?id=${id}`, undefined, 'release-name'), 200, h);
    expect((await write('DELETE', `/names?id=${id}`, undefined, 'release-name')).headers.get('idempotent-replayed')).toBe('true');
    expect(await (await b.get(`${API}/names`)).json()).toMatchObject({ names: [{ id, status: 'released' }] });
    expect(await (await b.get(`${API}/me`)).json()).toMatchObject({ username, cap: { used: 1 }, seeds: [{ seed: full, versions: 1 }] });
    h.f.jobs.take();
    expectStatus(await write('POST', `/seeds/${full}/refresh`, undefined, 'refresh'), 202, h);
    expect((await write('POST', `/seeds/${full}/refresh`, undefined, 'refresh')).headers.get('idempotent-replayed')).toBe('true');
    const ask = () => b.send('POST', `${API}/ask`, { json: { seed: full, version: '2.0.0' }, headers: { 'idempotency-key': 'ask' } });
    expectStatus(await ask(), 202, h);
    expect((await ask()).headers.get('idempotent-replayed')).toBe('true');
    expect(h.f.jobs.take().filter((job) => job.kind === 'poll')).toHaveLength(1);
  });

  it('answers a stale status read before its background refresh finishes and ignores HEAD', async () => {
    const h = harness({ settings: { view_refresh_after_s: 60 } });
    const { username, write } = await signedIn(h);
    expectStatus(await write('POST', '/seeds', { name: 'stale-fixture', git: GIT }), 202, h);
    await fixtureVersion(h, username, 'stale-fixture');
    h.f.clock.advanceSeconds(1_000);
    h.f.jobs.take();
    const url = `${ORIGIN}${API}/seeds/${username}/stale-fixture`;
    const head = createExecutionContext();
    expectStatus(await handleFetch(new Request(url, { method: 'HEAD' }), h.env, h.f.deps, head), 200, h);
    await waitOnExecutionContext(head);
    expect(h.f.jobs.take()).toEqual([]);
    const context = createExecutionContext();
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    const send = h.f.deps.jobs.send.bind(h.f.deps.jobs);
    h.f.deps.jobs.send = async (messages, options) => {
      await promise;
      await send(messages, options);
    };
    try {
      const response = await handleFetch(new Request(url), h.env, h.f.deps, context);
      expectStatus(response, 200, h);
      expect(h.f.jobs.take()).toEqual([]);
    } finally {
      resolve();
      await waitOnExecutionContext(context);
    }
    expect(h.f.jobs.take()).toEqual([expect.objectContaining({ kind: 'poll', reason: 'view' })]);
  });

  it('accepts text-only verification evidence, retires it, and keeps reports private', async () => {
    const h = harness({ settings: { evidence_retention_days: 0 } });
    const { username, write } = await signedIn(h);
    const payload = { kinds: ['domain'], text: 'A profile', links: ['https://profile.example.test'] };
    expectStatus(await write('POST', '/verification', { ...payload, file: 'anything' }), 400, h);
    expectStatus(await write('POST', '/verification', payload, 'verification'), 202, h);
    expect((await write('POST', '/verification', payload, 'verification')).headers.get('idempotent-replayed')).toBe('true');
    expectStatus(await write('POST', '/verification', payload), 409, h);
    await h.env.DB.prepare("UPDATE verification_requests SET status = 'approved', decided_at = ? WHERE account_id = (SELECT id FROM accounts WHERE username = ?)")
      .bind(h.f.clock.nowSeconds(), username).run();
    await housekeeping(h.f.deps, h.env);
    expect(await one(`SELECT evidence_text, links, domain_challenge FROM verification_requests WHERE account_id =
      (SELECT id FROM accounts WHERE username = ?)`, username)).toEqual({ evidence_text: null, links: null, domain_challenge: null });
    expect(await all("SELECT name FROM sqlite_master WHERE type = 'table' AND upper(sql) LIKE '% BLOB %'")).toEqual([]);
    expectStatus(await write('POST', '/seeds', { name: 'report-fixture', git: GIT }), 202, h);
    const b = new Browser(h);
    const report = { seed: `${username}/report-fixture`, kind: 'other', text: 'A problem', contact: 'private-contact' };
    const first = await b.send('POST', `${API}/reports`, { json: report, headers: { 'idempotency-key': 'report' } });
    expectStatus(first, 202, h);
    expect(await first.json()).toMatchObject({ id: expect.any(String), status: 'open' });
    expect((await b.send('POST', `${API}/reports`, { json: report, headers: { 'idempotency-key': 'report' } })).headers.get('idempotent-replayed')).toBe('true');
    expectStatus(await b.get(`${API}/reports`), 405, h);
  });
});

async function solve(b: Browser, purpose: string): Promise<string> {
  const offer = await (await b.get(`${API}/challenge?purpose=${purpose}`)).json<{ salt: string; challenge: string; signature: string; maxnumber: number }>();
  for (let number = 0; number <= offer.maxnumber; number++) {
    if (await sha256Hex(offer.salt + number) === offer.challenge) {
      return base64url(utf8(JSON.stringify({ salt: offer.salt, challenge: offer.challenge, signature: offer.signature, number })));
    }
  }
  throw new Error('No solution within the advertised bound.');
}

describe('human verification', () => {
  it('uses the published Turnstile test values and fails closed for sign-up and listing', async () => {
    for (const [secret, mode, expected] of [
      [TURNSTILE_TEST_SECRET_PASS, 'normal', 'ok'],
      [TURNSTILE_TEST_SECRET_FAIL, 'normal', 'invalid'],
      [TURNSTILE_TEST_SECRET_SPENT, 'normal', 'replayed'],
      [TURNSTILE_TEST_SECRET_PASS, 'network_error', 'unavailable'],
    ] as const) {
      const h = harness({ settings: { 'turnstile.site_key': TURNSTILE_TEST_SITEKEY_PASS }, secrets: { TURNSTILE_SECRET: secret } });
      const human = turnstileHuman(h.env, h.f.deps.loadSettings, () => ({
        verify: async (input) => {
          const result = await h.f.deps.turnstile.verify(input);
          return result.ok ? { ...result, hostname: 'seeds.test', action: input.token } : result;
        },
      }), h.f.deps);
      h.f.siteverify.mode = mode;
      for (const purpose of ['signup', 'list_seed'] as const) {
        const request = new Request(ORIGIN, { method: 'POST', body: new URLSearchParams({ 'cf-turnstile-response': purpose }) });
        expect(await human.requireHuman(request, purpose, { ip: '192.0.2.1' })).toEqual(expected === 'ok' ? { ok: true } : { ok: false, reason: expected });
      }
    }
  });

  it('checks proof-of-work purpose, expiry and integrity, and accepts each proof once', async () => {
    const h = harness({ settings: { 'pow.maxnumber': 8, 'pow.ttl_s': 10 }, secrets: { POW_HMAC_SECRET: TEST_POW_HMAC_SECRET } });
    const human = turnstileHuman(h.env, h.f.deps.loadSettings, () => h.f.deps.turnstile, h.f.deps);
    const b = new Browser(h);
    const proof = await solve(b, 'list_seed');
    const check = (value: string, purpose: 'list_seed' | 'report') => human.requireHuman(new Request(ORIGIN, { headers: { 'pow-solution': value } }), purpose, { ip: '192.0.2.9' });
    expect(await check(proof, 'report')).toEqual({ ok: false, reason: 'invalid' });
    const edited = proof.slice(0, Math.floor(proof.length / 2)) + 'AA' + proof.slice(Math.floor(proof.length / 2) + 2);
    expect(await check(edited, 'list_seed')).toEqual({ ok: false, reason: 'invalid' });
    expect(await check(proof, 'list_seed')).toEqual({ ok: true });
    expect(await check(proof, 'list_seed')).toEqual({ ok: false, reason: 'replayed' });
    const expired = await solve(b, 'list_seed');
    h.f.clock.advanceSeconds(11);
    expect(await check(expired, 'list_seed')).toEqual({ ok: false, reason: 'expired' });
  });
});
