// The simulated Cloudflare: D1, R2 and Queues run on the local disk inside workerd. These tests prove the
// harness gives later stages what architecture section 19 promises, with no account and no network.
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('simulated bindings', () => {
  it('has the real migrations applied to D1', async () => {
    const row = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='settings'").first();
    expect(row).not.toBeNull();
    const applied = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>();
    expect(applied.results.map((r) => r.name)).toEqual([
      '0001_accounts.sql', '0002_seeds.sql', '0003_people_abuse.sql', '0004_index_log_notices.sql',
      '0005_integrity_triggers.sql', '0006_limit_triggers.sql', '0007_tree_oid.sql', '0008_accounts_signin.sql',
      '0009_poller.sql', '0010_index_publication.sql', '0011_passkeys.sql', '0012_email_change.sql', '0013_reviewer_recovery.sql', '0014_registry_api.sql',
    ]);
  });

  it('enforces foreign keys setting the way the schema relies on (section 5: foreign keys are on)', async () => {
    const r = await env.DB.prepare('PRAGMA foreign_keys').first<{ foreign_keys: number }>();
    expect(r?.foreign_keys).toBe(1);
  });

  it('reads and writes R2 (INDEX and BACKUPS are separate buckets)', async () => {
    await env.INDEX.put('head.toml', 'serial = 1\n');
    expect(await (await env.INDEX.get('head.toml'))?.text()).toBe('serial = 1\n');
    expect(await env.BACKUPS.get('head.toml')).toBeNull();
  });

  it('accepts a message on the JOBS queue', async () => {
    await env.JOBS.send({ kind: 'generate' }); // does not throw
  });

  it('names the environment "test" (the test environment, not production)', () => {
    expect(env.ENVIRONMENT).toBe('test');
  });
});
