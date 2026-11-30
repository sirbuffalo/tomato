// Reserved words and the whole username check (design 1.2, architecture 10): the shape (names.ts), the words the service keeps, the
// lookalike rule (skeleton.ts), tombstones, and the one-edit flag. Pure: the lookups it needs are an interface (a D1 version is below).
import { handleProblem } from './names';
import { oneEditApart, skeleton } from './skeleton';

/**
 * The words the service keeps (design 1.2: `admin`, `api`, `www`, `seeds`, `registry`, `support`, `security`, `root`, ...). This is the DEFAULT
 * list in code; a reviewer's additions are the rows of `reserved_words`. Not promised (D169a): freeze less than more. `local`, `std`, `tomato` and
 * every std module name are refused by the shape rule (names.ts) and are not repeated here.
 */
export const DEFAULT_RESERVED_WORDS: readonly string[] = [
  'admin', 'administrator', 'api', 'www', 'web', 'seeds', 'seed', 'registry', 'support', 'security', 'root', 'help', 'about', 'abuse',
  'account', 'accounts', 'auth', 'oauth', 'login', 'logout', 'signin', 'signout', 'signup', 'register', 'device', 'token', 'tokens',
  'verify', 'verification', 'reports', 'report', 'review', 'reviewer', 'reviewers', 'index', 'log', 'tiles', 'static', 'assets', 'cdn',
  'docs', 'blog', 'status', 'healthz', 'mail', 'email', 'postmaster', 'hostmaster', 'webmaster', 'noreply', 'privacy', 'terms', 'legal',
  'policy', 'billing', 'owner', 'owners', 'names', 'name', 'user', 'users', 'me', 'ask', 'challenge', 'system', 'tomatolang', 'tomato-lang',
];

export type UsernameRefusal =
  | { reason: 'shape'; problem: string }
  | { reason: 'reserved_word' }
  | { reason: 'lookalike_of_reserved'; of: string }
  | { reason: 'lookalike_of_existing'; of: string }
  | { reason: 'tombstone' }
  | { reason: 'taken' };

export type UsernameVerdict = { ok: true; skeleton: string; similarTo: string | null } | ({ ok: false } & UsernameRefusal);

export interface UsernameLookups {
  /** The username whose skeleton is `sk`, or null. */
  usernameWithSkeleton(sk: string): Promise<string | null>;
  /** Is `sk` the skeleton of a tombstone (a deleted or banned name), or of a name reserved for its holder? */
  tombstoned(sk: string): Promise<boolean>;
  /** Existing usernames that may be one edit away from `candidate` (a superset is fine; the rule filters). */
  neighbours(candidate: string): Promise<readonly string[]>;
}

export interface UsernameRules {
  /** The reserved words in force: the defaults plus the reviewers' rows. */
  reservedWords: readonly string[];
  /** `username_similar_min_len`: the one-edit flag applies only to usernames at least this long (and to older names at least this long). */
  similarMinLen: number;
}

/**
 * The check of a sign-up's username, in the order the document gives: the shape; a reserved word (exact); a skeleton equal to a reserved word's
 * (refused); a tombstone; the name taken; a skeleton equal to an existing username's (refused); one edit away from an older username (allowed
 * and returned as `similarTo`, for the reviewers' queue and the index's `similar`).
 */
export async function checkUsername(name: string, rules: UsernameRules, lookups: UsernameLookups): Promise<UsernameVerdict> {
  const problem = handleProblem(name);
  if (problem !== '') return { ok: false, reason: 'shape', problem };
  if (rules.reservedWords.includes(name)) return { ok: false, reason: 'reserved_word' };
  const sk = skeleton(name);
  for (const w of rules.reservedWords) if (skeleton(w) === sk) return { ok: false, reason: 'lookalike_of_reserved', of: w };
  if (await lookups.tombstoned(sk)) return { ok: false, reason: 'tombstone' };
  const holder = await lookups.usernameWithSkeleton(sk);
  if (holder !== null) return holder === name ? { ok: false, reason: 'taken' } : { ok: false, reason: 'lookalike_of_existing', of: holder };
  let similarTo: string | null = null;
  if (name.length >= rules.similarMinLen) {
    for (const other of await lookups.neighbours(name)) {
      if (other.length >= rules.similarMinLen && oneEditApart(name, other)) {
        similarTo = other;
        break;
      }
    }
  }
  return { ok: true, skeleton: sk, similarTo };
}

/** The lookups against D1. `neighbours` reads usernames sharing the first or the last half of the candidate (one edit leaves one half whole). */
export function d1UsernameLookups(db: D1Database): UsernameLookups {
  const like = (s: string): string => s.replace(/[\\%_]/g, (c) => `\\${c}`);
  return {
    async usernameWithSkeleton(sk) {
      const r = await db.prepare('SELECT username FROM accounts WHERE skeleton = ?').bind(sk).first<{ username: string }>();
      return r?.username ?? null;
    },
    async tombstoned(sk) {
      const r = await db.prepare('SELECT 1 AS x FROM usernames_reserved WHERE skeleton = ?').bind(sk).first();
      return r !== null;
    },
    async neighbours(candidate) {
      const half = Math.max(1, Math.floor((candidate.length - 1) / 2));
      const res = await db
        .prepare(
          `SELECT username FROM accounts WHERE length(username) BETWEEN ? AND ?
             AND (username LIKE ? ESCAPE '\\' OR username LIKE ? ESCAPE '\\') LIMIT 50`,
        )
        .bind(candidate.length - 1, candidate.length + 1, like(candidate.slice(0, half)) + '%', '%' + like(candidate.slice(-half)))
        .all<{ username: string }>();
      return res.results.map((r) => r.username);
    },
  };
}
