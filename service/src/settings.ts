// The settings reader (architecture section 17, D169a): "freeze less than more".
//
// EVERY number that limits, schedules or caps something is a row of the `settings` table with a DEFAULT IN CODE,
// which is this file. Nothing here is part of the 1.x promise; the defaults are the designer's proposals for Davis
// to confirm (open question 3). Code reads a setting through `Settings.get`; it never hard-codes a limit
// (tools/lint.mjs cannot see that rule, a reviewer does).
//
// Stage 1: every setting of section 17 is here with its default (a test fails when the document names one that is
// not), plus the limits of sections 7, 8.3, 11.4 and 27. Later stages add the keys they need; a key that is not here
// is a bug in the stage that uses it. A stored value that is unknown, of the wrong type or out of range is IGNORED
// (the code default is used) and listed in `rejected`, so a bad row can never stop the service.

export type SettingKind =
  | { type: 'int'; min: number; max: number }
  | { type: 'bool' }
  | { type: 'enum'; values: readonly string[] }
  | { type: 'string_list' }
  | { type: 'string' }
  | { type: 'ratio' };

export interface SettingDef<V> {
  readonly default: V;
  readonly kind: SettingKind;
  /** One line: what it controls (the doc's table has the long form). */
  readonly about: string;
}

const int = (def: number, min: number, max: number, about: string): SettingDef<number> => ({
  default: def,
  kind: { type: 'int', min, max },
  about,
});
const bool = (def: boolean, about: string): SettingDef<boolean> => ({ default: def, kind: { type: 'bool' }, about });
const choice = <T extends string>(def: T, values: readonly T[], about: string): SettingDef<T> => ({
  default: def,
  kind: { type: 'enum', values },
  about,
});
const str = (def: string, about: string): SettingDef<string> => ({ default: def, kind: { type: 'string' }, about });
const list = (def: readonly string[], about: string): SettingDef<readonly string[]> => ({
  default: def,
  kind: { type: 'string_list' },
  about,
});

const DAY = 86_400;
const HUGE = 2 ** 31;

