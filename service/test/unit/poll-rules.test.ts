// THE RULE of architecture 4.4 as a pure function (src/poll/rules.ts): every row of the table, on its own, with no D1 and no host.
// The same rows run again through the poller, D1 and a git host in poller.test.ts and (real git) in test/node/integration/poller.test.ts.
import { describe, expect, it } from 'vitest';
import { type KnownTag, type RuleContext, applyTagRules, chooseCandidates, tagSetHash } from '../../src/poll/rules';
import type { TagRef } from '../../src/seams/tag-source';

const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);
const C3 = '3'.repeat(40);
const T1 = 'a'.repeat(40);
const T2 = 'b'.repeat(40);

const ctx = (over: Partial<RuleContext> = {}): RuleContext => ({ firstListing: false, backfillMax: 50, newRowRoom: 4000, eventRoom: 500, ...over });
const known = (tag: string, over: Partial<KnownTag> = {}): KnownTag => ({ tag, version: tag.replace(/^v/, ''), tagOid: C1, commitOid: C1, state: 'recorded', goneAt: null, movedCommitOid: null, ...over });
const ref = (name: string, commit = C1, oid = commit): TagRef => ({ name, oid, commit });

describe('the tag rules of 4.4, row by row', () => {
  it('a tag never seen, matching the grammar: recorded once, with its version, advertised oid and PEELED commit, state seen', () => {
    const r = applyTagRules([], [ref('v1.2.0', C1, T1)], ctx());
    expect(r.actions).toEqual([{ kind: 'record_tag', tag: 'v1.2.0', version: '1.2.0', tagOid: T1, commit: C1, state: 'seen' }]);
  });

  it('a tag seen before at the same commit: only seen_again (last_seen_at), whatever its state', () => {
    for (const state of ['seen', 'verifying', 'retry', 'recorded', 'rejected', 'skipped_backfill', 'conflict'] as const) {
      const r = applyTagRules([known('v1.2.0', { state })], [ref('v1.2.0')], ctx());
      expect(r.actions).toEqual([{ kind: 'seen_again', tag: 'v1.2.0' }]);
    }
  });

  it('an annotated tag re-created on the same commit (another tag object, the same peeled commit) is nothing for a decided tag', () => {
    for (const state of ['recorded', 'rejected', 'conflict'] as const) {
      const r = applyTagRules([known('v1.2.0', { state, tagOid: T1 })], [ref('v1.2.0', C1, T2)], ctx());
      expect(r.actions).toEqual([{ kind: 'seen_again', tag: 'v1.2.0' }]);
    }
  });

  it('... and a tag still waiting for its verification follows the new tag object (the fetch must want what the host advertises)', () => {
    const r = applyTagRules([known('v1.2.0', { state: 'seen', tagOid: T1 })], [ref('v1.2.0', C1, T2)], ctx());
    expect(r.actions).toEqual([{ kind: 'seen_again', tag: 'v1.2.0' }, { kind: 'readvertised', tag: 'v1.2.0', tagOid: T2 }]);
  });

  it('a tag seen before at ANOTHER commit (moved): refused and flagged; the first commit stays; an event row for the reviewers', () => {
    const r = applyTagRules([known('v1.2.0')], [ref('v1.2.0', C2)], ctx());
    expect(r.actions).toEqual([{ kind: 'moved', tag: 'v1.2.0', firstCommit: C1, newCommit: C2, newMove: true, event: true, reappeared: false }]);
  });

  it('the same move seen again is not a new event; a move to yet another commit is', () => {
    const k = known('v1.2.0', { movedCommitOid: C2 });
    expect(applyTagRules([k], [ref('v1.2.0', C2)], ctx()).actions).toEqual([{ kind: 'moved', tag: 'v1.2.0', firstCommit: C1, newCommit: C2, newMove: false, event: false, reappeared: false }]);
    expect(applyTagRules([k], [ref('v1.2.0', C3)], ctx()).actions).toEqual([{ kind: 'moved', tag: 'v1.2.0', firstCommit: C1, newCommit: C3, newMove: true, event: true, reappeared: false }]);
  });

  it('a moved tag that is not recorded yet (seen, retry, rejected) keeps its first commit too', () => {
    for (const state of ['seen', 'retry', 'rejected', 'skipped_backfill'] as const) {
      const r = applyTagRules([known('v1.2.0', { state })], [ref('v1.2.0', C2)], ctx());
      expect(r.actions[0]).toMatchObject({ kind: 'moved', firstCommit: C1, newCommit: C2 });
    }
  });

  it('a seed at its tag_events limit: the move is still flagged on the tag, with no new event row', () => {
    const r = applyTagRules([known('v1.2.0'), known('v1.3.0')], [ref('v1.2.0', C2), ref('v1.3.0', C2)], ctx({ eventRoom: 1 }));
    expect(r.actions.map((a) => (a.kind === 'moved' ? [a.tag, a.newMove, a.event] : null))).toEqual([
      ['v1.2.0', true, true],
      ['v1.3.0', true, false],
    ]);
  });

  it('a tag no longer there: gone (the version stays; nothing is removed); a tag already gone is not gone again', () => {
    const r = applyTagRules([known('v1.2.0'), known('v1.1.0', { goneAt: 5 })], [], ctx());
    expect(r.actions).toEqual([{ kind: 'gone', tag: 'v1.2.0' }]);
  });

  it('a deleted tag that comes back at the same commit: reappeared (gone_at cleared); at another commit it is a move as well', () => {
    expect(applyTagRules([known('v1.2.0', { goneAt: 5 })], [ref('v1.2.0')], ctx()).actions).toEqual([{ kind: 'reappeared', tag: 'v1.2.0' }]);
    expect(applyTagRules([known('v1.2.0', { goneAt: 5 })], [ref('v1.2.0', C2)], ctx()).actions[0]).toMatchObject({ kind: 'moved', reappeared: true });
  });

  it('two tags of one version (v1.2.0 and 1.2.0) are two tag rows; the verifier decides alias or conflict', () => {
    const r = applyTagRules([], [ref('v1.2.0', C1), ref('1.2.0', C2)], ctx());
    expect(r.actions.map((a) => (a.kind === 'record_tag' ? [a.tag, a.version, a.commit] : null))).toEqual([
      ['1.2.0', '1.2.0', C2],
      ['v1.2.0', '1.2.0', C1],
    ]);
  });

  it('a tag outside the grammar is ignored: counted, nothing more', () => {
    const r = applyTagRules([], ['latest', 'release-3', 'v1.2.0-rc.1', 'v1.2', 'v01.2.0', 'v1.2.0+b'].map((n) => ref(n)), ctx());
    expect(r.actions).toEqual([]);
    expect(r.ignored).toBe(6);
  });

  it('pre-releases (-pre.N) count and are recorded like any tag', () => {
    expect(applyTagRules([], [ref('v1.3.0-pre.2')], ctx()).actions).toEqual([{ kind: 'record_tag', tag: 'v1.3.0-pre.2', version: '1.3.0-pre.2', tagOid: C1, commit: C1, state: 'seen' }]);
  });

  it('a ref listed twice by a host counts once', () => {
    expect(applyTagRules([], [ref('v1.0.0'), ref('v1.0.0', C2)], ctx()).actions).toHaveLength(1);
  });
});

