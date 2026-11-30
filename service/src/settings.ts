// The settings reader (architecture section 17, D169a): "freeze less than more".
//
// EVERY number that limits, schedules or caps something is a row of the `settings` table with a DEFAULT IN CODE,
// which is this file. Nothing here is part of the 1.x promise; the defaults are the designer's proposals for Davis
// to confirm (open question 3). Code reads a setting through `Settings.get`; it never hard-codes a limit
// (tools/lint.mjs cannot see that rule, a reviewer does).
//
// The table is a STUB in stage 0: the keys and defaults of section 17 and of the limits of sections 7 and 11.4.
// Stage 1 adds the real `settings` migration (stage 0's migration holds the table of section 5, nothing else),
// and later stages add the keys they need. A key that is not here is a bug in the stage that uses it.

export type SettingKind =
  | { type: 'int'; min: number; max: number }
  | { type: 'bool' }
  | { type: 'enum'; values: readonly string[] }
  | { type: 'string_list' };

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
const list = (def: readonly string[], about: string): SettingDef<readonly string[]> => ({
  default: def,
  kind: { type: 'string_list' },
  about,
});

const DAY = 86_400;
const HUGE = 2 ** 31;

/** The defaults of section 17 (and of 7, 8.3 and 11.4). Keys with a dot are the doc's own names. */
export const SETTING_DEFS = {
  // accounts and caps (11.5)
  package_cap: int(25, 0, 100_000, 'seeds an unverified account may hold (pending, active, suspended)'),
  verified_cap: int(500, 0, 1_000_000, 'seeds a verified account may hold'),
  // polling (8.2, 8.3)
  backfill_max_versions: int(50, 0, 10_000, 'tags verified on the first read of a new seed'),
  poll_base_s: int(6 * 3600, 60, 365 * DAY, 'the shortest time between two reads of a seed'),
  poll_max_s: int(7 * DAY, 60, 365 * DAY, 'the longest time between two reads of a seed'),
  poll_batch: int(60, 1, 10_000, 'seeds sent to the queue by one minute tick'),
  verify_per_poll: int(10, 1, 1_000, 'candidate tags queued by one read'),
  poll_dead_days: int(60, 1, 3650, 'days of failures before a seed is marked unreachable'),
  host_reads_per_minute: int(30, 1, 100_000, 'the per-host politeness bucket'),
  refresh_cooldown_s: int(60, 0, DAY, 'floor between two reads of one seed from refresh, ask or publish'),
  tags_max: int(2_000, 1, 1_000_000, 'most tags read from one repository'),
  ls_refs_max_bytes: int(2_000_000, 1_000, 1_000_000_000, 'largest ls-refs answer accepted'),
  // verifier limits (9.2, 9.3)
  fetch_max_bytes: int(8_000_000, 1_000, 1_000_000_000, 'largest fetch response, counted while streaming'),
  fetch_max_ms: int(25_000, 100, 900_000, 'wall time of one fetch'),
  pack_max_objects: int(5_000, 1, 10_000_000, 'objects in one pack'),
  max_file_bytes: int(1_000_000, 1, 1_000_000_000, 'one inflated file'),
  max_tree_bytes: int(5_000_000, 1, 1_000_000_000, 'inflated total of a tree'),
  max_files: int(500, 1, 1_000_000, 'files in a tree'),
  max_depth: int(16, 1, 1_000, 'directory depth'),
  verify_attempts: int(6, 1, 100, 'tries of a transient failure'),
  verify_retry_base_s: int(600, 1, DAY, 'first retry delay, doubled each time'),
  // generator (6)
  generate_debounce_s: int(20, 0, 3600, 'a burst of changes makes one serial'),
  index_shards: int(16, 1, 256, 'pieces for owners/ and seeds/'),
  index_cache_head_s: int(30, 0, 3600, 'cache time of head.toml'),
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
  'rate.name_requests_open_per_account': int(5, 0, HUGE, 'open short-name requests per account'),
  'rate.verification_open_per_account': int(1, 0, HUGE, 'open verification requests per account'),
  // accounts and tokens (10, design 1.3)
  email_key_strip_plus: bool(true, 'one account per mailbox: remove +tag'),
  disposable_domains: list([], 'refused mail domains (a reviewer edits the list)'),
  token_default_ttl_days: int(365, 1, 3650, 'default life of an API token'),
  token_max_ttl_days: int(730, 1, 3650, 'longest life of an API token'),
  tokens_per_account: int(20, 1, 10_000, 'API tokens per account'),
  session_ttl_days: int(30, 1, 3650, 'sliding session life'),
  // privacy retention (16)
  evidence_retention_days: int(30, 0, 3650, 'verification text and links, after the decision'),
  ip_retention_days: int(90, 0, 3650, 'keyed IP hashes'),
  ip_hmac_rotate_days: int(30, 1, 3650, 'rotation of the IP HMAC secret'),
  report_retention_days: int(365, 0, 3650, 'closed reports'),
  audit_retention_days: int(1_095, 0, 36_500, 'audit rows, then pseudonymised'),
  // housekeeping
  pending_seed_ttl_days: int(14, 1, 3650, 'a listed seed with no version is withdrawn after this'),
  backup_retention_days: int(90, 1, 36_500, 'lifecycle of the backup bucket'),
  // the idempotency window of section 7
  idempotency_ttl_s: int(DAY, 60, 30 * DAY, 'how long an Idempotency-Key is remembered'),
  api_max_body_bytes: int(65_536, 1_024, 10_000_000, 'largest request body of /api/v1/'),
} as const satisfies Record<string, SettingDef<unknown>>;

export type SettingKey = keyof typeof SETTING_DEFS;
type DefOf<K extends SettingKey> = (typeof SETTING_DEFS)[K];
/** The value type of a setting: the literal union for an enum, number, boolean, or string[]. */
export type SettingValue<K extends SettingKey> = DefOf<K> extends SettingDef<infer V> ? (V extends readonly string[] ? string[] : V extends string ? string : V) : never;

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
  }
}

/** Where overrides come from. The D1 source reads the `settings` table; tests use `memorySettings`. */
export interface SettingsSource {
  /** key -> JSON text, as stored. Keys the table does not hold are absent. */
  loadAll(): Promise<Map<string, string>>;
}

export class Settings {
  private constructor(
    private readonly values: Map<SettingKey, unknown>,
    /** Keys whose stored value was refused (unknown, wrong type or out of range): the code default is used. */
    readonly rejected: string[],
  ) {}

  static async load(source: SettingsSource): Promise<Settings> {
    const rows = await source.loadAll();
    const values = new Map<SettingKey, unknown>();
    const rejected: string[] = [];
    for (const [key, text] of rows) {
      const def = (SETTING_DEFS as Record<string, SettingDef<unknown>>)[key];
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        rejected.push(key);
        continue;
      }
      if (def === undefined || !validate(def.kind, parsed)) rejected.push(key);
      else values.set(key as SettingKey, parsed);
    }
    return new Settings(values, rejected);
  }

  /** The defaults only (no source): what a test or a first start uses. */
  static defaults(): Settings {
    return new Settings(new Map(), []);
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
