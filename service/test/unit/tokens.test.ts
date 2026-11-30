// Stage 5 acceptance 5 (tokens) and 6 (device login), and the safety notice of a new token (19).
import { describe, expect, it } from 'vitest';
import { apiTokenWellFormed } from '../../src/auth/credentials';
import { authenticateBearer, requireScope } from '../../src/auth/tokens';
import { ApiError } from '../../src/errors';
import { Browser, all, harness, one, signUp, type Harness } from './auth-helpers';

const DAY = 86_400;

async function bearer(h: Harness, token: string) {
  return authenticateBearer(await h.svc(), new Request('https://seeds.test/api/v1/x', { headers: { authorization: `Bearer ${token}` } }));
}

async function status(p: Promise<unknown>): Promise<number | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof ApiError) return e.status;
    throw e;
  }
}

async function makeToken(b: Browser, body: Record<string, unknown>): Promise<Response> {
  const csrf = b.cookie('__Host-csrf')!;
  return b.send('POST', '/api/v1/tokens', { json: body, headers: { 'x-csrf-token': csrf } });
}

describe('API tokens (acceptance 5)', () => {
  it('a token is shown once, stored only as a hash, scoped, seed-limited, and expires', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const res = await makeToken(b, { label: 'ci', scopes: ['publish'], seeds: [`${username}/thing`], ttl_days: 10 });
    expect(res.status).toBe(201);
    const made = (await res.json()) as { token: string; prefix: string; id: string; scopes: string[]; seeds: string[]; expires_at: number };
    expect(made.token).toMatch(/^tsd_[A-Z2-7]{52}[A-Z2-7]{8}$/);
    expect(await apiTokenWellFormed(made.token)).toBe(true);
    expect(made.prefix).toBe(made.token.slice(0, 12));

    // stored hashed: no column of the table holds the token or anything a person could use
    const rows = await all<Record<string, unknown>>('SELECT * FROM api_tokens');
    const text = JSON.stringify(rows);
    expect(text).not.toContain(made.token);
    expect(text).not.toContain(made.token.slice(4, 30));

    // the list never shows it again
    const list = await b.get('/api/v1/tokens');
    expect(JSON.stringify(await list.json())).not.toContain(made.token);

    // scoped and seed-limited
    const p = await bearer(h, made.token);
    expect(p).toMatchObject({ kind: 'token', username, scopes: ['publish'], seeds: [`${username}/thing`] });
    expect(() => requireScope(p!, 'publish', `${username}/thing`)).not.toThrow();
    expect(() => requireScope(p!, 'publish', `${username}/other`)).toThrow(/limited to other seeds/);
    expect(() => requireScope(p!, 'yank')).toThrow(/scope/);
    // a typo (bad checksum), a revoked or an unknown token: the same 401
    const typo = made.token.slice(0, -1) + (made.token.endsWith('A') ? 'B' : 'A');
    expect(await status(bearer(h, typo))).toBe(401);
    // expires
    h.f.clock.advanceSeconds(11 * DAY);
    expect(await status(bearer(h, made.token))).toBe(401);
  });

  it('a token cannot make a token, list tokens or revoke one (403 session_required)', async () => {
    const h = harness();
    const { b } = await signUp(h);
    const made = (await (await makeToken(b, { label: 'x', scopes: ['read-account'] })).json()) as { token: string };
    const cli = new Browser(h);
    for (const [method, path] of [['POST', '/api/v1/tokens'], ['GET', '/api/v1/tokens'], ['DELETE', '/api/v1/tokens?id=0000000000000000']] as const) {
      const res = await cli.send(method, path, { headers: { authorization: `Bearer ${made.token}` }, ...(method === 'POST' ? { json: { label: 'y', scopes: ['publish'] } } : {}) });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe('session_required');
    }
    // a token in a query string is never read
    expect((await cli.get(`/api/v1/tokens?token=${made.token}`)).status).toBe(401);
  });

  it('revoking deletes the token (it is then simply unknown) and frees its place; the account may hold at most tokens_per_account', async () => {
    const h = harness({ settings: {} });
    const { b } = await signUp(h);
    await h.env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('tokens_per_account', '3', 1) ON CONFLICT (key) DO UPDATE SET value = '3'").run();
    const made: Array<{ id: string; token: string }> = [];
    for (let i = 0; i < 3; i++) made.push((await (await makeToken(b, { label: `t${i}`, scopes: ['publish'] })).json()) as { id: string; token: string });
    const fourth = await makeToken(b, { label: 't3', scopes: ['publish'] });
    expect(fourth.status).toBe(429);
    expect(((await fourth.json()) as { error: string }).error).toBe('token_limit_reached');
    const del = await b.send('DELETE', `/api/v1/tokens?id=${made[0]!.id}`, { headers: { 'x-csrf-token': b.cookie('__Host-csrf')! } });
    expect(await del.json()).toEqual({ id: made[0]!.id, revoked: true });
    expect(await status(bearer(h, made[0]!.token))).toBe(401);
    expect((await makeToken(b, { label: 't4', scopes: ['publish'] })).status).toBe(201);
    await h.env.DB.prepare("DELETE FROM settings WHERE key = 'tokens_per_account'").run();
  });

  it('refuses bad fields: no scope, an unknown scope, a seed of another owner, a life past token_max_ttl_days', async () => {
    const h = harness();
    const { b } = await signUp(h);
    for (const body of [{ label: 'x', scopes: [] }, { label: 'x', scopes: ['admin'] }, { label: 'x', scopes: ['publish'], seeds: ['someone/else'] }, { label: 'x', scopes: ['publish'], ttl_days: 731 }, { scopes: ['publish'] }]) {
      const res = await makeToken(b, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('a new token queues its safety notice in the same transaction: name, scopes, expiry, never the token (acceptance 19)', async () => {
    const h = harness();
    const { b, email } = await signUp(h);
    const made = (await (await makeToken(b, { label: 'laptop', scopes: ['publish', 'yank'] })).json()) as { token: string };
    await h.drainMail();
    const mail = h.f.mailer.to(email).find((m) => m.subject.includes('new API token'));
    expect(mail?.text).toContain('laptop');
    expect(mail?.text).toContain('publish, yank');
    expect(mail?.text).not.toContain(made.token);
    expect(mail?.text).not.toContain(made.token.slice(0, 12));
    expect(await one("SELECT status FROM notices WHERE kind = 'token_created' ORDER BY id DESC LIMIT 1")).toEqual({ status: 'sent' });
    expect(await one("SELECT action FROM audit_log WHERE action = 'notice.sent' ORDER BY id DESC LIMIT 1")).toEqual({ action: 'notice.sent' });
  });
});

/** The command's side of device login: start, then poll as `tomato seed login` would. */
class FakeCli {
  constructor(readonly b: Browser) {}
  async start(scopes: string[], label = 'laptop'): Promise<{ device_code: string; user_code: string; interval: number; expires_in: number; verification_uri: string }> {
    const res = await this.b.send('POST', '/api/v1/device', { json: { scopes, label }, noCookies: true });
    expect(res.status).toBe(200);
    return (await res.json()) as never;
  }
  async poll(deviceCode: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await this.b.send('POST', '/api/v1/device/token', { json: { device_code: deviceCode }, noCookies: true });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }
}

async function approve(person: Browser, userCode: string, decision: 'approve' | 'deny'): Promise<Response> {
  const page = await person.get(`/device?code=${encodeURIComponent(userCode)}`);
  const html = await page.text();
  expect(html).toContain('scopes');
  const code = /name="code" value="([^"]+)"/.exec(html)![1]!;
  return person.postForm('/device', { csrf: person.cookie('__Host-csrf')!, code, decision });
}

describe('device login end to end (acceptance 6)', () => {
  it('pending, slow_down, approve, the token once, then nothing', async () => {
    const h = harness();
    const { b: person, username } = await signUp(h);
    const cli = new FakeCli(new Browser(h));
    const start = await cli.start(['publish']);
    expect(start.user_code).toMatch(/^[A-Z2]{4}-[A-Z2]{4}$/);
    expect(start.verification_uri).toBe('https://seeds.test/device');
    expect(start.interval).toBe(5);
    expect(start.expires_in).toBe(600);
    // only hashes are stored
    const row = JSON.stringify(await all('SELECT * FROM device_codes'));
    expect(row).not.toContain(start.device_code);
    expect(row).not.toContain(start.user_code.replace('-', ''));

    expect(await cli.poll(start.device_code)).toMatchObject({ status: 400, body: { error: 'authorization_pending' } });
    // polling again at once is too fast: slow_down, and the interval grows by 5 s
    expect(await cli.poll(start.device_code)).toMatchObject({ status: 400, body: { error: 'slow_down', interval: 10 } });
    h.f.clock.advanceSeconds(10);
    expect(await cli.poll(start.device_code)).toMatchObject({ body: { error: 'authorization_pending' } });

    // the person approves in a signed-in browser, seeing the scopes; typing the code in lower case with a space works
    expect((await approve(person, start.user_code.toLowerCase().replace('-', ' '), 'approve')).status).toBe(200);
    h.f.clock.advanceSeconds(10);
    const done = await cli.poll(start.device_code);
    expect(done.status).toBe(200);
    const token = done.body.token as string;
    expect(token).toMatch(/^tsd_/);
    expect(done.body.scopes).toEqual(['publish']);
    expect(await bearer(h, token)).toMatchObject({ username, scopes: ['publish'] });
    // once: the next poll gets nothing
    h.f.clock.advanceSeconds(10);
    expect(await cli.poll(start.device_code)).toMatchObject({ body: { error: 'expired_token' } });
    // the token is stored hashed, named by the machine's label, and its safety notice is queued
    expect(JSON.stringify(await all('SELECT * FROM api_tokens'))).not.toContain(token);
    expect(await one("SELECT label FROM api_tokens WHERE prefix = ?", token.slice(0, 12))).toEqual({ label: 'laptop' });
  });

  it('denied: access_denied; expired: expired_token; a wrong code approves nothing', async () => {
    const h = harness();
    const { b: person } = await signUp(h);
    const cli = new FakeCli(new Browser(h));
    const a = await cli.start(['yank']);
    expect((await approve(person, a.user_code, 'deny')).status).toBe(200);
    expect(await cli.poll(a.device_code)).toMatchObject({ body: { error: 'access_denied' } });
    const b = await cli.start(['yank']);
    h.f.clock.advanceSeconds(601);
    expect(await cli.poll(b.device_code)).toMatchObject({ body: { error: 'expired_token' } });
    const wrong = await person.postForm('/device', { csrf: person.cookie('__Host-csrf')!, code: 'BBBBBBBB', decision: 'approve' });
    expect(wrong.status).toBe(400);
    expect(await cli.poll('x'.repeat(43))).toMatchObject({ body: { error: 'expired_token' } });
  });

  it('the approval page needs a signed-in browser, and starting a device login is limited per IP', async () => {
    const h = harness({ settings: { 'rate.device_per_ip_per_hour': 2 } });
    const anon = new Browser(h);
    expect((await anon.get('/device')).status).toBe(303);
    const cli = new FakeCli(new Browser(h));
    await cli.start(['publish']);
    await cli.start(['publish']);
    const third = await cli.b.send('POST', '/api/v1/device', { json: { scopes: ['publish'] }, noCookies: true });
    expect(third.status).toBe(429);
  });
});
