// Seed health (architecture 27.2, D174a), pure: the state machine on `seeds.health`.
//
//   ok --first failed check--> failing --(poll_failures >= health_warn_failures AND now - first_failure >= health_warn_days)--> warned (mail 1)
//   warned --(failing for health_unreachable_days AND health_unreachable_grace_days after the warning)--> unreachable (mail 2; `[unreachable]` in the index)
//   anything --a successful check--> ok (counters cleared; mail 3 "working again" only if mail 1 or 2 was sent)
//
// A failure caused by the host's own trouble (`host_incident`: more than `host_incident_ratio` of the host's seeds, and at least
// `host_incident_min_seeds` of them, failed in the last hour) counts toward nothing; a 429 or a `Retry-After` is a back-off and never a failure
// (src/poll/poll.ts). The notices go to the owner through the `Notifier`; this file only says which, and in which state (27.5 rule 1: one notice
// per problem and state: the state key holds the EPISODE, the time the failures began, so a problem that comes back months later is a new notice).
import type { NoticeKind } from '../notices/kinds';
import type { TagReadError } from '../seams/tag-source';
import type { Settings } from '../settings';

export type Health = 'ok' | 'failing' | 'warned' | 'unreachable';
/** What the mail names (27.2): why the registry could not read the repository. */
export type FailureKind = 'gone' | 'private' | 'moved' | 'unreachable' | 'unsupported';

const DAY = 86_400;

export interface HealthRow {
  health: Health;
  pollFailures: number;
  firstFailureAt: number | null;
  warnedAt: number | null;
  unreachableSince: number | null;
}

export interface HealthNotice {
  kind: Extract<NoticeKind, 'seed_health_warning' | 'seed_unreachable' | 'seed_recovered'>;
  stateKey: string;
  /** The kind of failure (the warning's field `failure`), or null. */
  failure: FailureKind | null;
}

export interface HealthChange {
  row: HealthRow;
  /** The notices to give the Notifier, in order. It is called on EVERY failure of a warned or unreachable seed (a reminder is its decision). */
  notices: HealthNotice[];
  /** The index shows `[unreachable]`: it changed, so a new serial is due. */
  indexChanged: boolean;
  /** `health` changed (an audit row says so). */
  transition: { from: Health; to: Health } | null;
}

/** How a failed read counts. `backoff` is a 429 or a Retry-After (never a failure); `flag` is a repository that answers but is too big to list (a flag the owner sees). */
export type ReadVerdict = { kind: 'failure'; failure: FailureKind } | { kind: 'backoff' } | { kind: 'flag'; flag: 'too_many_tags' };

export function readVerdict(error: TagReadError): ReadVerdict {
  switch (error) {
    case 'not_found':
      return { kind: 'failure', failure: 'gone' };
    case 'private':
      return { kind: 'failure', failure: 'private' };
    case 'bad_redirect':
      return { kind: 'failure', failure: 'moved' };
    case 'host_unsupported':
    case 'bad_response':
    case 'bad_url':
      return { kind: 'failure', failure: 'unsupported' };
    case 'unreachable':
    case 'timeout':
      return { kind: 'failure', failure: 'unreachable' };
    case 'rate_limited':
      return { kind: 'backoff' };
    case 'too_many_tags':
    case 'response_too_large':
      return { kind: 'flag', flag: 'too_many_tags' };
  }
}

const episode = (row: HealthRow): string => String(row.firstFailureAt ?? 0);

/** A counted failure at `now` (not a host incident). */
export function onFailure(row: HealthRow, failure: FailureKind, now: number, s: Settings): HealthChange {
  const from = row.health;
  const next: HealthRow = {
    ...row,
    pollFailures: Math.min(row.pollFailures + 1, s.get('poll_failures_max')),
    firstFailureAt: row.firstFailureAt ?? now,
    health: row.health === 'ok' ? 'failing' : row.health,
  };
  const notices: HealthNotice[] = [];
  let indexChanged = false;

  if (next.health === 'failing' && next.pollFailures >= s.get('health_warn_failures') && now - (next.firstFailureAt as number) >= s.get('health_warn_days') * DAY) {
    next.health = 'warned';
    next.warnedAt = now;
  }
  if (next.health === 'warned' && now - (next.firstFailureAt as number) >= s.get('health_unreachable_days') * DAY && now - (next.warnedAt ?? now) >= s.get('health_unreachable_grace_days') * DAY) {
    next.health = 'unreachable';
    next.unreachableSince = now;
    indexChanged = true;
    // the warning of this very call (a zero grace period) is still owed: it was never sent
    if (from !== 'warned' && from !== 'unreachable') notices.push({ kind: 'seed_health_warning', stateKey: `${episode(next)}:${failure}`, failure });
  }
  // the standing problem, on every failure: the Notifier mails it once per state and reminds after a long gap
  if (next.health === 'warned') notices.push({ kind: 'seed_health_warning', stateKey: `${episode(next)}:${failure}`, failure });
  if (next.health === 'unreachable') notices.push({ kind: 'seed_unreachable', stateKey: episode(next), failure });
  return { row: next, notices, indexChanged, transition: next.health === from ? null : { from, to: next.health } };
}

/** A successful read at any time: everything is cleared; "working again" only when a warning or an unreachable mark was given. */
export function onSuccess(row: HealthRow): HealthChange {
  const notices: HealthNotice[] = [];
  if (row.health === 'warned' || row.health === 'unreachable') notices.push({ kind: 'seed_recovered', stateKey: episode(row), failure: null });
  return {
    row: { health: 'ok', pollFailures: 0, firstFailureAt: null, warnedAt: null, unreachableSince: null },
    notices,
    indexChanged: row.health === 'unreachable',
    transition: row.health === 'ok' ? null : { from: row.health, to: 'ok' },
  };
}

/** The sweep of the housekeeping tick: a warned seed whose time has come, without a new failure (the poller does the same on each failure). */
export function onTime(row: HealthRow, lastFailure: FailureKind, now: number, s: Settings): HealthChange | null {
  if (row.health !== 'warned' || row.firstFailureAt === null) return null;
  if (now - row.firstFailureAt < s.get('health_unreachable_days') * DAY || now - (row.warnedAt ?? now) < s.get('health_unreachable_grace_days') * DAY) return null;
  const next: HealthRow = { ...row, health: 'unreachable', unreachableSince: now };
  return { row: next, notices: [{ kind: 'seed_unreachable', stateKey: episode(next), failure: lastFailure }], indexChanged: true, transition: { from: 'warned', to: 'unreachable' } };
}

/** The host-incident rule (27.2): this failure counts against nobody when the host's trouble is this widespread. */
export function isHostIncident(failedLastHour: number, seedsOnHost: number, s: Settings): boolean {
  if (seedsOnHost <= 0 || failedLastHour < s.get('host_incident_min_seeds')) return false;
  return failedLastHour / seedsOnHost > s.get('host_incident_ratio');
}
