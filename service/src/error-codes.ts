// The error code table (architecture sections 7, 4.4, 9, 29; API.md). A CODE is stable and a command prints its own line from it; the
// message is for people and may change. Three classes:
//   api     a code of the API's error shape {"error": CODE, ...} (API.md)
//   reason  why a tag or a version was refused (4.4, 9.3): a code, NEVER free text from a git host
//   limit   a limit of section 29 (the trigger message is `limit:CODE`; `limitCodeFromError` reads it back)
// `status` is the HTTP status the API answers with (0 for a reason that is never an HTTP answer by itself).
import { ApiError } from './errors';

export type ErrorClass = 'api' | 'reason' | 'limit';
export interface ErrorCodeDef {
  readonly status: number;
  readonly class: ErrorClass;
  readonly about: string;
}

const api = (status: number, about: string): ErrorCodeDef => ({ status, class: 'api', about });
const reason = (about: string): ErrorCodeDef => ({ status: 0, class: 'reason', about });
const limit = (status: number, about: string): ErrorCodeDef => ({ status, class: 'limit', about });

export const ERROR_CODES = {
  // API.md
  bad_request: api(400, 'the body is not JSON, or a field is missing or of the wrong type'),
  bad_path: api(400, 'a malformed percent escape in the path'),
  invalid_name: api(400, 'a username or seed name that breaks design 1.2'),
  invalid_version: api(400, 'a version that is not MAJOR.MINOR.PATCH or -pre.N'),
  bad_git_url: api(400, 'a URL the registry will not read'),
  authorization_pending: api(400, 'device login: the person has not approved yet; keep polling at the interval'),
  slow_down: api(400, 'device login: polling too fast; the interval grew'),
  expired_token: api(400, 'device login: the code expired, was used, or never existed'),
  access_denied: api(400, 'device login: the person said no'),
  account_has_seeds: api(409, 'an account with a listed seed cannot be deleted: yank or move the seeds first'),
  username_unavailable: api(409, 'the username cannot be taken (design 1.2)'),
  step_up_required: api(403, 'a sign-in this recent is needed for this change: sign in again'),
  passkey_refused: api(400, 'a passkey could not be added: the ceremony was wrong, expired or already used (one answer for every reason)'),
  last_method: api(409, 'the last sign-in method of an account cannot be removed'),
  csrf_failed: api(403, 'the CSRF value is missing or wrong'),
  provider_unavailable: api(502, 'a sign-in provider could not be reached or gave an unusable answer'),
  sign_in_failed: api(403, 'a sign-in could not be completed (one message for every reason)'),
  unauthorized: api(401, 'no token, or an unknown, expired or revoked one'),
  forbidden: api(403, 'the token lacks the scope, is limited to other seeds, or the caller is not the owner'),
  session_required: api(403, 'a token cannot make a token'),
  human_check_failed: api(403, 'the human check refused'),
  package_cap_reached: api(403, 'listing past the cap of seeds (11.5)'),
  log_proof_not_found: api(404, 'a proof outside the published transparency log, or with invalid bounds'),
  log_proof_limit: api(503, 'a proof could not be built within the tile read limit'),
  not_found: api(404, 'no such route, seed or version'),
  method_not_allowed: api(405, 'known path, wrong method'),
  seed_exists: api(409, 'OWNER/name is already listed'),
  name_taken: api(409, 'a short name is held or requested by another'),
  seed_has_versions: api(409, 'a seed with a listed version is yanked, not deleted'),
  source_move_refused: api(409, 'a recorded version\'s tag is missing or at another commit at the new location'),
  already_yanked: api(409, 'a yank of a yanked version'),
  not_yanked: api(409, 'an undo of a version that is not yanked'),
  recovery_note_invalid: api(400, 'a reviewer recovery note is empty or is over reviewer_recovery_note_max_chars'),
  recovery_conflict: api(409, 'a reviewer recovery is already open or its replacement mailbox is unavailable'),
  verification_open: api(409, 'a verification request is already open for the account'),
  body_too_large: api(413, 'the body is over the limit of its endpoint'),
  write_in_progress: api(409, 'a request with the same key is in progress'),
  idempotency_full: limit(503, 'stored write acknowledgements: idempotency_rows_max'),
  pow_full: limit(503, 'used proof-of-work challenges: pow_used_max'),
  idempotency_key_reused: api(422, 'the key was used with another body'),
  rate_limited: api(429, 'a limit of section 11.4'),
  token_limit_reached: api(429, 'the account holds the most tokens it may'),
  internal: api(500, 'an unexpected failure; nothing is leaked'),
  human_check_unavailable: api(503, 'Turnstile could not be reached'),
  service_unavailable: api(503, 'maintenance, a dependency is down, or the service is read-only'),
  // reasons of tags and verifications (4.4, 8.2, 9.3)
  manifest_name_mismatch: reason('tomato.toml names another seed'),
  manifest_version_mismatch: reason('tomato.toml names another version than the tag'),
  not_a_seed: reason('no tomato.toml, or no [seed] table'),
  host_unavailable: reason('the host answered with an error or timed out, too many times'),
  host_unsupported: reason('the host does not speak the smart protocol'),
  bad_tree: reason('a symlink, a submodule, a bad path or a name clash'),
  not_text: reason('a text file that is not valid UTF-8 text'),
  too_many_tags: reason('more tags than tags_max'),
  response_too_large: reason('an answer over its size limit'),
  unreachable: reason('the repository could not be read for a long time'),
  skipped_backfill: reason('older than the backfill cap on a first listing'),
  conflict: reason('another tag already recorded this version at a different commit'),
  manifest_invalid: reason('tomato.toml is not valid, or has a table or key the manifest does not define'),
  unregistered_dependency: reason('[seeds] or [test-seeds] has a git or path form: only a project may use one'),
  bad_modules: reason('a module that does not fit the seed name, has no file, or has the name of a standard module'),
  secret_in_tree: reason('a private-key block in a file the verifier read'),
  tag_not_a_commit: reason('the tag does not name a commit'),
  seed_too_large_to_verify: reason('the verifier\'s read caps were exceeded: a limit of the verifier, not a fault of the seed (29.6)'),
  // limits of section 29: reasons of a rejected tag
  manifest_too_large: reason('tomato.toml is over manifest_max_bytes'),
  manifest_field_too_long: reason('a string of the manifest is over its limit'),
  too_many_dependencies: reason('more entries in [seeds] or [test-seeds] than manifest_deps_max'),
  too_many_modules: reason('more modules than manifest_modules_max'),
  too_many_targets: reason('more targets than manifest_targets_max'),
  // limits of section 29: the triggers (`limit:CODE`)
  version_limit_reached: limit(409, 'versions of one seed: versions_per_seed_max'),
  tag_limit_reached: limit(409, 'tag rows of one seed: tag_rows_per_seed_max'),
  tag_events_limit_reached: limit(409, 'moved-tag rows of one seed: tag_events_per_seed_max'),
  yank_limit_reached: limit(409, 'yanks of one version: yanks_per_version_max'),
  passkey_limit_reached: limit(409, 'passkeys of one account: passkeys_per_account'),
  recoveries_full: limit(503, 'open reviewer recoveries in all: recoveries_open_max'),
  recovery_codes_limit_reached: limit(409, 'recovery codes of one account: recovery_codes_per_account'),
  session_limit_reached: limit(409, 'sessions of one account: sessions_per_account'),
  device_code_limit_reached: limit(429, 'device-login codes of one account: device_codes_per_account_max'),
  webauthn_challenges_full: limit(503, 'passkey challenges open in all: webauthn_challenges_open_max'),
  webauthn_challenge_limit_reached: limit(429, 'registration challenges open for one account: webauthn_challenges_per_account_max'),
  device_codes_full: limit(503, 'device-login codes open in all: device_codes_open_max'),
  outbox_full: limit(429, 'mails waiting for one account: outbox_per_account_max'),
  notice_limit_reached: limit(409, 'notice rows of one account: notices_per_account_max'),
  name_requests_open: limit(429, 'open short-name requests: rate.name_requests_open_per_account'),
  short_name_limit_reached: limit(409, 'short names of one seed: short_names_per_seed_max'),
  reports_full: limit(503, 'open reports in all: reports_open_max'),
  reserved_words_full: limit(409, 'the reserved-words list: reserved_words_max'),
  disposable_domains_full: limit(409, 'the disposable-domains list: disposable_domains_max'),
  settings_full: limit(409, 'the settings table holds at most 1,000 rows'),
  signups_paused: limit(503, 'sign-ups in a day in all: accounts_per_day_max'),
  audit_rate: limit(429, 'audit rows of one actor in a day: audit_per_actor_per_day'),
  log_leaves_per_day: limit(503, 'log leaves in a day: log_leaves_per_day_max'),
  index_piece_too_large: limit(503, 'a shard archive exceeds index_piece_max_bytes'),
  index_pieces: limit(409, 'piece rows of one serial'),
  queue_full: limit(503, 'jobs in flight: queue_max_inflight'),
  read_only: limit(503, 'the service is read-only: storage budget or the manual kill switch (29.3)'),
} as const satisfies Record<string, ErrorCodeDef>;

