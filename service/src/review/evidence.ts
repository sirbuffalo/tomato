import type { Svc } from '../auth/svc';
import type { ReleaseRule } from '../rules/review';
import { readVersion } from '../seed/read';
import { readSettingsOf } from '../verify';
import { objectiveOutcome, validatedNote } from './note';

export interface ReleaseTarget {
  id: number;
  seed: string;
  seed_id: number;
  read_url: string;
  subdir: string;
  version: string;
  tag: string;
  tag_oid: string;
  commit_oid: string;
  state: string;
  gone_at: number | null;
  moved_commit_oid: string | null;
  tree_oid: string | null;
  content_hash: string | null;
  verified: string | null;
  verifier_reason: string | null;
  verification_finished: number | null;
  published: number;
}

export function releaseTarget(svc: Svc, id: number) {
  return svc.db.prepare('SELECT * FROM review_release_targets WHERE id = ?').bind(id).first<ReleaseTarget>();
}

type Status = 'pass' | 'fail' | 'unknown' | 'not_applicable';
export interface Check {
  rule: ReleaseRule;
  status: Status;
  fact: string;
}

export type ModelOutcome = 'consistent' | 'needs_review' | 'unable_to_verify';

export interface ReviewModel {
  readonly name: string;
  // Only server-generated rule IDs and enums, without repository strings, identity,
  // candidate content or human evidence. Treat every authored note as untrusted.
  assess(checks: ReadonlyArray<Check>, signal: AbortSignal): Promise<unknown>;
}

export class InvalidReviewOutput extends Error {}

const row = (rule: ReleaseRule, status: Status, fact: string): Check => ({ rule, status, fact });
const source = 'release-source-v1';
const manifest = 'release-manifest-v1';
const tree = 'release-tree-v1';
const scan = 'release-key-scan-v1';
const pin = 'release-pin-v1';
const unavailable = (fact: string) => [row(source, 'unknown', fact)];

async function checkRelease(svc: Svc, target: ReleaseTarget): Promise<Check[]> {
  const { settings, deps } = svc;
  const limits = readSettingsOf(settings);
  limits.fetch.maxMs = Math.min(limits.fetch.maxMs, 5000);
  const current = await deps.tagSource.listTags(target.read_url, {
    maxTags: settings.get('tags_max'),
    maxBytes: settings.get('ls_refs_max_bytes'),
    maxMs: limits.fetch.maxMs,
  });
  if (!current.ok) return unavailable(current.error);
  const refs = current.tags.filter(ref => ref.name === target.tag);
  if (!refs.length) return [row(source, 'fail', 'tag_not_advertised')];
  const ref = refs[0]!;
  if (refs.length !== 1 || ref.oid !== target.tag_oid || ref.commit !== target.commit_oid) {
    return [row(source, 'fail', 'advertised_identity_changed')];
  }

  const read = await readVersion(deps.gitFetcher, {
    readUrl: target.read_url, subdir: target.subdir, seedName: target.seed, tagVersion: target.version,
    tagOid: target.tag_oid, expectedCommit: target.commit_oid,
  }, limits);

  if (read.kind === 'stale') return [row(source, 'fail', 'fetched_commit_changed')];
  if (read.kind === 'transient') return unavailable(read.reason);
  if (read.kind === 'reject') {
    const code = read.reason;
    if (code === 'tag_not_a_commit' || code === 'bad_git_url') return [row(source, 'fail', code)];
    if (code === 'host_unsupported' || code === 'seed_too_large_to_verify') return unavailable(code);
    const rule = code === 'secret_in_tree' ? scan : code === 'bad_tree' ? tree : manifest;
    return [row(source, 'pass', 'exact_tag_and_commit'), row(rule, 'fail', code)];
  }

  const { record } = read;
  let original = row(pin, 'not_applicable', 'no_recorded_version');
  if (target.tree_oid !== null) {
    original = record.treeOid !== target.tree_oid || (target.content_hash !== null && record.contentHash !== null && record.contentHash !== target.content_hash)
      ? row(pin, 'fail', 'recorded_pin_mismatch')
      : target.content_hash !== null && record.contentHash === null
        ? row(pin, 'unknown', 'recorded_hash_unchecked')
        : target.published ? row(pin, 'pass', 'matches_published_version') : row(pin, 'unknown', 'awaiting_signed_index');
  }
  return [
    row(source, 'pass', 'exact_tag_and_commit'),
    row(manifest, 'pass', 'manifest_valid_for_release'),
    row(tree, 'pass', 'tree_structure_valid'),
    record.contentHash === null ? row(scan, 'unknown', 'full_tree_not_read') : row(scan, 'pass', 'full_tree_checked'),
    original,
  ];
}

export async function collectAdvice(svc: Svc, target: ReleaseTarget, model: ReviewModel | undefined) {
  let checks: Check[];
  try {
    checks = await checkRelease(svc, target);
  } catch {
    checks = unavailable('read_unavailable');
  }
  const objective = objectiveOutcome(checks);
  let outcome: ModelOutcome = 'unable_to_verify';
  let note: string | null = null;
  let citedRule: ReleaseRule | null = null;
  let run = model ? 'unavailable' : 'not_configured';
  if (model) {
    const signal = AbortSignal.timeout(8000);
    let abort: (() => void) | undefined;
    try {
      const deadline = new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
      });
      const response = validatedNote(checks, await Promise.race([
        model.assess(checks, signal), deadline,
      ]));
      if (response) {
        ({ outcome, note, rule: citedRule } = response);
        run = 'completed';
      } else {
        run = 'invalid_output';
      }
    } catch (error) {
      run = signal.aborted ? 'timeout' : error instanceof InvalidReviewOutput ? 'invalid_output' : 'unavailable';
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  }
  return { model: model?.name ?? null, outcome, note, evidence: { checks, objective, run, citedRule } };
}
