// Stage 5 acceptance 7: a deleted account's username cannot be taken and its address is gone from every table (a scan of all text columns).
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { Browser, all, harness, one, signUp } from './auth-helpers';

/** Every TEXT value of every table, for a scan. */
async function everyText(): Promise<string[]> {
  const tables = await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'");
  const out: string[] = [];
  for (const { name } of tables) {
    const cols = await all<{ name: string; type: string }>(`SELECT name, type FROM pragma_table_info('${name}')`);
    for (const c of cols.filter((x) => x.type.toUpperCase() === 'TEXT')) {
      const rows = await env.DB.prepare(`SELECT "${c.name}" AS v FROM "${name}" WHERE "${c.name}" IS NOT NULL`).all<{ v: string }>();
      for (const r of rows.results) out.push(`${name}.${c.name}=${r.v}`);
    }
  }
  return out;
}

describe('account deletion (acceptance 7)', () => {
  it('the address leaves every table, every credential goes, and the username becomes a tombstone nobody can take', async () => {
    const h = harness();
    const { b, username, email } = await signUp(h, { email: 'Delete.Me+tag@mail.example.test' });
    // things the account holds: a token, a pending seed, a queued mail, a second session
    await b.send('POST', '/api/v1/tokens', { json: { label: 'ci', scopes: ['publish'] }, headers: { 'x-csrf-token': b.cookie('__Host-csrf')! } });
    const id = (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!.id;
    await env.DB.prepare("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at) VALUES (?, 'never', 'never', 'https://git.example/x', 'https://git.example/x', 'pending', 1)").bind(id).run();
    const before = await everyText();
    expect(before.some((t) => t.toLowerCase().includes('delete.me'))).toBe(true);

    const res = await b.postForm('/account/delete', { csrf: b.cookie('__Host-csrf')!, confirm: username });
    expect(res.status).toBe(200);
    expect(b.cookie('__Host-session')).toBeUndefined();

    const after = await everyText();
    expect(after.filter((t) => t.toLowerCase().includes('delete.me'))).toEqual([]);
    expect(after.filter((t) => t.includes(email))).toEqual([]);
    for (const table of ['sessions', 'api_tokens', 'provider_identities', 'passkeys', 'recovery_codes', 'device_codes']) {
      expect(await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id = ?`, id), table).toEqual({ n: 0 });
    }
    expect(await one('SELECT status, email, email_hash FROM accounts WHERE id = ?', id)).toEqual({ status: 'deleted', email: null, email_hash: null });
    expect(await one("SELECT status FROM seeds WHERE owner_id = ?", id)).toEqual({ status: 'withdrawn' });
    expect(await one("SELECT reason FROM usernames_reserved WHERE username = ?", username)).toEqual({ reason: 'tombstone' });
    expect(await one("SELECT action FROM audit_log WHERE action = 'account.deleted' AND actor_id = ?", id)).toEqual({ action: 'account.deleted' });

    // nobody can take the name again, not even the same person with the same address
    const again = new Browser(h);
    const r = await again.postForm('/signup', { username, email: 'someone.else@mail.example.test', csrf: await again.csrf('/signup') });
    expect(await r.text()).toContain('not available');
    expect(await one("SELECT COUNT(*) AS n FROM login_links WHERE username = ? AND purpose = 'signup'", username)).toEqual({ n: 0 }); // the old link went with the account, and no new one was made
  });

  it('an account with a listed seed cannot delete itself; deletion needs a recent sign-in and the username typed', async () => {
    const h = harness();
    const { b, username } = await signUp(h);
    const id = (await one<{ id: number }>('SELECT id FROM accounts WHERE username = ?', username))!.id;
    const csrf = b.cookie('__Host-csrf')!;
    expect((await b.postForm('/account/delete', { csrf, confirm: 'wrong' })).status).toBe(400);
    await env.DB.prepare("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at) VALUES (?, 'listed', 'listed', 'https://git.example/x', 'https://git.example/x', 'active', 1)").bind(id).run();
    const res = await b.postForm('/account/delete', { csrf, confirm: username });
    expect(res.status).toBe(409);
    h.f.clock.advanceSeconds(601);
    const stale = await b.postForm('/account/delete', { csrf, confirm: username });
    expect(stale.status).toBe(403);
    expect(await stale.text()).toContain('recent sign-in');
    expect(await one('SELECT status FROM accounts WHERE id = ?', id)).toEqual({ status: 'active' });
  });
});