/** The defaults of section 17 (and of 7, 8.3, 11.4 and 27). Keys with a dot are the doc's own names. */
export const SETTING_DEFS = {
  // accounts and caps (11.5)
  package_cap: int(25, 0, 100_000, 'seeds an unverified account may hold (pending, active, suspended)'),
  verified_cap: int(500, 0, 1_000_000, 'seeds a verified account may hold'),
  backfill_max_versions: int(50, 0, 10_000, 'tags verified on the first read of a new seed'),
  // polling (8.2, 8.3: the daily floor, the tiers)
  poll_floor_s: int(DAY, 60, 365 * DAY, 'the daily floor: the longest interval of any listed seed'),
  poll_hot_s: int(3 * 3600, 60, 365 * DAY, 'interval of the hot tier'),
  poll_warm_s: int(6 * 3600, 60, 365 * DAY, 'interval of the warm tier'),
  poll_hot_days: int(7, 0, 3650, 'a new tag in this many days puts a seed in the hot tier'),
  poll_warm_days: int(60, 0, 3650, 'a new tag in this many days puts a seed in the warm tier'),
  poll_viewed_days: int(3, 0, 3650, 'a view in this many days puts a seed in the warm tier'),
  poll_pending_s: int(3600, 60, 365 * DAY, 'interval of a seed with no recorded version yet'),
  poll_overdue_s: int(2 * DAY, 60, 365 * DAY, 'past this a seed shows as poll lag'),
  poll_seeds_per_message: int(1, 1, 100, 'seeds per Queue message'),
  poll_batch: int(60, 1, 10_000, 'seeds sent to the queue by one minute tick'),
  verify_per_poll: int(10, 1, 1_000, 'candidate tags queued by one read'),
  poll_lease_s: int(600, 10, 86_400, 'the lease a tick or a view takes on a seed before it queues the poll (8.3)'),
  poll_jitter_pct: int(10, 0, 50, 'plus or minus this percent of jitter on a seed\'s next poll'),
  // seed health and notices (27)
  health_warn_failures: int(6, 1, 1_000, 'consecutive failures before the warning mail'),
  health_warn_days: int(3, 0, 3650, 'days of failure before the warning mail'),
  health_unreachable_days: int(30, 1, 3650, 'days of failure before a seed is marked unreachable'),
  health_unreachable_grace_days: int(14, 0, 3650, 'days after the warning before a seed is marked unreachable'),
  host_incident_ratio: { default: 0.5, kind: { type: 'ratio' }, about: 'share of a host\'s seeds failing at once that counts against nobody' } as SettingDef<number>,
  host_incident_min_seeds: int(20, 1, 1_000_000, 'fewest seeds of one host for the incident rule to apply'),
  notice_reminder_days: int(30, 1, 3650, 'gap before a reminder of an unresolved health problem'),
  notice_reminder_max: int(3, 0, 100, 'most reminders of one problem'),
  notice_account_per_hour: int(6, 0, 10_000, 'ordinary notices to one account in an hour; the rest are folded into a digest'),
  notice_global_per_day: int(300, 0, 10_000_000, 'ordinary notices in a day; beyond it they wait for the next day'),
  notice_safety_global_per_day: int(2_000, 0, 10_000_000, 'hard ceiling of safety notices in a day (a breach is an alarm)'),
  host_reads_per_minute: int(30, 1, 100_000, 'the per-host politeness bucket (`host_reads_per_minute.HOST` sets it for one host)'),
  host_wait_s: int(60, 1, DAY, 'a due seed whose host has no token left waits this long before the tick looks at it again (8.3)'),
  host_backoff_default_s: int(600, 1, DAY, 'how long every seed of a host waits after a 429 that names no Retry-After (never longer than poll_floor_s)'),
  host_incident_window_s: int(3_600, 60, DAY, 'the window in which a host\'s failing seeds are counted for the incident rule (27.2: the last hour)'),
  refresh_cooldown_s: int(60, 0, DAY, 'floor between two reads of one seed from refresh, ask or publish'),
  tags_max: int(2_000, 1, 1_000_000, 'most tags read from one repository'),
  ls_refs_max_bytes: int(2_000_000, 1_000, 1_000_000_000, 'largest ls-refs answer accepted'),
  // verifier limits (9.2, 9.3)
  // These are PER-JOB READ CAPS that protect the Worker, not limits on a seed (section 29.6, D177a): a seed over them is still recorded
  // (with its tree oid and no seed hash v1) unless even its trees cannot be read (`seed_too_large_to_verify`).
  fetch_max_bytes: int(8_000_000, 1_000, 1_000_000_000, 'largest fetch response, counted while streaming and aborted at the cap'),
  fetch_max_ms: int(25_000, 100, 900_000, 'wall time of one fetch'),
  pack_max_objects: int(5_000, 1, 10_000_000, 'objects in one pack'),
  max_file_bytes: int(1_000_000, 1, 1_000_000_000, 'the largest object the verifier inflates and keeps (a bigger one is skipped, never kept)'),
  max_tree_bytes: int(5_000_000, 1, 1_000_000_000, 'the most inflated bytes of one verifier job, all objects together'),
  max_files: int(500, 1, 1_000_000, 'seed hash v1 is computed only for a tree of at most this many files'),
  max_depth: int(16, 1, 1_000, 'deepest directory the verifier walks'),
  tree_max_entries: int(100_000, 100, 10_000_000, 'tree entries the verifier visits in one job (a tree can share subtrees, so this is not the pack size)'),
  manifest_accept_targets: bool(false, '[seed] targets is accepted (open question 39): off until the compiler\'s manifest reader accepts the key'),
  pack_max_delta_depth: int(50, 1, 10_000, 'longest chain of deltas in a pack'),
  fetch_max_redirects: int(2, 0, 10, 'redirects followed on one request, each re-checked as a read URL (9.1)'),
  git_user_agent: str('tomato-seed-registry/1 (+https://seeds.tomatolang.com/about)', 'the User-Agent of every git request: it names the registry and a contact page, never credentials'),
  verify_attempts: int(6, 1, 100, 'tries of a transient failure'),
  verify_retry_base_s: int(600, 1, DAY, 'first retry delay, doubled each time'),
  // generator (6)
  generate_debounce_s: int(20, 0, 3600, 'a burst of changes makes one serial'),
  generate_min_gap_s: int(60, 0, 3600, 'the fewest seconds between two serials'),
  index_shards: int(16, 1, 256, 'pieces for owners/ and seeds/'),
  index_cache_head_s: int(30, 0, 3600, 'cache time of head.toml and log/checkpoint'),
  index_cache_stale_s: int(300, 0, DAY, 'stale-while-revalidate for mutable index files'),
  index_cache_immutable_s: int(31_536_000, 0, 31_536_000, 'cache time for immutable index files'),
  index_piece_max_bytes: int(32_000_000, 1024, 50_000_000, 'largest uncompressed published index piece'),
  index_policy_version: int(1, 1, HUGE, 'version of the published listing policy'),
  index_policy_notice_days: int(60, 0, 3650, 'notice period of the published listing policy'),
  index_policy_grace_days: int(90, 0, 3650, 'demotion grace period of the published listing policy'),
  generate_lease_s: int(1_200, 901, DAY, 'generator lease, longer than a Queue consumer can run'),
  generate_log_page: int(2_000, 256, 10_000, 'leaves fetched in a D1 rebuild page'),
  log_proof_max_tiles: int(24, 1, 128, 'most distinct R2 tiles read by a single proof'),
  log_proof_window_s: int(3_600, 1, DAY, 'window for the keyed-IP proof rate counter'),
  // abuse (11)
  'human_check.web': choice('turnstile', ['turnstile', 'pow', 'both', 'off'], 'scheme for web forms'),
  'human_check.cli': choice('pow', ['turnstile', 'pow', 'both', 'off'], 'scheme for command-line clients'),
  'human_check.required_for': list(
    ['signup', 'list_seed', 'login_link', 'verify_request', 'report'],
    'purposes that need the human check',
  ),
  // PLACEHOLDER: "set by the measurement of stage 10" (section 17). Stage 10 replaces it.
  'pow.maxnumber': int(50_000, 1, HUGE, 'proof-of-work difficulty (placeholder until stage 10 measures it)'),
  'pow.ttl_s': int(300, 1, DAY, 'how long a challenge is valid'),
  // rate limits (7, 11.4): the table of 11.4 as keys
  'rate.signup_per_ip_per_day': int(5, 0, HUGE, 'sign-ups per IP per day'),
  'rate.link_per_mailbox_per_hour': int(3, 0, HUGE, 'sign-in or sign-up links per mailbox per hour'),
  'rate.link_per_mailbox_per_day': int(10, 0, HUGE, 'sign-in or sign-up links per mailbox per day'),
  'rate.provider_start_per_ip_per_hour': int(30, 0, HUGE, 'provider sign-in starts per IP per hour'),
  'rate.log_proof_per_ip_per_hour': int(600, 0, HUGE, 'transparency-log proof requests per IP per hour'),
  'rate.list_seed_per_account_per_day': int(5, 0, HUGE, 'listings per account per day'),
  'rate.list_seed_per_ip_per_day': int(10, 0, HUGE, 'listings per IP per day'),
  'rate.refresh_per_account_per_hour': int(20, 0, HUGE, 'refreshes per account per hour'),
  'rate.ask_per_ip_per_hour': int(20, 0, HUGE, 'asks per IP per hour'),
  'rate.token_per_minute': int(60, 0, HUGE, 'requests per token per minute'),
  'rate.token_burst': int(10, 0, HUGE, 'burst of one token'),
  'rate.report_per_ip_per_day': int(10, 0, HUGE, 'reports per IP per day'),
  'rate.challenge_per_ip_per_hour': int(60, 0, HUGE, 'proof-of-work challenges per IP per hour'),
  'rate.device_per_ip_per_hour': int(10, 0, HUGE, 'device-login starts per IP per hour'),
  'rate.source_change_per_seed_per_day': int(2, 0, HUGE, 'source moves per seed per day'),
  'rate.yank_per_account_per_day': int(30, 0, HUGE, 'yanks per account per day'),
  'rate.registry_change_per_account_per_hour': int(60, 0, HUGE, 'source moves, withdrawals, short-name changes, and verification requests'),
  'rate.name_requests_open_per_account': int(5, 0, HUGE, 'open short-name requests per account'),
  'rate.signin_link_per_ip_per_hour': int(20, 0, HUGE, 'email links (sign-up or sign-in) asked for per IP per hour'),
  'rate.link_confirm_per_ip_per_hour': int(60, 0, HUGE, 'clicks on an email link per IP per hour'),
  'rate.provider_callback_per_ip_per_hour': int(60, 0, HUGE, 'provider callbacks per IP per hour'),
  'rate.provider_signup_per_ip_per_hour': int(20, 0, HUGE, 'provider sign-up forms submitted per IP per hour'),
  'rate.device_approve_per_account_per_hour': int(30, 0, HUGE, 'device user-code tries per account per hour'),
  'rate.device_token_per_ip_per_hour': int(2_000, 0, HUGE, 'device-code polls per IP per hour (the interval is the real limit)'),
  'rate.account_change_per_account_per_hour': int(60, 0, HUGE, 'changes to an account (tokens, sign-in methods, preferences, sign-out) per account per hour'),
  'rate.verification_open_per_account': int(1, 0, HUGE, 'open verification requests per account'),
  // accounts and tokens (10, design 1.3)
  email_key_strip_plus: bool(true, 'one account per mailbox: remove +tag'),
  disposable_domains: list([], 'refused mail domains (a reviewer edits the list)'),
  username_similar_min_len: int(4, 2, 32, 'shortest username that the one-edit lookalike flag applies to (design 1.2)'),
  token_default_ttl_days: int(365, 1, 3650, 'default life of an API token'),
  token_max_ttl_days: int(730, 1, 3650, 'longest life of an API token'),
  tokens_per_account: int(20, 1, 10_000, 'API tokens per account'),
  session_ttl_days: int(30, 1, 3650, 'sliding session life'),
  // passkeys and recovery codes (10, design 1.3 and 1.6; stage 6)
  'passkey.rp_id': str('', 'the WebAuthn RP ID; empty means the host of site_origin. CHANGING IT MAKES EVERY STORED PASSKEY UNUSABLE'),
  'passkey.challenge_ttl_s': int(300, 30, 3_600, 'life of a passkey challenge (registration or sign-in); it works once'),
  passkey_label_max_chars: int(64, 1, 64, 'longest label of a passkey'),
  webauthn_challenges_open_max: int(20_000, 10, 10_000_000, 'passkey challenges open in all (webauthn_challenges_full)'),
  webauthn_challenges_per_account_max: int(5, 1, 100, 'registration challenges open for one account'),
  email_change_window_days: int(7, 1, 365, 'days a confirmed change of email address waits before it takes effect; the old address can cancel it until then (design 1.6)'),
  reviewer_recovery_delay_days: int(14, 1, 365, 'days before a reviewer can complete an account recovery'),
  reviewer_recovery_note_max_chars: int(500, 1, 500, 'longest reviewer recovery audit note; never an ID number'),
  recoveries_open_max: int(1_000, 1, 100_000, 'open reviewer recoveries in all; at most one per account'),
  'rate.recovery_confirm_per_ip_per_hour': int(20, 0, HUGE, 'reviewer recovery mailbox proof attempts per IP per hour'),
  recovery_code_chars: int(20, 20, 40, 'characters of a recovery code, five random bits each: at least 20 (100 bits, S2)'),
  'rate.passkey_options_per_ip_per_hour': int(60, 0, HUGE, 'passkey challenges asked for per IP per hour'),
  'rate.passkey_signin_per_ip_per_hour': int(60, 0, HUGE, 'passkey sign-in attempts per IP per hour'),
  'rate.email_change_per_account_per_day': int(5, 0, HUGE, 'changes of email address asked for per account per day (each mails a link to the new address)'),
  'rate.recovery_code_per_ip_per_hour': int(20, 0, HUGE, 'recovery-code sign-in attempts per IP per hour'),
  // privacy retention (16)
  evidence_retention_days: int(30, 0, 3650, 'verification text and links, after the decision'),
  ip_retention_days: int(90, 0, 3650, 'keyed IP hashes'),
  ip_hmac_rotate_days: int(30, 1, 3650, 'rotation of the IP HMAC secret'),
  report_retention_days: int(365, 0, 3650, 'closed reports'),
  audit_retention_days: int(1_095, 0, 36_500, 'audit rows, then pseudonymised'),
  // housekeeping
  pending_seed_ttl_days: int(14, 1, 3650, 'a listed seed with no version is withdrawn after this'),
  backup_retention_days: int(90, 1, 36_500, 'lifecycle of the backup bucket'),
  // refresh on view (8.4)
  view_refresh_after_s: int(900, 0, DAY, 'a view of a seed whose last good poll is older than this queues a refresh'),
  view_refresh_min_gap_s: int(300, 0, DAY, 'the fewest seconds between two view-triggered refreshes of one seed'),
  view_poll_per_ip_per_hour: int(20, 0, HUGE, 'view-triggered polls per IP per hour'),
  view_poll_per_minute: int(30, 0, HUGE, 'view-triggered polls per minute, all visitors together'),
  view_mark_gap_s: int(3_600, 60, DAY, 'a view writes seeds.last_viewed_at (the warm tier) at most once in this many seconds'),
  // sign-in providers (10.1): five optional extra ways in, each off until switched on. A secret is a Worker secret, never a setting.
  'signin.github.enabled': bool(false, 'GitHub sign-in (needs its secret)'),
  'signin.gitlab.enabled': bool(false, 'GitLab sign-in (needs its secret)'),
  'signin.google.enabled': bool(false, 'Google sign-in (needs its secret)'),
  'signin.apple.enabled': bool(false, 'Apple sign-in (needs its secret)'),
  'signin.microsoft.enabled': bool(false, 'Microsoft sign-in (needs its secret)'),
  'signin.github.client_id': str('', 'GitHub OAuth client id (public)'),
  'signin.gitlab.client_id': str('', 'GitLab OAuth client id (public)'),
  'signin.google.client_id': str('', 'Google OAuth client id (public)'),
  'signin.microsoft.client_id': str('', 'Microsoft client id (public)'),
  'signin.apple.team_id': str('', 'Apple developer team id'),
  'signin.apple.key_id': str('', 'Apple key id'),
  'signin.apple.services_id': str('', 'Apple Services id'),
  'signin.apple.secret_ttl_s': int(300, 60, 15_777_000, 'life of the signed client secret made for each Apple call'),
  'signin.apple.domain_association': str('', 'text served at /.well-known/apple-developer-domain-association.txt'),
  'signin.gitlab.issuer': str('https://gitlab.com', 'GitLab issuer (a self-managed GitLab)'),
  'signin.link_by_verified_email.github': bool(true, 'link a GitHub sign-in to the account with the same verified email'),
  'signin.link_by_verified_email.gitlab': bool(true, 'link a GitLab sign-in to the account with the same verified email'),
  'signin.link_by_verified_email.google': bool(true, 'link a Google sign-in to the account with the same verified email'),
  'signin.link_by_verified_email.microsoft': bool(false, 'link a Microsoft sign-in to the account with the same verified email'),
  'signin.stepup_s': int(600, 0, DAY, 'a sign-in this recent is needed to link or unlink a method'),
  oauth_state_ttl_s: int(600, 30, DAY, 'life of a provider callback state'),
  'signin.pending_ttl_s': int(900, 60, DAY, 'life of the sealed cookie that holds a provider identity between the callback and the sign-up form or link (10.3)'),
  'signin.result_ttl_s': int(120, 10, 3_600, 'life of the sealed hand-over from Apple\'s cross-site callback to the same-site page that finishes it (10.3)'),
  jwt_skew_s: int(60, 0, 3_600, 'clock skew allowed on exp and iat of a provider ID token'),
  jwks_refetch_min_s: int(60, 0, DAY, 'fewest seconds between two refetches of a provider\'s keys for an unknown kid'),
  provider_fetch_timeout_ms: int(10_000, 500, 60_000, 'wall time of one call to a sign-in provider'),
  provider_response_max_bytes: int(65_536, 1_024, 1_000_000, 'largest answer accepted from a sign-in provider (counted while reading)'),
  // sessions, links, devices (10, 25.1)
  site_origin: str('https://seeds.tomatolang.com', 'the public origin of the site: links in mail and the redirect URIs of the providers (a proposal)'),
  site_status_poll_s: int(5, 2, 60, 'seconds between browser checks for a submitted seed'),
  site_status_poll_for_s: int(90, 5, 600, 'seconds of automatic submission checks per page visit'),
  site_privacy_effective_date: str('', 'effective date of the public privacy notice, set at cutover'),
  session_touch_s: int(300, 0, DAY, 'a session is slid forward at most this often'),
  csrf_anon_ttl_s: int(3_600, 60, DAY, 'life of the CSRF cookie of a visitor with no session (the sign-up and link forms)'),
  device_interval_s: int(5, 1, 60, 'seconds a device-login client must wait between two polls (RFC 8628)'),
  device_slow_down_s: int(5, 1, 60, 'seconds added to the interval when a client polls too fast (slow_down)'),
  device_poll_max_per_code: int(2_000, 10, 100_000, 'polls of one device code accepted before it is refused as expired (a bound on one row\'s writes)'),
  token_expired_keep_days: int(30, 0, 3650, 'an expired API token is deleted this many days after it expired (it counts against tokens_per_account until then)'),
  token_touch_s: int(300, 0, DAY, 'last_used_at of an API token is written at most this often'),
  token_label_max_chars: int(64, 1, 64, 'longest label of an API token or device'),
  token_seeds_max: int(50, 1, 100, 'seeds one API token may be limited to'),
  email_max_chars: int(254, 3, 254, 'longest email address accepted'),
  'turnstile.site_key': str('', 'the public Turnstile site key drawn on the sign-up and sign-in forms (stage 7 owns the check itself)'),
  jwks_cache_s: int(3600, 0, 7 * DAY, 'cache of a provider\'s signing keys'),
  // mail (10.5)
  'mail.provider': choice('cloudflare', ['cloudflare', 'resend', 'ses', 'fake'], 'the mailer behind the Mailer interface'),
  'mail.domain': str('', 'the sending domain (set at onboarding)'),
  'mail.from': str('no-reply@tomatolang.com', 'the visible sender (a proposal)'),
  'mail.reply_to': str('', 'reply-to address, none by default'),
  outbox_retention_days: int(7, 1, 3650, 'a mail not sent in this time is erased from the outbox anyway'),
  outbox_max_attempts: int(6, 1, 100, 'tries of one mail before it is given up (dead) and erased'),
  outbox_retry_base_s: int(60, 1, DAY, 'first retry delay of a mail, doubled each time'),
  outbox_send_batch: int(20, 1, 1_000, 'mails one sender run takes'),
  outbox_lease_s: int(300, 30, DAY, 'a mail marked sending longer than this is tried again'),
  notice_digest_gap_s: int(3_600, 60, DAY, 'the wait before folded notices of one account are mailed as one digest'),
  // the seed page (28)
  page_text_max_bytes: int(65_536, 1_024, 1_000_000, 'largest page text (SEED.md or README.md) kept; longer is cut'),
  notes_max_bytes: int(4_096, 256, 65_536, 'largest release notes kept'),
  seed_page_file: str('SEED.md', 'the page-text file name (SEEDPAGE.md is the alternative); not promised'),
  verify_extract_api: bool(false, 'the optional public-function scan (28.5)'),
  // ---- LIMITS (section 29, common rule 12). Group A: what the registry STORES or READS as metadata. Tight. Seed CODE is never stored here and is not limited.
  // per-text sizes (a larger manifest string is rejected: manifest_field_too_long; page text and notes are cut and say so)
  manifest_max_bytes: int(65_536, 1_024, 1_000_000, 'largest tomato.toml the verifier reads (manifest_too_large)'),
  description_max_chars: int(500, 10, 1_000, 'longest description (manifest_field_too_long)'),
  license_max_chars: int(100, 10, 200, 'longest license string'),
  manifest_string_max_chars: int(256, 16, 1_000, 'longest other string of a manifest (names, versions, module names)'),
  manifest_deps_max: int(100, 1, 200, 'entries in [seeds] and in [test-seeds] of one manifest each (too_many_dependencies)'),
  manifest_modules_max: int(200, 1, 250, 'modules of one manifest (too_many_modules)'),
  manifest_targets_max: int(8, 1, 32, 'targets of one manifest (too_many_targets)'),
  changelog_file_max_bytes: int(262_144, 1_024, 4_000_000, 'largest CHANGELOG.md the verifier reads to find one version\'s section'),
  git_url_max_chars: int(512, 32, 512, 'longest git or read URL (bad_git_url)'),
  subdir_max_chars: int(256, 1, 256, 'longest subdir'),
  report_text_max_bytes: int(4_096, 100, 8_192, 'longest report text (body_too_large)'),
  report_contact_max_chars: int(256, 0, 256, 'longest report contact'),
  verification_text_max_bytes: int(4_096, 100, 8_192, 'longest verification evidence text'),
  verification_links_max_bytes: int(2_048, 100, 4_096, 'longest verification links field'),
  // counts per owner
  versions_per_seed_max: int(1_000, 1, 100_000, 'versions of one seed (version_limit_reached)'),
  tag_rows_per_seed_max: int(4_000, 1, 100_000, 'tag rows kept for one seed (tag_limit_reached)'),
  tag_events_per_seed_max: int(500, 1, 100_000, 'reviewers\' queue rows of one seed (tag_events_limit_reached)'),
  yanks_per_version_max: int(20, 1, 1_000, 'yanks and undoings of one version (yank_limit_reached)'),
  passkeys_per_account: int(10, 1, 100, 'passkeys of one account (passkey_limit_reached)'),
  recovery_codes_per_account: int(10, 1, 100, 'recovery codes of one account'),
  sessions_per_account: int(20, 1, 1_000, 'sessions of one account: the oldest is removed first (session_limit_reached)'),
  device_codes_per_account_max: int(5, 1, 100, 'device-login codes pending or approved for one account (device_code_limit_reached)'),
  device_codes_open_max: int(20_000, 10, 10_000_000, 'device-login codes open in all, started with no sign-in (device_codes_full)'),
  device_code_ttl_s: int(600, 60, 3_600, 'life of a device-login code'),
  link_ttl_s: int(900, 60, 86_400, 'life of an email link'),
  outbox_per_account_max: int(50, 1, 10_000, 'mails waiting for one account (outbox_full)'),
  notices_per_account_max: int(500, 1, 100_000, 'notice rows of one account (notice_limit_reached)'),
  notice_account_per_day: int(24, 0, 10_000, 'ordinary notices to one account in a day; the rest are suppressed as throttled'),
  verification_requests_per_account_max: int(20, 1, 1_000, 'verification requests of one account, all time'),
  short_names_per_seed_max: int(3, 1, 100, 'active short names of one seed'),
  reports_open_max: int(5_000, 1, 1_000_000, 'open reports in all (reports_full)'),
  reserved_words_max: int(5_000, 1, 100_000, 'rows of the reviewers\' reserved-words list (reserved_words_full)'),
  disposable_domains_max: int(20_000, 1, 1_000_000, 'rows of the disposable-domains list (disposable_domains_full)'),
  accounts_per_day_max: int(500, 0, 1_000_000, 'sign-ups in a day in all (signups_paused)'),
  audit_per_actor_per_day: int(2_000, 1, 1_000_000, 'audit rows one account, token or reviewer writes in a day (audit_rate)'),
  audit_archive_after_days: int(90, 1, 36_500, 'audit rows older than this are archived to R2 and then removed from D1'),
  log_leaves_per_day_max: int(20_000, 1, 10_000_000, 'transparency-log leaves in a day (log_leaves_per_day)'),
  index_keep_serials: int(200, 2, 100_000, 'serials whose index_pieces rows and heads/ files are kept'),
  rate_counter_keep_s: int(172_800, 3_600, 30 * DAY, 'rate_counters rows older than this are deleted'),
  poll_failures_max: int(10_000, 1, 1_000_000, 'the failure counter of a seed stops counting here'),
  housekeeping_delete_batch: int(1_000, 10, 100_000, 'rows one housekeeping run deletes from one table'),
  // jobs and queue (8, 18)
  queue_max_inflight: int(1_000, 1, 1_000_000, 'jobs sent and not finished; past it no more are sent (queue_full)'),
  queue_max_retries: int(5, 0, 100, 'retries of one queue message before it goes to the dead-letter queue'),
  queue_message_max_bytes: int(4_096, 256, 131_072, 'largest job message the service sends (Cloudflare\'s limit is 128 KB)'),
  queue_retry_base_s: int(30, 1, 3_600, 'the first delay before a failed job is tried again, doubled each time (up to queue_max_retries)'),
  'storage.measure_max_pages': int(100, 1, 100_000, 'most pages (1,000 objects each) of an R2 listing the size measure reads in one run'),
  // request bodies and lists (7): the global limit above, and one per endpoint
  'body_max.seeds': int(4_096, 256, 65_536, 'POST /seeds body'),
  'body_max.ask': int(1_024, 128, 65_536, 'POST /ask body'),
  'body_max.source': int(4_096, 256, 65_536, 'PUT .../source body'),
  'body_max.yank': int(4_096, 256, 65_536, 'yank body'),
  'body_max.names': int(2_048, 128, 65_536, 'short-name body'),
  'body_max.verification': int(16_384, 256, 65_536, 'verification request body'),
  'body_max.reports': int(16_384, 256, 65_536, 'report body'),
  'body_max.tokens': int(2_048, 128, 65_536, 'token body'),
  'body_max.device': int(1_024, 128, 65_536, 'device-login body'),
  page_size_default: int(50, 1, 1_000, 'rows a list call returns when no limit is asked'),
  page_size_max: int(200, 1, 1_000, 'most rows a list call returns, however many are asked'),
  // storage budgets and the kill switch (29): the PLAN limit in bytes (the default is the Free plan), the percent that alerts, the percent that stops writes
  'storage.d1_limit_bytes': int(500_000_000, 1_000_000, 10_000_000_000_000, 'the D1 database size limit of the plan in use (Free: 500 MB, Paid: 10 GB)'),
  'storage.r2_limit_bytes': int(10_000_000_000, 1_000_000, 1_000_000_000_000_000, 'the R2 storage the plan includes or Davis budgets (Free: 10 GB-month)'),
  'storage.alert_pct': int(70, 1, 100, 'percent of a limit at which an alert is raised'),
  'storage.readonly_pct': int(90, 1, 100, 'percent of a limit at which the service stops writes that grow storage'),
  'storage.measure_interval_s': int(3_600, 60, DAY, 'how often the size is measured'),
  'service.read_only': bool(false, 'the manual kill switch: stop every write that grows storage'),
  // the idempotency window of section 7, and the body limit (stage 0)
  pow_used_max: int(20_000, 1, 1_000_000, 'unexpired used proof-of-work challenges'),
  short_name_requests_per_account_max: int(100, 1, 10_000, 'retained short-name requests per account'),
  idempotency_rows_max: int(20_000, 1, 1_000_000, 'stored registry write acknowledgements'),
  idempotency_lock_s: int(60, 30, DAY, 'time before a retry can take over a lost request'),
  seed_status_cache_s: int(5, 0, 60, 'public seed metadata cache lifetime'),
  short_name_hold_days: int(90, 0, 3650, 'reservation after a short name is released'),
  short_name_requests_keep_days: int(365, 0, 3650, 'retention for closed short-name requests without a current grant'),
  yank_reason_max_chars: int(500, 1, 500, 'longest public yank reason'),
  idempotency_ttl_s: int(DAY, 60, 30 * DAY, 'how long an Idempotency-Key is remembered'),
  api_max_body_bytes: int(65_536, 1_024, 10_000_000, 'largest request body of /api/v1/'),
} as const satisfies Record<string, SettingDef<unknown>>;

