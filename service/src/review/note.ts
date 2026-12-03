import type { Check, ModelOutcome } from './evidence';

const MAX_NOTE_LENGTH = 400;

// Atomic claims drawn from the verifier's fact codes. Each fragment must be true of the
// checked revision by itself. Avoid conclusions about safety or facts inferred from a failure.
const claims: Readonly<Record<string, readonly string[]>> = {
  exact_tag_and_commit: [
    'the advertised tag and fetched commit match this release',
    'Git returned the expected tag and commit',
  ],
  manifest_valid_for_release: ['the manifest names this seed and version and passed validation'],
  tree_structure_valid: ['the seed tree passed the file and path checks'],
  full_tree_checked: ['the verifier found no private-key blocks in the checked source files'],
  matches_published_version: ['the observed release matches the recorded pins', 'the verifier confirmed the published release pins'],
  tag_not_advertised: ['the repository did not advertise this release tag'],
  advertised_identity_changed: ['the advertised tag did not resolve uniquely to the recorded tag and commit', 'the advertised source did not confirm the recorded release identity'],
  fetched_commit_changed: ['the fetched commit differs from the expected commit'],
  recorded_pin_mismatch: ['the tree or content hash differs from the recorded pins'],
  manifest_version_mismatch: ['the manifest version differs from the tag version'],
  manifest_name_mismatch: ['the manifest names a different seed'],
  secret_in_tree: ['the verifier found a private-key block in a file it read'],
  full_tree_not_read: ['the verifier did not finish scanning the source files', 'the private-key scan remains incomplete'],
  recorded_hash_unchecked: ['the verifier could not check the recorded content hash'],
  awaiting_signed_index: ['the verifier has no matching signed-index entry for these pins'],
  timeout: ['the source check timed out before it could verify the release'],
};

const subjects: Readonly<Record<Check['rule'], string>> = {
  'release-source-v1': 'source identity',
  'release-manifest-v1': 'manifest',
  'release-tree-v1': 'tree structure',
  'release-key-scan-v1': 'private-key scan',
  'release-pin-v1': 'recorded pins',
};

export function explainCheck(check: Check): readonly string[] {
  const subject = 'the ' + subjects[check.rule] + ' check';
  return claims[check.fact] ?? [
    subject + (check.status === 'fail' ? ' failed' : check.status === 'pass' ? ' passed' : ' remains unverified'),
  ];
}

export function objectiveOutcome(checks: readonly Check[]): ModelOutcome {
  return checks.some(check => check.status === 'fail') ? 'needs_review' :
    checks.some(check => check.status === 'unknown') ? 'unable_to_verify' : 'consistent';
}

export function primaryChecks(checks: readonly Check[]): Check[] {
  const outcome = objectiveOutcome(checks);
  const status = outcome === 'needs_review' ? 'fail' : outcome === 'unable_to_verify' ? 'unknown' : 'pass';
  return checks.filter(check => check.status === status);
}

const escapePattern = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const group = (choices: readonly string[]) => '(' + choices.map(escapePattern).join('|') + ')';
const capitalized = (s: string) => s[0]!.toUpperCase() + s.slice(1);

// The model writes one or two clauses and chooses their framing, wording, and supporting
// fact. The origin validates that same text against the logged checks before storing it.
export function notePattern(focus: Check, checks: readonly Check[]): string {
  const main = explainCheck(focus);
  const supporting = checks.filter(check => check.status !== 'not_applicable' && check.rule !== focus.rule).flatMap(explainCheck);
  const lead = '(' + group(main.map(capitalized)) + '|(For this release, |The verifier found that )' + group(main) + ')';
  const second = supporting.length ? '(, and ' + group(supporting) + '|\\. Also, ' + group(supporting) +
    '|\\. ' + group(supporting.map(capitalized)) + ')?' : '';
  return '^' + lead + second + '\\.$';
}

export function validatedNote(checks: readonly Check[], response: unknown) {
  if (response === null || typeof response !== 'object') return null;
  const { outcome, rule, note } = response as Record<string, unknown>;
  const expected = objectiveOutcome(checks);
  const acceptedOutcome = outcome === expected ? expected : outcome === 'unable_to_verify' ? outcome : null;
  if (!acceptedOutcome || Object.keys(response).length !== 3 ||
      typeof note !== 'string' || note.length > MAX_NOTE_LENGTH || /[^\x20-\x7e]/.test(note)) return null;
  const focus = primaryChecks(checks).find(check => check.rule === rule);
  if (!focus || !new RegExp(notePattern(focus, checks)).test(note)) return null;
  return { outcome: acceptedOutcome, note, rule: focus.rule };
}
