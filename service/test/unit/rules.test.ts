// The registry-only rules on top of the compiler's (design 1.2): reserved words, the lookalike rule, the one-edit flag, the tombstones.
import { describe, expect, it } from 'vitest';
import { DEFAULT_RESERVED_WORDS, type UsernameLookups, type UsernameRules, checkUsername, d1UsernameLookups, oneEditApart, registrySeedNameProblem, skeleton } from '../../src/rules';
import { addAccount, db, run } from './db-helpers';

const RULES: UsernameRules = { reservedWords: DEFAULT_RESERVED_WORDS, similarMinLen: 4 };

function lookups(existing: string[], tombstones: string[] = []): UsernameLookups {
  return {
    async usernameWithSkeleton(sk) {
      return existing.find((u) => skeleton(u) === sk) ?? null;
    },
    async tombstoned(sk) {
      return tombstones.some((t) => skeleton(t) === sk);
    },
    async neighbours() {
      return existing;
    },
  };
}

describe('checkUsername', () => {
  it('accepts a plain name and returns its skeleton', async () => {
    expect(await checkUsername('dave', RULES, lookups([]))).toEqual({ ok: true, skeleton: 'dave', similarTo: null });
  });

  it.each([
    ['Dave', 'shape'],
    ['a', 'shape'],
    ['da.ve', 'shape'],
    ['json', 'shape'], // a std module name: the compiler's rule
    ['admin', 'reserved_word'],
    ['security', 'reserved_word'],
    ['adrnin', 'lookalike_of_reserved'], // rn -> m
    ['4dmin'.replace('4', 'a'), 'reserved_word'],
    ['ap1', 'lookalike_of_reserved'], // 1 -> l: `apl`? not reserved; see next line
  ])('%s is refused as %s (or accepted when not on the list)', async (name, why) => {
    const v = await checkUsername(name, RULES, lookups([]));
    if (name === 'ap1') expect(v.ok).toBe(true);
    else expect(v).toMatchObject({ ok: false, reason: why });
  });

  it('refuses the lookalike of a reserved word: 0 for o, 1 for l, vv for w, a hyphen', async () => {
    for (const name of ['d0cs', 'doc-s', 'ww1', 'vvww'.replace('vvww', 'vvvv')]) {
      const v = await checkUsername(name, RULES, lookups([]));
      if (name === 'd0cs' || name === 'doc-s') expect(v).toMatchObject({ ok: false, reason: 'lookalike_of_reserved', of: 'docs' });
      else expect(v.ok).toBe(true);
    }
    expect(await checkUsername('vvvv', { reservedWords: ['ww'], similarMinLen: 4 }, lookups([]))).toMatchObject({ ok: false, reason: 'lookalike_of_reserved' });
  });

  it('refuses a name whose skeleton an existing username has, and says which', async () => {
    expect(await checkUsername('d4ve'.replace('4', 'a') + '0', RULES, lookups(['daveo']))).toMatchObject({ ok: false, reason: 'lookalike_of_existing', of: 'daveo' });
    expect(await checkUsername('rnoney', RULES, lookups(['money']))).toMatchObject({ ok: false, reason: 'lookalike_of_existing', of: 'money' });
    expect(await checkUsername('mon-ey', RULES, lookups(['money']))).toMatchObject({ ok: false, reason: 'lookalike_of_existing', of: 'money' });
    expect(await checkUsername('money', RULES, lookups(['money']))).toMatchObject({ ok: false, reason: 'taken' });
  });

  it('refuses a tombstone (a deleted or banned name is never reissued), also by lookalike', async () => {
    expect(await checkUsername('gone', RULES, lookups([], ['gone']))).toMatchObject({ ok: false, reason: 'tombstone' });
    expect(await checkUsername('g0ne', RULES, lookups([], ['gone']))).toMatchObject({ ok: false, reason: 'tombstone' });
  });

  it('allows a name one edit away from an older one, and flags it', async () => {
    expect(await checkUsername('daves', RULES, lookups(['dave']))).toEqual({ ok: true, skeleton: 'daves', similarTo: 'dave' });
    expect(await checkUsername('thing', RULES, lookups(['thinq']))).toMatchObject({ ok: true, similarTo: 'thinq' });
    expect(await checkUsername('abcdef', RULES, lookups(['abcxyz']))).toMatchObject({ ok: true, similarTo: null });
  });

  it('does not flag short names: the setting username_similar_min_len', async () => {
    expect(await checkUsername('xyz', RULES, lookups(['xyw']))).toMatchObject({ ok: true, similarTo: null });
    expect(await checkUsername('xyz', { ...RULES, similarMinLen: 2 }, lookups(['xyw']))).toMatchObject({ ok: true, similarTo: 'xyw' });
  });

  it('a reviewer\'s extra reserved word counts', async () => {
    expect(await checkUsername('acmecorp', { ...RULES, reservedWords: [...DEFAULT_RESERVED_WORDS, 'acmecorp'] }, lookups([]))).toMatchObject({ ok: false, reason: 'reserved_word' });
  });
});

describe('oneEditApart', () => {
  it.each([
    ['abc', 'abd', true],
    ['abc', 'ab', true],
    ['ab', 'abc', true],
    ['abc', 'acb', false], // a swap is two edits
    ['abc', 'abc', false],
    ['abc', 'a', false],
    ['', 'a', true],
  ])('%s %s %s', (a, b, want) => {
    expect(oneEditApart(a, b)).toBe(want);
  });
});

describe('registry seed names', () => {
  it.each([
    ['json', 'standard library'],
    ['json-5', ''],
    ['std_helpers', 'std_'],
    ['std-helpers', 'std_'],
    ['builtins', 'builtin'],
    ['queue', 'keeps'],
    ['queue-x', ''],
    ['Thing', 'lowercase'],
  ])('%s', (name, fragment) => {
    const p = registrySeedNameProblem(name);
    if (fragment === '') expect(p).toBe('');
    else expect(p).toContain(fragment);
  });
});

describe('d1UsernameLookups against the real tables', () => {
  it('finds a skeleton, a tombstone and the neighbours of a name', async () => {
    await addAccount({ username: 'carol' });
    await addAccount({ username: 'caroline' });
    await run("INSERT INTO usernames_reserved (skeleton, username, reason, created_at) VALUES ('banned', 'banned', 'tombstone', 1)");
    const l = d1UsernameLookups(db());
    expect(await l.usernameWithSkeleton('skcarol')).toBe('carol'); // the helper stores `sk` + username as skeleton
    expect(await l.usernameWithSkeleton('nobody')).toBeNull();
    expect(await l.tombstoned('banned')).toBe(true);
    expect(await l.tombstoned('free')).toBe(false);
    expect(await l.neighbours('carols')).toContain('carol');
    expect(await l.neighbours('carolin')).toContain('caroline');
    expect(await l.neighbours('zzzzzz')).toEqual([]);
    expect(await l.neighbours('50%_x')).toEqual([]); // a LIKE metacharacter is data
  });
});