export type ErrorCode = keyof typeof ERROR_CODES;
export const ERROR_CODE_LIST = Object.keys(ERROR_CODES) as ErrorCode[];

export function isErrorCode(code: string): code is ErrorCode {
  return Object.prototype.hasOwnProperty.call(ERROR_CODES, code);
}

/** The code in a trigger's message (`limit:package_cap_reached`), or null. The message is searched, because D1 wraps it in its own text. */
export function limitCodeFromError(e: unknown): ErrorCode | null {
  const text = e instanceof Error ? `${e.message} ${e.cause instanceof Error ? e.cause.message : ''}` : String(e);
  const m = /\blimit:([a-z_]+)/.exec(text);
  if (m === null || !isErrorCode(m[1] as string)) return null;
  return m[1] as ErrorCode;
}

/** True when a trigger refused the write because the fact is final (`immutable:TABLE`). */
export function isImmutableError(e: unknown): boolean {
  return /\bimmutable:[a-z_]+/.test(e instanceof Error ? e.message : String(e));
}

/** An ApiError for a code, with the status of the table. */
export function apiError(code: ErrorCode, message?: string, extra: Record<string, unknown> = {}): ApiError {
  const def = ERROR_CODES[code];
  return new ApiError(def.status === 0 ? 400 : def.status, code, message ?? def.about, extra);
}