describe('first listing and backfill', () => {
  const many = (n: number): TagRef[] => Array.from({ length: n }, (_, i) => ref(`v1.${i}.0`, i.toString(16).padStart(40, '0')));

  it('200 tags and backfill_max_versions 50: the newest 50 by version are seen, the 150 older skipped_backfill', () => {
    const r = applyTagRules([], many(200), ctx({ firstListing: true }));
    const seen = r.actions.filter((a) => a.kind === 'record_tag' && a.state === 'seen').map((a) => (a as { version: string }).version);
    const skipped = r.actions.filter((a) => a.kind === 'record_tag' && a.state === 'skipped_backfill');
    expect(seen).toHaveLength(50);
    expect(skipped).toHaveLength(150);
    expect(seen).toContain('1.199.0');
    expect(seen).toContain('1.150.0');
    expect(seen).not.toContain('1.149.0');
  });

  it('the cap counts versions: v1.0.0 and 1.0.0 are one', () => {
    const r = applyTagRules([], [ref('v1.0.0'), ref('1.0.0'), ref('v0.9.0')], ctx({ firstListing: true, backfillMax: 1 }));
    expect(r.actions.map((a) => (a.kind === 'record_tag' ? `${a.tag}:${a.state}` : ''))).toEqual(['1.0.0:seen', 'v1.0.0:seen', 'v0.9.0:skipped_backfill']);
  });

  it('a version someone asked for is never skipped', () => {
    const r = applyTagRules([], many(10), ctx({ firstListing: true, backfillMax: 2, want: '1.0.0' }));
    expect(r.actions.find((a) => a.tag === 'v1.0.0')).toMatchObject({ state: 'seen' });
    expect(r.actions.find((a) => a.tag === 'v1.1.0')).toMatchObject({ state: 'skipped_backfill' });
  });

  it('not a first listing: every new tag is seen', () => {
    expect(applyTagRules([known('v0.1.0')], many(60), ctx()).actions.filter((a) => a.kind === 'record_tag' && a.state === 'seen')).toHaveLength(60);
  });

  it('no room (tag_rows_per_seed_max, or the service is read-only): the newest are recorded first and the rest deferred to the next read', () => {
    const r = applyTagRules([], many(10), ctx({ newRowRoom: 3 }));
    expect(r.actions.map((a) => a.tag)).toEqual(['v1.9.0', 'v1.8.0', 'v1.7.0']);
    expect(r.deferred).toBe(7);
    expect(applyTagRules([], many(10), ctx({ newRowRoom: 0 })).actions).toEqual([]);
  });
});

