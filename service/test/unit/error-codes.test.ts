import { describe, expect, it } from 'vitest';
import { ERROR_CODES, ERROR_CODE_LIST, apiError, isErrorCode, isImmutableError, limitCodeFromError } from '../../src/error-codes';
import { addAccount, addSeed, failure, run } from './db-helpers';

describe('the error code table', () => {
  it('has every code API.md lists, each with a status, a class and a sentence', () => {
    for (const c of ['bad_request', 'package_cap_reached', 'human_check_failed', 'rate_limited', 'source_move_refused', 'idempotency_key_reused', 'service_unavailable', 'manifest_name_mismatch', 'not_a_seed', 'host_unavailable', 'skipped_backfill', 'conflict']) {
      expect(isErrorCode(c), c).toBe(true);
    }
    for (const code of ERROR_CODE_LIST) {
      const d = ERROR_CODES[code];
      expect(code).toMatch(/^[a-z][a-z_]*$/);
      expect(d.about.length).toBeGreaterThan(8);
      if (d.class !== 'reason') expect(d.status).toBeGreaterThanOrEqual(400);
    }
  });

  it('rejects a word that is not a code', () => {
    expect(isErrorCode('nope')).toBe(false);
    expect(isErrorCode('toString')).toBe(false);
  });

  it('builds an ApiError with the table\'s status', () => {
    const e = apiError('package_cap_reached', 'x', { cap: 25 });
    expect([e.status, e.code, e.extra]).toEqual([403, 'package_cap_reached', { cap: 25 }]);
    expect(apiError('read_only').status).toBe(503);
  });

  it('reads the code of a trigger out of the error D1 raises', async () => {
    const owner = await addAccount({ cap: 1 });
    await addSeed(owner);
    const text = await failure("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, 'two', 'two', 'u', 'u', 1)", owner);
    expect(text).toContain('limit:package_cap_reached');
    try {
      await run("INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, created_at) VALUES (?, 'two', 'two', 'u', 'u', 1)", owner);
    } catch (e) {
      expect(limitCodeFromError(e)).toBe('package_cap_reached');
      expect(isImmutableError(e)).toBe(false);
    }
    try {
      await run("UPDATE seeds SET name = 'other'");
    } catch (e) {
      expect(isImmutableError(e)).toBe(true);
      expect(limitCodeFromError(e)).toBeNull();
    }
    expect(limitCodeFromError(new Error('limit:no_such_code'))).toBeNull();
    expect(limitCodeFromError('boom')).toBeNull();
  });
});