export type SettingKey = keyof typeof SETTING_DEFS;
type DefOf<K extends SettingKey> = (typeof SETTING_DEFS)[K];
/** The value type of a setting: the literal union for an enum, number, boolean, or string[]. */
export type SettingValue<K extends SettingKey> = DefOf<K> extends SettingDef<infer V> ? (V extends readonly string[] ? string[] : V extends string ? string : V) : never;

/** The settings whose value is a number (a limit, a window, a size). */
export type NumericSettingKey = { [K in SettingKey]: SettingValue<K> extends number ? K : never }[SettingKey];

export const SETTING_KEYS = Object.keys(SETTING_DEFS) as SettingKey[];

function validate(kind: SettingKind, value: unknown): boolean {
  switch (kind.type) {
    case 'int':
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= kind.min && value <= kind.max;
    case 'bool':
      return typeof value === 'boolean';
    case 'enum':
      return typeof value === 'string' && kind.values.includes(value);
    case 'string_list':
      return Array.isArray(value) && value.every((v) => typeof v === 'string');
    case 'string':
      return typeof value === 'string';
    case 'ratio':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
  }
}

/** Where overrides come from. The D1 source reads the `settings` table; tests use `memorySettings`. */
export interface SettingsSource {
  /** key -> JSON text, as stored. Keys the table does not hold are absent. */
  loadAll(): Promise<Map<string, string>>;
}

