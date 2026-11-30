// THE RULE of architecture 4.4 as a pure function: from the tags the registry knows of one seed and the tags one read of the repository
// observed, to the list of actions the poll applies in one D1 batch (src/poll/apply.ts). No I/O, no clock: everything it needs is an argument,
// so every row of the table is a test of this file alone (test/unit/poll-rules.test.ts) and again through the poller.
//
//   never seen, grammar ok       record_tag: the tag, its version, the advertised oid, the PEELED commit, `seen` (or `skipped_backfill` on a first
//                                listing past the cap). Recorded ONCE: a tag the registry knows is never recorded again.
//   seen, same commit            seen_again (only `last_seen_at`). A re-created annotated tag on the same commit is the same commit: nothing else,
//                                except that a tag still waiting for its verification follows the new tag object (`readvertised`), because the
//                                verifier must want an object the host still advertises. A recorded, rejected or conflict tag keeps its oid.
//   seen, another commit         moved: the first commit stays (the trigger of stage 1 makes `commit_oid` immutable anyway); the move is FLAGGED
//                                (`moved_commit_oid`, a `tag_events` row `moved` for the reviewers, the owner told). The same move seen again is
//                                not a new event; a move to yet another commit is.
//   no longer there              gone: `gone_at`; the version stays listed and unchanged (only a yank hides one).
//   back again                   reappeared clears `gone_at` (at the same commit; at another commit it is also a move).
//   not the grammar              ignored: counted, nothing more.
// Two tags of one version (`v1.2.0`, `1.2.0`) are two tag rows; which one becomes the version and which an alias or a `conflict` is decided by the
// verifier (src/verify.ts) when it records, because only a recording can say which was first.
import { type ParsedTag, compareVersions, parseTag } from '../rules';
import type { TagRef } from '../seams/tag-source';

export type TagState = 'seen' | 'verifying' | 'retry' | 'recorded' | 'rejected' | 'skipped_backfill' | 'conflict';

/** A tag row of the seed, as the rule needs it. */
export interface KnownTag {
  tag: string;
  version: string;
  tagOid: string;
  commitOid: string;
  state: TagState;
  goneAt: number | null;
  movedCommitOid: string | null;
}

export type TagAction =
  | { kind: 'record_tag'; tag: string; version: string; tagOid: string; commit: string; state: 'seen' | 'skipped_backfill' }
  | { kind: 'seen_again'; tag: string }
  | { kind: 'reappeared'; tag: string }
  | { kind: 'readvertised'; tag: string; tagOid: string }
  | {
      kind: 'moved';
      tag: string;
      firstCommit: string;
      newCommit: string;
      /** A move to a commit not flagged before: a new `moved_commit_oid`, and a `tag_events` row when `event`. */
      newMove: boolean;
      /** False when the seed's `tag_events_per_seed_max` is reached: the flag still goes on the tag, no new row. */
      event: boolean;
      /** The tag was gone and is back (at this other commit). */
      reappeared: boolean;
    }
  | { kind: 'gone'; tag: string };

export interface RuleContext {
  /** No tag of this seed has been read before (the first successful read): the backfill cap applies (4.4, last row). */
  firstListing: boolean;
  /** `backfill_max_versions`: on a first listing, tags of the newest this many versions are `seen`, the rest `skipped_backfill`. */
  backfillMax: number;
  /** A version a user asked for (`ask`): never `skipped_backfill`. */
  want?: string;
  /** New tag rows that may still be inserted: `tag_rows_per_seed_max` minus the rows held, or 0 while the service is read-only (29.3). */
  newRowRoom: number;
  /** New `tag_events` rows that may still be inserted (`tag_events_per_seed_max` minus the rows held). */
  eventRoom: number;
}

export interface RuleResult {
  actions: TagAction[];
  /** Tags whose name does not match the grammar of 4.2: counted, nothing more. */
  ignored: number;
  /** New tags NOT recorded this time because there was no room (a limit, or read-only): the next read records them. */
  deferred: number;
}

const FINAL_OR_DECIDED: readonly TagState[] = ['recorded', 'rejected', 'conflict'];

/** Newest first: version descending, then the tag name (bytewise) so the order is total. */
function newestFirst(a: { version: string; tag: string }, b: { version: string; tag: string }): number {
  const c = compareVersions(b.version, a.version);
  if (c !== 0) return c;
  return a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0;
}

