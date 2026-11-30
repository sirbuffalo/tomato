import { describe, expect, it } from 'vitest';
import { AuditDetailError, auditStatement, checkAuditDetail } from '../../src/db/audit';
import { all, db, failure, T0 } from './db-helpers';

describe('the audit log writer (S4, S8)', () => {
  it('writes a row', async () => {
    await auditStatement(db(), { at: T0, actorKind: 'reviewer', actorId: 3, action: 'yank.reviewer', target: 'dave/thing@1.1.0', detail: { kind: 'security', commit: '9f2c1d' + '0'.repeat(34) }, public: true }).run();
    const rows = await all<{ action: string; public: number; detail: string }>("SELECT action, public, detail FROM audit_log WHERE action = 'yank.reviewer'");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.public).toBe(1);
    expect(JSON.parse(rows[0]?.detail ?? '')).toEqual({ kind: 'security', commit: '9f2c1d' + '0'.repeat(34) });
  });

  it.each([
    ['an email address', { who: 'dave@example.com' }],
    ['an email in a nested value', { a: { b: ['x', 'dave@example.com'] } }],
    ['a field named email', { email: 'x' }],
    ['a field named token', { token: 'x' }],
    ['a field named code', { code: 'x' }],
    ['a field named userEmail', { userEmail: 'x' }],
    ['an API token', { note: 'tsd_' + 'A1b2C3d4'.repeat(4) }],
    ['a bearer credential', { note: 'Bearer abcdef' }],
    ['a 256-bit random value', { note: ['aB3dE5gH7j', 'K9mN1pQ3sT', '5vW7yZ9bD1', 'fG3hJ5kL7n', 'P9r'].join('') }],
    ['a field named password', { password: 'x' }],
    ['a nest that is too deep', { a: { b: { c: { d: { e: { f: 1 } } } } } }],
  ])('refuses %s in the detail', (_why, detail) => {
    expect(() => checkAuditDetail(detail)).toThrow(AuditDetailError);
  });

  it('refuses an address as the target and an action that is not a dotted word', () => {
    expect(() => auditStatement(db(), { at: 1, actorKind: 'system', actorId: null, action: 'x.y', target: 'dave@example.com' })).toThrow(AuditDetailError);
    for (const action of ['Sign In', 'signin ok', '', 'a..b', 'a.']) expect(() => auditStatement(db(), { at: 1, actorKind: 'system', actorId: null, action })).toThrow(AuditDetailError);
  });

  it('a scan of the whole table finds no address or token (the test the doc promises)', async () => {
    for (const r of await all<{ detail: string; target: string | null }>('SELECT detail, target FROM audit_log')) {
      expect(() => checkAuditDetail(JSON.parse(r.detail) as Record<string, unknown>)).not.toThrow();
      expect(r.target ?? '').not.toMatch(/@[A-Za-z0-9.-]*[.][A-Za-z]{2,}/);
    }
  });

  it('the table itself still takes what the writer would refuse: the writer is the one door, the trigger the lock', async () => {
    expect(await failure("UPDATE audit_log SET detail = '{}'")).toContain('immutable');
  });
});