/** `host_reads_per_minute.HOST`: one number per host, validated like the setting it overrides. */
const HOST_LIMIT_PREFIX = 'host_reads_per_minute.';

export class Settings {
  private constructor(
    private readonly values: Map<SettingKey, unknown>,
    /** Keys whose stored value was refused (unknown, wrong type or out of range): the code default is used. */
    readonly rejected: string[],
    private readonly hostLimits: Map<string, number> = new Map(),
  ) {}

  static async load(source: SettingsSource): Promise<Settings> {
    const rows = await source.loadAll();
    const values = new Map<SettingKey, unknown>();
    const rejected: string[] = [];
    const hostLimits = new Map<string, number>();
    for (const [key, text] of rows) {
      const isHost = key.startsWith(HOST_LIMIT_PREFIX) && key.length > HOST_LIMIT_PREFIX.length && key.length <= HOST_LIMIT_PREFIX.length + 253;
      const def = isHost ? SETTING_DEFS.host_reads_per_minute : (SETTING_DEFS as Record<string, SettingDef<unknown>>)[key];
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        rejected.push(key);
        continue;
      }
      if (def === undefined || !validate(def.kind, parsed)) rejected.push(key);
      else if (isHost) hostLimits.set(key.slice(HOST_LIMIT_PREFIX.length).toLowerCase(), parsed as number);
      else values.set(key as SettingKey, parsed);
    }
    return new Settings(values, rejected, hostLimits);
  }

  /** The defaults only (no source): what a test or a first start uses. */
  static defaults(): Settings {
    return new Settings(new Map(), []);
  }

  /** The reads a minute one host may be sent: its own row `host_reads_per_minute.HOST` if there is one, else `host_reads_per_minute`. */
  hostReadsPerMinute(host: string): number {
    return this.hostLimits.get(host.toLowerCase()) ?? this.get('host_reads_per_minute');
  }

  get<K extends SettingKey>(key: K): SettingValue<K> {
    if (this.values.has(key)) return this.values.get(key) as SettingValue<K>;
    return SETTING_DEFS[key].default as SettingValue<K>;
  }
}

export function memorySettings(overrides: Partial<Record<SettingKey, unknown>> | Record<string, unknown> = {}): SettingsSource {
  return {
    async loadAll() {
      return new Map(Object.entries(overrides).map(([k, v]) => [k, JSON.stringify(v)] as [string, string]));
    },
  };
}

/** Reads the `settings` table of section 5 (key, value as JSON text). */
export function d1Settings(db: D1Database): SettingsSource {
  return {
    async loadAll() {
      const res = await db.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
      return new Map(res.results.map((r) => [r.key, r.value] as [string, string]));
    },
  };
}
