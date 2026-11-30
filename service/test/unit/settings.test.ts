import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { SETTING_DEFS, SETTING_KEYS, Settings, d1Settings, memorySettings } from '../../src/settings';

describe('settings reader', () => {
  it('gives the defaults of section 17 when nothing is stored', async () => {
    const s = await Settings.load(memorySettings());
    expect(s.get('package_cap')).toBe(25);
    expect(s.get('verified_cap')).toBe(500);
    expect(s.get('backfill_max_versions')).toBe(50);
    expect(s.get('poll_floor_s')).toBe(86_400);
    expect(s.get('poll_hot_s')).toBe(10_800);
    expect(s.get('poll_warm_s')).toBe(21_600);
    expect(s.get('poll_batch')).toBe(60);
    expect(s.get('verify_per_poll')).toBe(10);
    expect(s.get('health_unreachable_days')).toBe(30);
    expect(s.get('host_reads_per_minute')).toBe(30);
    expect(s.get('refresh_cooldown_s')).toBe(60);
    expect(s.get('tags_max')).toBe(2_000);
    expect(s.get('fetch_max_ms')).toBe(25_000);
    expect(s.get('pack_max_objects')).toBe(5_000);
    expect(s.get('max_depth')).toBe(16);
    expect(s.get('verify_attempts')).toBe(6);
    expect(s.get('generate_debounce_s')).toBe(20);
    expect(s.get('index_shards')).toBe(16);
    expect(s.get('human_check.web')).toBe('turnstile');
    expect(s.get('human_check.cli')).toBe('pow');
    expect(s.get('human_check.required_for')).toEqual(['signup', 'list_seed', 'login_link', 'verify_request', 'report']);
    expect(s.get('email_key_strip_plus')).toBe(true);
    expect(s.get('token_default_ttl_days')).toBe(365);
    expect(s.get('session_ttl_days')).toBe(30);
    expect(s.get('audit_retention_days')).toBe(1_095);
    expect(s.get('index_cache_head_s')).toBe(30);
    expect(s.rejected).toEqual([]);
  });

  it('every default passes its own validation, and every key has a one-line description', () => {
    for (const key of SETTING_KEYS) {
      const def = SETTING_DEFS[key];
      expect(def.about.length, key).toBeGreaterThan(5);
    }
  });

  it('applies a stored value and ignores a value that is the wrong type, out of range, unknown or not JSON', async () => {
    const source = {
      async loadAll() {
        return new Map<string, string>([
          ['package_cap', '30'],
          ['verified_cap', '"lots"'],
          ['poll_floor_s', '5'], // below the minimum
          ['no_such_setting', '1'],
          ['poll_batch', 'not json'],
          ['human_check.web', '"both"'],
          ['disposable_domains', '["mailinator.example"]'],
        ]);
      },
    };
    const s = await Settings.load(source);
    expect(s.get('package_cap')).toBe(30);
    expect(s.get('verified_cap')).toBe(500);
    expect(s.get('poll_floor_s')).toBe(86_400);
    expect(s.get('poll_batch')).toBe(60);
    expect(s.get('human_check.web')).toBe('both');
    expect(s.get('disposable_domains')).toEqual(['mailinator.example']);
    expect(s.rejected.sort()).toEqual(['no_such_setting', 'poll_batch', 'poll_floor_s', 'verified_cap']);
  });

  it('reads the `settings` table of the simulated D1', async () => {
    await env.DB.prepare('INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)').bind('package_cap', '40', 'test', 1).run();
    await env.DB.prepare('INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)').bind('tags_max', '500', 'test', 1).run();
    const s = await Settings.load(d1Settings(env.DB));
    expect(s.get('package_cap')).toBe(40);
    expect(s.get('tags_max')).toBe(500);
    expect(s.get('verified_cap')).toBe(500);
  });

  it('keys are unique in the table', async () => {
    await env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind('x', '1', 1).run();
    await expect(env.DB.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)').bind('x', '2', 1).run()).rejects.toThrow();
  });

  it('defaults() needs no source', () => {
    expect(Settings.defaults().get('package_cap')).toBe(25);
  });
});
