// The schedule of architecture 8.3 (D175a), pure: the tier of a seed, its interval, the back-off of a failing seed, the jitter and the spread.
//
//   The rule (Davis): every LISTED seed is polled at least once a day (`poll_floor_s`), whether or not anyone looks at it. The interval of a seed is
//   the SHORTEST that applies and never more than the floor:
//     pending  a seed with no recorded version yet                                                 poll_pending_s
//     hot      a new tag was seen in the last poll_hot_days                                        poll_hot_s
//     warm     a new tag in the last poll_warm_days, or the seed was viewed in the last poll_viewed_days   poll_warm_s
//     cold     everything else                                                                     poll_floor_s
//   A failing seed backs off (the interval doubles per consecutive failure) but never beyond the floor. Every later poll is `last poll + interval`
//   with plus or minus `poll_jitter_pct` jitter (the jitter never carries a seed past the floor); the FIRST poll is `listed + spread(seed id) mod
//   interval`, so a thousand seeds listed in a burst arrive spread across the interval and not together.
import type { Random } from '../seams/random';
import type { Settings } from '../settings';

export type Tier = 'pending' | 'hot' | 'warm' | 'cold';

const DAY = 86_400;

export interface TierInput {
  status: string;
  /** Unix seconds of the last read that found a new tag (not the first listing), or null. */
  lastNewTagAt: number | null;
  lastViewedAt: number | null;
}

export function tierOf(seed: TierInput, now: number, s: Settings): Tier {
  if (seed.status === 'pending') return 'pending';
  if (seed.lastNewTagAt !== null && now - seed.lastNewTagAt < s.get('poll_hot_days') * DAY) return 'hot';
  if (seed.lastNewTagAt !== null && now - seed.lastNewTagAt < s.get('poll_warm_days') * DAY) return 'warm';
  if (seed.lastViewedAt !== null && now - seed.lastViewedAt < s.get('poll_viewed_days') * DAY) return 'warm';
  return 'cold';
}

/** The interval of a tier in seconds, never more than the floor. */
export function tierInterval(tier: Tier, s: Settings): number {
  const floor = s.get('poll_floor_s');
  const base = tier === 'pending' ? s.get('poll_pending_s') : tier === 'hot' ? s.get('poll_hot_s') : tier === 'warm' ? s.get('poll_warm_s') : floor;
  return Math.min(floor, base);
}

/** The interval after `failures` consecutive failures: doubled for each, never beyond the floor. */
export function backedOff(interval: number, failures: number, s: Settings): number {
  const floor = s.get('poll_floor_s');
  let v = interval;
  for (let i = 0; i < failures && v < floor; i++) v *= 2;
  return Math.min(floor, v);
}

export function intervalOf(seed: TierInput & { pollFailures: number }, now: number, s: Settings): number {
  return backedOff(tierInterval(tierOf(seed, now, s), s), seed.pollFailures, s);
}

/** `last + interval`, moved by up to `poll_jitter_pct` percent either way, and never past `last + floor`. */
export function nextPollAt(last: number, interval: number, random: Random, s: Settings): number {
  const pct = s.get('poll_jitter_pct');
  const span = Math.floor((interval * pct) / 100);
  const offset = span === 0 ? 0 : random.int(2 * span + 1) - span;
  return last + Math.max(1, Math.min(s.get('poll_floor_s'), interval + offset));
}

/** The golden-ratio conjugate times 2^32: successive seed ids land maximally far apart (a low-discrepancy sequence, so the spread is even). */
const PHI32 = 2_654_435_769;

/**
 * Where in its interval a seed's FIRST poll falls: `(seed id * the golden ratio) mod 1` of the interval. Consecutive ids (a burst of listings)
 * are spread almost evenly, which a random hash is not (a thousand seeds in a thousand minutes would put some minutes at four times the
 * average); the offset depends on the id only, so it is the same after a restore.
 */
export function spreadOffset(seedId: number, interval: number): number {
  const frac = Number((BigInt(seedId) * BigInt(PHI32)) & 0xffff_ffffn) / 2 ** 32;
  return Math.floor(frac * interval);
}

/** The first `next_poll_at` of a seed listed at `listedAt` (a seed that is already listed keeps `last + interval`). */
export function firstPollAt(seedId: number, listedAt: number, interval: number): number {
  return listedAt + spreadOffset(seedId, interval);
}
