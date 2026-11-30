// The schema of architecture section 5 and its triggers (acceptance 2, 3, 8 of the stage 1 brief; the limits of section 29).
import { describe, expect, it } from 'vitest';
import { addAccount, addSeed, addTag, addVersion, all, failure, next, one, run, setSetting, T0, versionStatement } from './db-helpers';

const TABLES = async (): Promise<string[]> =>
  (await all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name")).map((r) => r.name);

describe('what the schema can hold (S2, S3)', () => {
  it('has every table of section 5', async () => {
    const want = [
      'accounts', 'api_tokens', 'audit_log', 'dependencies', 'device_codes', 'disposable_domains', 'index_pieces', 'index_state', 'log_entries', 'log_heads',
      'login_links', 'notices', 'oauth_used', 'outbox_mail', 'passkeys', 'pow_used', 'provider_identities', 'rate_counters', 'recovery_codes', 'reports',
      'reserved_words', 'seeds', 'sessions', 'settings', 'short_name_requests', 'short_names', 'tag_events', 'tags', 'usernames_reserved', 'verification_requests',
      'verifications', 'version_docs', 'versions', 'yanks',
    ];
    const have = await TABLES();
    for (const t of want) expect(have, t).toContain(t);
  });

  it('has no column that can hold a token, a password or a file', async () => {
    const cols = await all<{ t: string; c: string; type: string }>(
      "SELECT m.name AS t, p.name AS c, p.type AS type FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND m.name NOT LIKE '_cf_%' AND m.name <> 'd1_migrations'",
    );
    expect(cols.length).toBeGreaterThan(300);
    const forbidden = ['token', 'access_token', 'refresh_token', 'id_token', 'password'];
    const bad: string[] = [];
    for (const { t, c, type } of cols) {
      if (forbidden.includes(c)) bad.push(`${t}.${c}: a column that could hold a secret`);
      // anything that names a credential must be its HASH
      if (/token|password|passwd|secret|private|credential/.test(c) && !/_hash$|^credential_id$/.test(c)) bad.push(`${t}.${c}: a credential column that is not a hash`);
      if (!['INTEGER', 'TEXT'].includes(type)) bad.push(`${t}.${c}: type ${type} (only INTEGER and TEXT: no blob, no untyped column that could hold a file)`);
      if (/blob|file|image|upload|scan|photo/i.test(c)) bad.push(`${t}.${c}: a column that could hold a file`);
    }
    expect(bad).toEqual([]);
  });
});

describe('a recorded version never changes (acceptance 2 and 3)', () => {
  it('rejects an UPDATE of commit_oid, content_hash and version, and of any other column, and a DELETE', async () => {
    const seed = await addSeed(await addAccount());
    const id = await addVersion(seed, '1.2.0');
    for (const set of ["commit_oid = 'd'", "tree_oid = 'git-sha1:' || printf('%040d', 8)", "content_hash = 'sha256:x'", "version = '1.2.1'", "description = 'x'", "notes = 'x'", 'listed_at = 5', 'is_pre = 1']) {
      expect(await failure(`UPDATE versions SET ${set} WHERE id = ?`, id), set).toContain('immutable:versions');
    }
    expect(await failure('DELETE FROM versions WHERE id = ?', id)).toContain('immutable:versions');
    const row = await one<{ commit_oid: string; version: string }>('SELECT commit_oid, version FROM versions WHERE id = ?', id);
    expect(row).toEqual({ commit_oid: 'b'.repeat(40), version: '1.2.0' });
  });

  it('the tree oid is always recorded and well formed; the seed hash v1 may be absent, and a NULL stays NULL (D177a)', async () => {
    const seed = await addSeed(await addAccount());
    const insert = async (version: string, tree: string | null, hash: string | null): Promise<string | null> => {
      const tag = await addTag(seed, `v${version}`);
      return failure(
        "INSERT INTO versions (seed_id, version, is_pre, tag_id, commit_oid, tree_oid, content_hash, tomato_min, modules, requires, published_at, listed_at) VALUES (?, ?, 0, ?, ?, ?, ?, '0.52', '[]', '{}', 1, 1)",
        seed, version, tag, 'b'.repeat(40), tree, hash,
      );
    };
    const sha1 = 'git-sha1:' + 'a'.repeat(40);
    const sha256 = 'git-sha256:' + 'a'.repeat(64);
    expect(await insert('4.0.0', sha1, 'sha256:' + 'c'.repeat(64))).toBeNull();
    expect(await insert('4.0.1', sha1, null)).toBeNull(); // a large tree: a tree oid and no seed hash
    expect(await insert('4.0.2', sha256, null)).toBeNull(); // a SHA-256 repository
    expect(await insert('4.1.0', null, 'sha256:' + 'c'.repeat(64))).toContain('NOT NULL');
    for (const [n, bad] of [
      ['4.1.1', 'a'.repeat(40)], // no algorithm
      ['4.1.2', 'sha1:' + 'a'.repeat(40)], // not the git- name
      ['4.1.3', 'git-sha1:' + 'a'.repeat(39)],
      ['4.1.4', 'git-sha1:' + 'a'.repeat(64)], // the width of the other algorithm
      ['4.1.5', 'git-sha256:' + 'a'.repeat(40)],
      ['4.1.6', 'git-sha1:' + 'A'.repeat(40)], // uppercase
      ['4.1.7', 'git-sha1:' + 'g'.repeat(40)],
      ['4.1.8', 'git-sha512:' + 'a'.repeat(128)],
    ] as const) {
      expect(await insert(n, bad, null), bad).toContain('CHECK');
    }
    // a version recorded without a seed hash never gets one later: no UPDATE of a version exists
    const id = (await one<{ id: number }>("SELECT id FROM versions WHERE version = '4.0.1' AND seed_id = ?", seed))?.id;
    expect(await failure("UPDATE versions SET content_hash = 'sha256:' || printf('%064d', 1) WHERE id = ?", id)).toContain('immutable:versions');
    expect((await one<{ content_hash: string | null }>('SELECT content_hash FROM versions WHERE id = ?', id))?.content_hash).toBeNull();
  });

  it('a second row for the same (seed, version) fails, even for another tag', async () => {
    const seed = await addSeed(await addAccount());
    await addVersion(seed, '1.0.0');
    const alias = await addTag(seed, '1.0.0');
    await expect(versionStatement(seed, alias, '1.0.0').run()).rejects.toThrow(/UNIQUE/);
  });

  it('protects the page text and the dependency rows the same way', async () => {
    const seed = await addSeed(await addAccount());
    const v = await addVersion(seed, '1.0.0');
    await run("INSERT INTO version_docs (version_id, source, sha256, size) VALUES (?, 'README.md', ?, 10)", v, 'e'.repeat(64));
    await run("INSERT INTO dependencies (version_id, dep_key, dep_name, min_version, kind) VALUES (?, 'a/b', 'a/b', '1.0.0', 'seeds')", v);
    expect(await failure('UPDATE version_docs SET size = 11 WHERE version_id = ?', v)).toContain('immutable:version_docs');
    expect(await failure('DELETE FROM version_docs WHERE version_id = ?', v)).toContain('immutable:version_docs');
    expect(await failure("UPDATE dependencies SET min_version = '2.0.0'")).toContain('immutable:dependencies');
    expect(await failure('DELETE FROM dependencies')).toContain('immutable:dependencies');
  });
});

describe('the rule of section 4 in the tags table', () => {
  it('keeps the first commit of a tag, and never lets a recorded or conflicting tag leave its state', async () => {
    const seed = await addSeed(await addAccount());
    const t = await addTag(seed, 'v1.0.0', { state: 'recorded' });
    expect(await failure("UPDATE tags SET commit_oid = 'f' WHERE id = ?", t)).toContain('immutable:tags');
    expect(await failure("UPDATE tags SET first_seen_at = 1 WHERE id = ?", t)).toContain('immutable:tags');
    expect(await failure("UPDATE tags SET state = 'seen' WHERE id = ?", t)).toContain('immutable:tags_state');
    expect(await failure("UPDATE tags SET moved_commit_oid = ?, moved_seen_at = ? WHERE id = ?", 'f'.repeat(40), T0, t)).toBeNull(); // a moved tag is FLAGGED
    expect(await failure('DELETE FROM tags WHERE id = ?', t)).toContain('immutable:tags');
    const c = await addTag(seed, '1.0.0', { state: 'conflict' });
    expect(await failure("UPDATE tags SET state = 'rejected' WHERE id = ?", c)).toContain('immutable:tags_state');
  });
  it('lets a reviewer re-arm a rejected tag', async () => {
    const seed = await addSeed(await addAccount());
    const t = await addTag(seed, 'v2.0.0', { state: 'rejected' });
    expect(await failure("UPDATE tags SET state = 'seen', attempts = 0 WHERE id = ?", t)).toBeNull();
  });
});

describe('usernames are never changed and never reissued', () => {
  it('refuses a rename and leaves a tombstone when the account goes', async () => {
    const a = await addAccount({ username: 'alice' });
    expect(await failure("UPDATE accounts SET username = 'alicia' WHERE id = ?", a)).toContain('immutable:accounts_username');
    await run('DELETE FROM accounts WHERE id = ?', a);
    const ts = await one<{ username: string; reason: string; email_hash: string }>("SELECT username, reason, email_hash FROM usernames_reserved WHERE username = 'alice'");
    expect(ts?.reason).toBe('tombstone');
    expect(ts?.email_hash).toMatch(/^h0+\d+$/);
    expect(await failure("DELETE FROM usernames_reserved WHERE username = 'alice'")).toContain('immutable:usernames_reserved');
  });
  it('marking an account deleted leaves the tombstone too', async () => {
    const a = await addAccount({ username: 'bobby' });
    await run("UPDATE accounts SET status = 'deleted', email = NULL, email_hash = NULL WHERE id = ?", a);
    expect((await one("SELECT 1 AS x FROM usernames_reserved WHERE username = 'bobby'"))?.x).toBe(1);
  });
  it('a live account must have its mailbox hash', async () => {
    expect(await failure("INSERT INTO accounts (username, skeleton, created_at) VALUES ('nomail', 'nomail', 1)")).toContain('CHECK');
  });
});

describe('the audit log is append-only (acceptance 2)', () => {
  const audit = (id: number): Promise<D1Result> => run("INSERT INTO audit_log (at, actor_kind, actor_id, action, target, detail) VALUES (?, 'account', ?, 'signin', 'x', '{}')", T0, id);

  it('rejects any UPDATE of a row and any DELETE', async () => {
    await audit(1);
    for (const set of ["action = 'other'", "detail = '{}'", 'at = 1', 'actor_id = 2', "actor_kind = 'system'", 'public = 1', "target = 'y'"]) {
      expect(await failure(`UPDATE audit_log SET ${set}`), set).toContain('immutable:audit_log');
    }
    expect(await failure('DELETE FROM audit_log')).toContain('immutable:audit_log');
  });

  it('allows exactly one update: the retention job makes the actor a negative number and stamps pseudonymised_at', async () => {
    await audit(7);
    expect(await failure('UPDATE audit_log SET actor_id = 7, pseudonymised_at = ?', T0)).toContain('immutable:audit_log'); // not negative
    expect(await failure('UPDATE audit_log SET actor_id = -7')).toContain('immutable:audit_log'); // no stamp
    expect(await failure("UPDATE audit_log SET actor_id = -7, pseudonymised_at = ?, action = 'x'", T0)).toContain('immutable:audit_log'); // changes more
    expect(await failure('UPDATE audit_log SET actor_id = -7, pseudonymised_at = ?', T0)).toBeNull();
    expect(await failure('UPDATE audit_log SET actor_id = -8, pseudonymised_at = ?', T0 + 1)).toContain('immutable:audit_log'); // once only
  });

  it('allows deleting a row only after an archive covers it (section 29.4), and archives are in order', async () => {
    const r1 = await audit(11);
    const r2 = await audit(11);
    const [a, b] = [r1.meta.last_row_id, r2.meta.last_row_id];
    expect(await failure('DELETE FROM audit_log WHERE id = ?', a)).toContain('immutable:audit_log');
    await run("INSERT INTO audit_archives (first_id, last_id, row_count, sha256, r2_key, created_at) VALUES (?, ?, 1, ?, 'audit/a.ndjson', ?)", a, a, 'f'.repeat(64), T0);
    expect(await failure('DELETE FROM audit_log WHERE id = ?', a)).toBeNull();
    expect(await failure('DELETE FROM audit_log WHERE id = ?', b)).toContain('immutable:audit_log'); // not covered
    expect(await failure("INSERT INTO audit_archives (first_id, last_id, row_count, sha256, r2_key, created_at) VALUES (1, 1, 1, 'x', 'audit/b.ndjson', 1)")).toContain('invalid:audit_archives_range');
    expect(await failure('UPDATE audit_archives SET row_count = 9')).toContain('immutable:audit_archives');
    expect(await failure('DELETE FROM audit_archives')).toContain('immutable:audit_archives');
    // the id of a deleted row is never reused (AUTOINCREMENT)
    const r3 = await audit(11);
    expect(r3.meta.last_row_id).toBeGreaterThan(b);
  });

  it('limits what one actor can write in a day, at the source', async () => {
    await setSetting('audit_per_actor_per_day', 3);
    for (let i = 0; i < 3; i++) await audit(500);
    expect(await failure("INSERT INTO audit_log (at, actor_kind, actor_id, action) VALUES (?, 'account', 500, 'signin')", T0)).toContain('limit:audit_rate');
    await audit(501); // another actor
    expect(await failure("INSERT INTO audit_log (at, actor_kind, actor_id, action) VALUES (?, 'system', NULL, 'job')", T0)).toBeNull(); // the system is bounded by its jobs
    expect(await failure("INSERT INTO audit_log (at, actor_kind, actor_id, action) VALUES (?, 'account', 500, 'signin')", T0 + 86_400)).toBeNull(); // next day
  });
});

describe('the log of the transparency log (acceptance 2)', () => {
  const size = async (): Promise<number> => (await one<{ n: number }>('SELECT COUNT(*) AS n FROM log_entries'))?.n ?? 0;
  const entry = (idx: number, seed: number, at = T0): Promise<D1Result> =>
    run("INSERT INTO log_entries (idx, kind, seed_id, version, leaf, leaf_hash, at) VALUES (?, 'version', ?, '1.0.0', 'v1 x\n', ?, ?)", idx, seed, 'a'.repeat(64), at);

  it('rejects UPDATE and DELETE of log_entries and log_heads', async () => {
    const seed = await addSeed(await addAccount());
    await entry(await size(), seed);
    expect(await failure("UPDATE log_entries SET leaf = 'v1 y\n'")).toContain('immutable:log_entries');
    expect(await failure('DELETE FROM log_entries')).toContain('immutable:log_entries');
    await run("INSERT INTO log_heads (serial, size, root, checkpoint, created_at) VALUES (1, 1, ?, 'note', ?)", 'a'.repeat(64), T0);
    expect(await failure('UPDATE log_heads SET size = 2')).toContain('immutable:log_heads');
    expect(await failure('DELETE FROM log_heads')).toContain('immutable:log_heads');
  });

  it('accepts only the next index: no gap, no reuse, no fork', async () => {
    const seed = await addSeed(await addAccount());
    const n = await size();
    await entry(n, seed);
    const insert = (idx: number): Promise<string | null> => failure("INSERT INTO log_entries (idx, kind, seed_id, leaf, leaf_hash, at) VALUES (?, 'yank', ?, 'v1 x\n', 'h', 1)", idx, seed);
    expect(await insert(n + 2)).toContain('invalid:log_entries_idx');
    expect(await insert(n)).toContain('invalid:log_entries_idx');
    await entry(n + 1, seed);
    expect(await size()).toBe(n + 2);
  });

  it('starts the index state with the empty tree\'s root', async () => {
    const s = await one<{ log_size: number; log_root: string; serial: number }>('SELECT log_size, log_root, serial FROM index_state WHERE id = 1');
    expect(s).toEqual({ log_size: 0, log_root: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', serial: 0 });
    expect(await failure('INSERT INTO index_state (id) VALUES (2)')).toContain('CHECK');
  });

  it('limits the leaves of a day', async () => {
    const seed = await addSeed(await addAccount());
    await setSetting('log_leaves_per_day_max', 2);
    const start = (await one<{ n: number }>('SELECT COUNT(*) AS n FROM log_entries'))?.n ?? 0;
    const day = 1_950_000_000; // a day no other test used
    await entry(start, seed, day);
    await entry(start + 1, seed, day);
    expect(await failure("INSERT INTO log_entries (idx, kind, seed_id, leaf, leaf_hash, at) VALUES ((SELECT COALESCE(MAX(idx) + 1, 0) FROM log_entries), 'yank', ?, 'v1 x\n', 'h', ?)", seed, day)).toContain('limit:log_leaves_per_day');
  });
});

describe('every count of section 29 is refused by its trigger', () => {
  it('seeds per account: the 26th of an unverified account (acceptance of the brief), the verified cap, and the override', async () => {
    const a = await addAccount();
    for (let i = 0; i < 25; i++) await addSeed(a);
    expect(await failure("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, 'one-more', 'one_more', 'u', 'u', 1)", a)).toContain('limit:package_cap_reached');
    // a withdrawn seed does not count
    await run("UPDATE seeds SET status = 'withdrawn' WHERE id = (SELECT MIN(id) FROM seeds WHERE owner_id = ?)", a);
    expect(await failure("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, 'one-more', 'one_more', 'u', 'u', 1)", a)).toBeNull();
    // a verified account has the verified cap; an override beats both
    const v = await addAccount({ verified: true });
    for (let i = 0; i < 26; i++) await addSeed(v);
    const o = await addAccount({ cap: 1 });
    await addSeed(o);
    expect(await failure("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, 'two', 'two', 'u', 'u', 1)", o)).toContain('limit:package_cap_reached');
  });

  it('the cap is a setting: a row beats the default', async () => {
    await setSetting('package_cap', 2);
    const a = await addAccount();
    await addSeed(a);
    await addSeed(a);
    expect(await failure("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, 'three', 'three', 'u', 'u', 1)", a)).toContain('limit:package_cap_reached');
    await setSetting('package_cap', 25);
  });

  it('versions per seed, tag rows per seed, yanks per version, dependencies per version', async () => {
    await setSetting('versions_per_seed_max', 2);
    await setSetting('tag_rows_per_seed_max', 4);
    await setSetting('yanks_per_version_max', 1);
    await setSetting('manifest_deps_max', 1);
    const seed = await addSeed(await addAccount());
    const v1 = await addVersion(seed, '1.0.0');
    await addVersion(seed, '1.1.0');
    const t = await addTag(seed, 'v1.2.0');
    await expect(versionStatement(seed, t, '1.2.0').run()).rejects.toThrow(/limit:version_limit_reached/);
    await addTag(seed, 'v1.3.0');
    expect(await failure("INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at) VALUES (?, 'v9.9.9', '9.9.9', 'a', 'b', 1, 1)", seed)).toContain('limit:tag_limit_reached');
    await run("INSERT INTO yanks (version_id, by, kind, created_at) VALUES (?, 'owner', 'bug', 1)", v1);
    expect(await failure("INSERT INTO yanks (version_id, by, kind, created_at) VALUES (?, 'owner', 'bug', 2)", v1)).toContain('limit:yank_limit_reached');
    await run("INSERT INTO dependencies (version_id, dep_key, dep_name, min_version, kind) VALUES (?, 'a/b', 'a/b', '1.0.0', 'seeds')", v1);
    expect(await failure("INSERT INTO dependencies (version_id, dep_key, dep_name, min_version, kind) VALUES (?, 'a/c', 'a/c', '1.0.0', 'seeds')", v1)).toContain('limit:too_many_dependencies');
    expect(await failure("INSERT INTO dependencies (version_id, dep_key, dep_name, min_version, kind) VALUES (?, 'a/c', 'a/c', '1.0.0', 'test')", v1)).toBeNull(); // each table has its own count
    for (const k of ['versions_per_seed_max', 'tag_rows_per_seed_max', 'yanks_per_version_max', 'manifest_deps_max']) await run('DELETE FROM settings WHERE key = ?', k);
  });

  it('tokens, passkeys, recovery codes, sessions, outbox, notices, verification and short-name rows', async () => {
    for (const [k, v] of [['tokens_per_account', 1], ['passkeys_per_account', 1], ['recovery_codes_per_account', 1], ['sessions_per_account', 1], ['outbox_per_account_max', 1], ['notices_per_account_max', 1], ['verification_requests_per_account_max', 1], ['short_names_per_seed_max', 1], ['reports_open_max', 1]] as const) await setSetting(k, v);
    const a = await addAccount();
    const n = next();
    await run("INSERT INTO api_tokens (account_id, token_hash, prefix, scopes, created_at) VALUES (?, ?, 'tsd_abcd', '[]', 1)", a, `t${n}`);
    expect(await failure("INSERT INTO api_tokens (account_id, token_hash, prefix, scopes, created_at) VALUES (?, 'zz', 'tsd_abcd', '[]', 1)", a)).toContain('limit:token_limit_reached');
    await run("UPDATE api_tokens SET revoked_at = 5 WHERE account_id = ?", a); // a revoked token does not count
    expect(await failure("INSERT INTO api_tokens (account_id, token_hash, prefix, scopes, created_at) VALUES (?, 'zz', 'tsd_abcd', '[]', 1)", a)).toBeNull();
    await run("INSERT INTO passkeys (account_id, credential_id, public_key, created_at) VALUES (?, 'c1', 'k', 1)", a);
    expect(await failure("INSERT INTO passkeys (account_id, credential_id, public_key, created_at) VALUES (?, 'c2', 'k', 1)", a)).toContain('limit:passkey_limit_reached');
    await run("INSERT INTO recovery_codes (account_id, code_hash, created_at) VALUES (?, 'r1', 1)", a);
    expect(await failure("INSERT INTO recovery_codes (account_id, code_hash, created_at) VALUES (?, 'r2', 1)", a)).toContain('limit:recovery_codes_limit_reached');
    await run("INSERT INTO sessions (id_hash, account_id, csrf_hash, created_at, last_seen_at, expires_at) VALUES ('s1', ?, 'c', 1, 1, 2)", a);
    expect(await failure("INSERT INTO sessions (id_hash, account_id, csrf_hash, created_at, last_seen_at, expires_at) VALUES ('s2', ?, 'c', 1, 1, 2)", a)).toContain('limit:session_limit_reached');
    await run("INSERT INTO outbox_mail (account_id, template, created_at) VALUES (?, 't', 1)", a);
    expect(await failure("INSERT INTO outbox_mail (account_id, template, created_at) VALUES (?, 't', 1)", a)).toContain('limit:outbox_full');
    await run("INSERT INTO notices (account_id, kind, subject_key, state_key, first_sent_at, last_sent_at, status) VALUES (?, 'k', 's', 'a', 1, 1, 'sent')", a);
    expect(await failure("INSERT INTO notices (account_id, kind, subject_key, state_key, first_sent_at, last_sent_at, status) VALUES (?, 'k', 's', 'b', 1, 1, 'sent')", a)).toContain('limit:notice_limit_reached');
    await run("INSERT INTO verification_requests (account_id, created_at, status) VALUES (?, 1, 'declined')", a);
    expect(await failure("INSERT INTO verification_requests (account_id, created_at) VALUES (?, 2)", a)).toContain('limit:verification_open');
    const seed = await addSeed(a);
    await run("INSERT INTO short_names (seed_id, name, name_key, created_at) VALUES (?, 'x', 'x', 1)", seed);
    expect(await failure("INSERT INTO short_names (seed_id, name, name_key, created_at) VALUES (?, 'y', 'y', 1)", seed)).toContain('limit:short_name_limit_reached');
    await run("INSERT INTO reports (kind, text, created_at) VALUES ('abuse', 'x', 1)");
    expect(await failure("INSERT INTO reports (kind, text, created_at) VALUES ('abuse', 'x', 1)")).toContain('limit:reports_full');
    for (const k of ['tokens_per_account', 'passkeys_per_account', 'recovery_codes_per_account', 'sessions_per_account', 'outbox_per_account_max', 'notices_per_account_max', 'verification_requests_per_account_max', 'short_names_per_seed_max', 'reports_open_max']) await run('DELETE FROM settings WHERE key = ?', k);
  });

  it('links per mailbox per day, sign-ups per day in all', async () => {
    await setSetting('rate.link_per_mailbox_per_day', 2);
    const link = (n: number, at: number): Promise<D1Result> => run("INSERT INTO login_links (token_hash, email_hash, purpose, expires_at, created_at) VALUES (?, 'mb', 'login', ?, ?)", `l${n}-${at}`, at + 900, at);
    await link(1, T0);
    await link(2, T0 + 5);
    await expect(link(3, T0 + 10)).rejects.toThrow(/limit:rate_limited/);
    await link(4, T0 + 90_000); // a day later
    await run("DELETE FROM settings WHERE key = 'rate.link_per_mailbox_per_day'");
    await setSetting('accounts_per_day_max', 2);
    const day = 1_900_000_000;
    await addAccount({ createdAt: day });
    await addAccount({ createdAt: day + 1 });
    await expect(addAccount({ createdAt: day + 2 })).rejects.toThrow(/limit:signups_paused/);
    await addAccount({ createdAt: day + 86_400 });
    await run("DELETE FROM settings WHERE key = 'accounts_per_day_max'");
  });
});

describe('every text column has a length limit (section 29)', () => {
  it('refuses text past the hard ceiling of its column, counted in bytes where the column says bytes', async () => {
    const seed = await addSeed(await addAccount());
    const tag = await addTag(seed, 'v3.0.0');
    const bad = (col: string, value: string): Promise<string | null> =>
      failure(`INSERT INTO versions (seed_id, version, is_pre, tag_id, commit_oid, tree_oid, content_hash, tomato_min, modules, requires, published_at, listed_at, ${col}) VALUES (?, '3.0.0', 0, ?, 'c', 'git-sha1:' || printf('%040d', 7), 'h', '0.52', '[]', '{}', 1, 1, ?)`, seed, tag, value);
    expect(await bad('description', 'x'.repeat(1001))).toContain('CHECK');
    expect(await bad('notes', 'é'.repeat(32_769))).toContain('CHECK'); // 65,538 bytes
    expect(await bad('license', 'x'.repeat(201))).toContain('CHECK');
    expect(await failure('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 1)', 'k'.repeat(129), '1')).toContain('CHECK');
    expect(await failure("INSERT INTO accounts (username, skeleton, email, email_hash, created_at) VALUES (?, 'x', 'a@b', 'h', 1)", 'u'.repeat(33))).toContain('CHECK');
    expect(await bad('description', 'x'.repeat(1000))).toBeNull();
  });
});

describe('the read-only switch (section 29.3)', () => {
  const insertAccount = (): Promise<string | null> => failure("INSERT INTO accounts (username, skeleton, email, email_hash, created_at) VALUES (?, ?, 'a@b', ?, 1)", `ro${next()}`, `ro${next()}`, `hro${next()}`);

  it('stops what grows storage while service_state says so, and lets yanks, audit, mail, settings and the switch itself through', async () => {
    const a = await addAccount();
    const seed = await addSeed(a);
    const v = await addVersion(seed, '1.0.0');
    await run("UPDATE service_state SET read_only = 1, reason = 'manual', alert_level = 'read_only' WHERE id = 1");
    expect(await insertAccount()).toContain('limit:read_only');
    expect(await failure("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, 'x', 'x', 'u', 'u', 1)", a)).toContain('limit:read_only');
    expect(await failure("INSERT INTO tags (seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at) VALUES (?, 'v5.0.0', '5.0.0', 'a', 'b', 1, 1)", seed)).toContain('limit:read_only');
    expect(await failure("INSERT INTO reports (kind, text, created_at) VALUES ('abuse', 'x', 1)")).toContain('limit:read_only');
    // not stopped, on purpose
    expect(await failure("INSERT INTO yanks (version_id, by, kind, created_at) VALUES (?, 'reviewer', 'security', 1)", v)).toBeNull();
    expect(await failure("INSERT INTO audit_log (at, actor_kind, action) VALUES (1, 'system', 'x')")).toBeNull();
    expect(await failure("INSERT INTO outbox_mail (template, created_at) VALUES ('t', 1)")).toBeNull();
    expect(await failure("INSERT INTO rate_counters (key, window_start, count) VALUES ('k', 1, 1)")).toBeNull();
    expect(await failure("UPDATE service_state SET read_only = 0, reason = NULL, alert_level = 'ok' WHERE id = 1")).toBeNull();
    expect(await insertAccount()).toBeNull();
  });

  it('the setting service.read_only does the same', async () => {
    await setSetting('service.read_only', true);
    expect(await insertAccount()).toContain('limit:read_only');
    await setSetting('service.read_only', false);
    expect(await insertAccount()).toBeNull();
  });
});

describe('the other tables\' fixed rules', () => {
  it('index_state and service_state hold one row each', async () => {
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM index_state'))?.n).toBe(1);
    expect((await one<{ n: number }>('SELECT COUNT(*) AS n FROM service_state'))?.n).toBe(1);
  });
  it('a provider identity is unique by (provider, subject) and by (account, provider)', async () => {
    const a = await addAccount();
    const b = await addAccount();
    await run("INSERT INTO provider_identities (account_id, provider, subject, linked_at, linked_how) VALUES (?, 'github', '42', 1, 'signup')", a);
    expect(await failure("INSERT INTO provider_identities (account_id, provider, subject, linked_at, linked_how) VALUES (?, 'github', '42', 1, 'signup')", b)).toContain('UNIQUE');
    expect(await failure("INSERT INTO provider_identities (account_id, provider, subject, linked_at, linked_how) VALUES (?, 'github', '43', 1, 'signup')", a)).toContain('UNIQUE');
  });
  it('a seed never changes owner or name, and one owner cannot have `json-5` and `json_5`', async () => {
    const a = await addAccount();
    const s = await addSeed(a, 'json-5');
    expect(await failure("UPDATE seeds SET name = 'other' WHERE id = ?", s)).toContain('immutable:seeds');
    expect(await failure('UPDATE seeds SET owner_id = ? WHERE id = ?', await addAccount(), s)).toContain('immutable:seeds');
    expect(await failure("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, 'json_5', 'json_5', 'u', 'u', 1)", a)).toContain('UNIQUE');
  });
});
