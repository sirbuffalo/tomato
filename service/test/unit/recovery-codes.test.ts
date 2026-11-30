// Stage 6 acceptance 2: a recovery code works once. Ten codes are shown once (when the account is made, and when a new set is asked for), each at least
// 100 random bits, stored only as SHA-256 (S2).
import { describe, expect, it } from 'vitest';
import { canonicalRecoveryCode, displayRecoveryCode, newRecoveryCode } from '../../src/auth/recovery-codes';
import { sha256Hex } from '../../src/crypto/hash';
import { guardFailure, recoveryCodeUnused } from '../../src/db/guard';
import { FakeRandom } from '../fakes/fake-random';
import { Browser, all, codesOn, harness, one, signUp, type Harness } from './auth-helpers';
import { csrfOf } from './passkey-helpers';
import { finishSignupForm, oidcRound, providerHarness } from './provider-helpers';

const REFUSED = 'That sign-in could not be completed. Start again from the sign-in page.';
const accountId = async (username: string): Promise<number> => (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!.id;

async function useCode(h: Harness, code: string, ip?: string): Promise<{ res: Response; b: Browser }> {
  const b = new Browser(h, ip);
  const csrf = await b.csrf('/signin/recovery');
  return { res: await b.postForm('/signin/recovery', { csrf, code }), b };
}

describe('the codes', () => {
  it('are at least 100 random bits, typed in groups, and read back whatever the case, spaces and hyphens', () => {
    const random = new FakeRandom(5);
    const code = newRecoveryCode(random, 20);
    expect(code).toMatch(/^[A-Z2-7]{20}$/);
    expect(displayRecoveryCode(code)).toMatch(/^[A-Z2-7]{5}(-[A-Z2-7]{5}){3}$/);
    expect(canonicalRecoveryCode(` ${displayRecoveryCode(code).toLowerCase()} `)).toBe(code);
    expect(canonicalRecoveryCode(code.split('').join(' '))).toBe(code);
    expect(newRecoveryCode(random, 23)).toHaveLength(23);
    for (const bad of ['', code.slice(1), `${code}0`, 'x'.repeat(200), `${code.slice(0, -1)}!`]) expect(canonicalRecoveryCode(bad), bad).toBeNull();
  });

  it('the setting cannot make them shorter than 100 bits', async () => {
    const h = harness({ settings: { recovery_code_chars: 8 } });
    const { codes } = await signUp(h);
    for (const c of codes) expect(c.replaceAll('-', '')).toHaveLength(20);
  });

  it('a new account is shown ten of them once; no table and no log line holds one', async () => {
    const h = harness();
    const { b, username, codes } = await signUp(h);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    const id = await accountId(username);
    const rows = await all<{ code_hash: string; used_at: number | null }>('SELECT code_hash, used_at FROM recovery_codes WHERE account_id = ?', id);
    expect(rows).toHaveLength(10);
    expect(rows.map((r) => r.code_hash).sort()).toEqual((await Promise.all(codes.map((c) => sha256Hex(c.replaceAll('-', ''))))).sort());
    expect(codesOn(await (await b.get('/account')).text())).toEqual([]);
    const tables = await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
    let dump = h.f.log.lines.join('\n');
    for (const t of tables) dump += JSON.stringify(await all(`SELECT * FROM ${t.name}`));
    for (const c of codes) {
      expect(dump).not.toContain(c);
      expect(dump).not.toContain(c.replaceAll('-', ''));
    }
  });

  it('a provider sign-up is shown its codes too', async () => {
    const h = await providerHarness();
    const b = new Browser(h);
    const cb = await oidcRound(h, b, 'google', { sub: 'g-recovery', email: 'recovery.codes@mail.example.test', emailVerified: true });
    expect(cb.headers.get('location')).toBe('/auth/signup/provider');
    const made = await finishSignupForm(b, 'seashell-harbor');
    expect(made.status).toBe(200);
    const codes = codesOn(await made.text());
    expect(codes).toHaveLength(10);
    expect((await b.get('/account')).status).toBe(200);
    expect((await useCode(h, codes[3]!)).res.status).toBe(303);
  });
});

describe('signing in with a recovery code (acceptance 2)', () => {
  it('works once: the first use signs in, the second is refused, the other codes still work', async () => {
    const h = harness();
    const { username, email, codes } = await signUp(h);
    const id = await accountId(username);
    const first = await useCode(h, codes[0]!.toLowerCase());
    expect(first.res.status).toBe(303);
    expect(first.res.headers.get('location')).toBe('/account');
    const page = await (await first.b.get('/account')).text();
    expect(page).toContain(`<strong>${username}</strong>`);
    expect(page).toContain('9 unused');
    const second = await useCode(h, codes[0]!);
    expect(second.res.status).toBe(403);
    expect(await second.res.text()).toContain(REFUSED);
    expect(second.b.cookie('__Host-session')).toBeUndefined();
    expect((await useCode(h, codes[1]!)).res.status).toBe(303);
    expect(await all("SELECT 1 AS x FROM audit_log WHERE action = 'signin.recovery_code' AND target = ?", `account:${id}`)).toHaveLength(2);
    await h.drainMail();
    const notices = h.f.mailer.to(email).filter((mail) => mail.subject === 'A recovery code was used to sign in');
    expect(notices).toHaveLength(2);
    expect(notices[0]?.text).toContain('left after that sign-in: 9');
    expect(notices[1]?.text).toContain('left after that sign-in: 8');
    expect(notices[1]?.text).toContain('make new recovery codes');
    expect(notices.every((mail) => codes.every((code) => !mail.text.includes(code)))).toBe(true);
    expect(await one('SELECT used_at FROM recovery_codes WHERE account_id = ? AND used_at IS NOT NULL LIMIT 1', id)).toEqual({ used_at: h.f.clock.nowSeconds() });
  });

  it('two uses at the same moment make one session', async () => {
    const h = harness();
    const { username, codes } = await signUp(h);
    const id = await accountId(username);
    const count = async (): Promise<number> => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE account_id = ?', id))!.n;
    const before = await count();
    const two = [new Browser(h), new Browser(h)];
    const tokens = await Promise.all(two.map((b) => b.csrf('/signin/recovery')));
    const answers = await Promise.all(two.map((b, i) => b.postForm('/signin/recovery', { csrf: tokens[i]!, code: codes[2]! })));
    expect(answers.map((a) => a.status).sort()).toEqual([303, 403]);
    expect(await count()).toBe(before + 1);
    // the guard itself: a batch for a code that is used writes nothing
    const usedRow = (await one<{ id: number; code_hash: string }>('SELECT id, code_hash FROM recovery_codes WHERE account_id = ? AND used_at IS NOT NULL', id))!;
    const used = usedRow.id;
    const failure = await h.env.DB.batch([recoveryCodeUnused(h.env.DB, used, usedRow.code_hash), h.env.DB.prepare('UPDATE recovery_codes SET used_at = 1 WHERE id = ?').bind(used)]).then(() => null, (e: unknown) => guardFailure(e));
    expect(failure).toBe('code');
    expect((await one<{ used_at: number }>('SELECT used_at FROM recovery_codes WHERE id = ?', used))!.used_at).not.toBe(1);
  });

  it('answers the same for a wrong, a malformed, a used code and a suspended account, which keeps its code', async () => {
    const h = harness();
    const { username, codes } = await signUp(h);
    await useCode(h, codes[0]!);
    await h.env.DB.prepare("UPDATE accounts SET status = 'suspended' WHERE username = ?").bind(username).run();
    const answers = [await useCode(h, 'AAAAA-AAAAA-AAAAA-AAAAA'), await useCode(h, 'nonsense'), await useCode(h, codes[0]!), await useCode(h, codes[1]!)];
    const bodies = await Promise.all(answers.map(async (a) => `${a.res.status} ${(await a.res.text()).replace(/nonce="[^"]*"/g, '')}`));
    expect(new Set(bodies).size).toBe(1);
    expect(bodies[0]).toContain('403');
    await h.env.DB.prepare("UPDATE accounts SET status = 'active' WHERE username = ?").bind(username).run();
    expect((await useCode(h, codes[1]!)).res.status).toBe(303);
  });

  it('is limited per address', async () => {
    const h = harness({ settings: { 'rate.recovery_code_per_ip_per_hour': 3 } });
    const { codes } = await signUp(h);
    for (let i = 0; i < 3; i++) expect((await useCode(h, 'AAAAA-AAAAA-AAAAA-AAAAA', '192.0.2.77')).res.status).toBe(403);
    expect((await useCode(h, codes[0]!, '192.0.2.77')).res.status).toBe(429);
    expect((await useCode(h, codes[0]!, '192.0.2.78')).res.status).toBe(303);
  });
});

describe('a new set', () => {
  it('replaces every old code, needs a recent sign-in, and sends a safety notice', async () => {
    const h = harness();
    const { b, username, email, codes } = await signUp(h);
    const res = await b.postForm('/account/recovery-codes', { csrf: csrfOf(b) });
    expect(res.status).toBe(200);
    const fresh = codesOn(await res.text());
    expect(fresh).toHaveLength(10);
    expect(fresh.filter((c) => codes.includes(c))).toEqual([]);
    expect((await useCode(h, codes[0]!)).res.status).toBe(403);
    expect((await useCode(h, fresh[0]!)).res.status).toBe(303);
    expect((await all('SELECT 1 AS x FROM recovery_codes WHERE account_id = ?', await accountId(username))).length).toBe(10);
    await h.drainMail();
    expect(h.f.mailer.to(email).some((mail) => mail.text.includes('a new set of recovery codes'))).toBe(true);
    h.f.clock.advanceSeconds(601);
    expect((await b.postForm('/account/recovery-codes', { csrf: csrfOf(b) })).status).toBe(403);
  });
});