export function applyTagRules(known: readonly KnownTag[], observed: readonly TagRef[], ctx: RuleContext): RuleResult {
  const byName = new Map(known.map((k) => [k.tag, k]));
  const actions: TagAction[] = [];
  const fresh: { ref: TagRef; parsed: ParsedTag }[] = [];
  const present = new Set<string>();
  let ignored = 0;
  let eventRoom = ctx.eventRoom;

  for (const ref of observed) {
    const parsed = parseTag(ref.name);
    if (parsed === null) {
      ignored++;
      continue;
    }
    if (present.has(ref.name)) continue; // a host that lists a ref twice: the first line counts
    present.add(ref.name);
    const k = byName.get(ref.name);
    if (k === undefined) {
      fresh.push({ ref, parsed });
      continue;
    }
    const back = k.goneAt !== null;
    if (ref.commit === k.commitOid) {
      if (back) actions.push({ kind: 'reappeared', tag: k.tag });
      else actions.push({ kind: 'seen_again', tag: k.tag });
      if (ref.oid !== k.tagOid && !FINAL_OR_DECIDED.includes(k.state)) actions.push({ kind: 'readvertised', tag: k.tag, tagOid: ref.oid });
      continue;
    }
    // the tag was MOVED: refused and flagged; the first commit stays
    const newMove = ref.commit !== k.movedCommitOid;
    const event = newMove && eventRoom > 0;
    if (event) eventRoom--;
    actions.push({ kind: 'moved', tag: k.tag, firstCommit: k.commitOid, newCommit: ref.commit, newMove, event, reappeared: back });
  }

  for (const k of known) {
    if (!present.has(k.tag) && k.goneAt === null) actions.push({ kind: 'gone', tag: k.tag });
  }

  // new tags, newest first: the backfill cap of a first listing counts VERSIONS (two tags of one version are one), and the room is filled newest first
  fresh.sort((a, b) => newestFirst({ version: a.parsed.version.version, tag: a.ref.name }, { version: b.parsed.version.version, tag: b.ref.name }));
  const keptVersions = new Set<string>();
  if (ctx.firstListing) {
    for (const f of fresh) {
      if (keptVersions.size >= ctx.backfillMax) break;
      keptVersions.add(f.parsed.version.version);
    }
  }
  let room = ctx.newRowRoom;
  let deferred = 0;
  for (const f of fresh) {
    if (room <= 0) {
      deferred++;
      continue;
    }
    room--;
    const v = f.parsed.version.version;
    const skipped = ctx.firstListing && !keptVersions.has(v) && v !== ctx.want;
    actions.push({ kind: 'record_tag', tag: f.ref.name, version: v, tagOid: f.ref.oid, commit: f.ref.commit, state: skipped ? 'skipped_backfill' : 'seen' });
  }
  return { actions, ignored, deferred };
}

/** A tag waiting for its verification, as the candidate choice needs it. */
export interface WaitingTag {
  tag: string;
  version: string;
  tagOid: string;
  state: TagState;
  goneAt: number | null;
  /** The tag's lease: a verify was queued until then (or a retry is due then). */
  nextAttemptAt: number | null;
}

/**
 * The candidates one read queues for verification (8.2 step 4): `seen` tags that are still there and not already queued, the newest first, at
 * most `max` (`verify_per_poll`); a version a user asked for goes first. A `retry` tag is not a candidate here: its time is `next_attempt_at`
 * (the housekeeping tick queues it). A `skipped_backfill` tag is a candidate only when it is the version asked for.
 */
export function chooseCandidates(tags: readonly WaitingTag[], opts: { max: number; now: number; want?: string }): WaitingTag[] {
  const waiting = tags.filter(
    (t) =>
      t.goneAt === null &&
      (t.nextAttemptAt === null || t.nextAttemptAt <= opts.now) &&
      (t.state === 'seen' || (t.state === 'skipped_backfill' && t.version === opts.want)),
  );
  waiting.sort((a, b) => {
    const wa = a.version === opts.want ? 0 : 1;
    const wb = b.version === opts.want ? 0 : 1;
    return wa !== wb ? wa - wb : newestFirst(a, b);
  });
  return waiting.slice(0, opts.max);
}

/** The hash of a tag set (8.2 step 3): SHA-256 over the sorted `(tag, oid)` pairs of the tags that count. Unchanged means nothing to do. */
export async function tagSetHash(observed: readonly TagRef[]): Promise<string> {
  const lines = observed
    .filter((r) => parseTag(r.name) !== null)
    .map((r) => `${r.name} ${r.oid}\n`)
    .sort();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(lines.join('')));
  let hex = '';
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, '0');
  return hex;
}