describe('the candidates of one read', () => {
  const w = (tag: string, state: 'seen' | 'retry' | 'skipped_backfill' | 'recorded', over: { goneAt?: number; nextAttemptAt?: number } = {}) => ({
    tag,
    version: tag.replace(/^v/, ''),
    tagOid: C1,
    state,
    goneAt: over.goneAt ?? null,
    nextAttemptAt: over.nextAttemptAt ?? null,
  });

  it('seen tags, newest first, at most verify_per_poll; not gone, not leased; retry and skipped are not candidates', () => {
    const tags = [w('v1.0.0', 'seen'), w('v3.0.0', 'seen'), w('v2.0.0', 'seen'), w('v4.0.0', 'seen', { goneAt: 1 }), w('v5.0.0', 'seen', { nextAttemptAt: 200 }), w('v6.0.0', 'retry'), w('v7.0.0', 'skipped_backfill'), w('v8.0.0', 'recorded')];
    expect(chooseCandidates(tags, { max: 2, now: 100 }).map((t) => t.tag)).toEqual(['v3.0.0', 'v2.0.0']);
    expect(chooseCandidates(tags, { max: 10, now: 300 }).map((t) => t.tag)).toEqual(['v5.0.0', 'v3.0.0', 'v2.0.0', 'v1.0.0']);
  });

  it('the version asked for goes first, even a skipped_backfill one', () => {
    const tags = [w('v3.0.0', 'seen'), w('v1.0.0', 'skipped_backfill')];
    expect(chooseCandidates(tags, { max: 1, now: 0, want: '1.0.0' }).map((t) => t.tag)).toEqual(['v1.0.0']);
  });
});

describe('tag_set_hash', () => {
  it('depends on the (tag, oid) pairs of the counted tags only, in any order', async () => {
    const a = await tagSetHash([ref('v1.0.0', C1), ref('v2.0.0', C2), ref('latest', C3)]);
    expect(await tagSetHash([ref('v2.0.0', C2), ref('v1.0.0', C1)])).toBe(a);
    expect(await tagSetHash([ref('v2.0.0', C2), ref('v1.0.0', C3)])).not.toBe(a);
    expect(await tagSetHash([ref('v2.0.0', C2, T1), ref('v1.0.0', C1)])).not.toBe(a); // a re-created annotated tag changes the advertised oid
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
});
