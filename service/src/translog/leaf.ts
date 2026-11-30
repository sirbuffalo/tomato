// The transparency log's leaf (architecture 24.2): ONE LINE of UTF-8 text ending in "\n", hashed as a whole. Fields are separated by one
// space and contain no space or newline; the first field is the format (`v1`), so a later format can be added (a reader that does not know
// a format still counts and hashes the leaf and ignores its meaning). A leaf never holds a name, an email, a reason or any free text: only
// what the signed index already makes public (usernames, seed names, versions, commits, hashes, kinds).
//
// Pure: no I/O, no clock. The tree, the tiles and the proofs are stage 4; the rows are `appendLog` (append.ts).
import { fullNameProblem } from '../rules/names';
import { parseRegistryVersion } from '../rules/semver';

export const LEAF_FORMAT = 'v1';
/** The most bytes a leaf may have, with its newline (a `CHECK` of `log_entries.leaf`, section 29.5). */
export const LEAF_MAX_BYTES = 512;

export type YankKind = 'bug' | 'security' | 'malware';
export type YankBy = 'owner' | 'reviewer';
export type TakedownKind = 'legal' | 'abuse';
export type LogKind = 'version' | 'yank' | 'unyank' | 'takedown';

export type LogEvent =
  | {
      kind: 'version';
      seed: string;
      version: string;
      commit: string;
      /** git's tree oid of the commit, always: `git-sha1:` + 40 hex or `git-sha256:` + 64 hex (D177a). */
      tree: string;
      /** The client's seed hash v1 (`sha256:` + 64 hex), or null when the registry did not compute it (the tree was too large to read). */
      hash: string | null;
      at: number;
    }
  | { kind: 'yank'; seed: string; version: string; yankKind: YankKind; by: YankBy; at: number }
  | { kind: 'unyank'; seed: string; version: string; by: YankBy; at: number }
  | { kind: 'takedown'; seed: string; takedownKind: TakedownKind; at: number };

export class LeafError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LeafError';
  }
}

const YANK_KINDS: readonly string[] = ['bug', 'security', 'malware'];
const YANK_BY: readonly string[] = ['owner', 'reviewer'];
const TAKEDOWN_KINDS: readonly string[] = ['legal', 'abuse'];

/** A field has at least one character and no space, newline or other control character (so a field can never split a line or fake another). */
export function checkField(name: string, value: string): string {
  if (value === '' || /[\s\u0000-\u001f\u007f-\u009f]/u.test(value)) {
    throw new LeafError(`leaf field ${name} is empty or has a space, a newline or a control character`);
  }
  return value;
}

function pick(name: string, value: string, allowed: readonly string[]): string {
  if (!allowed.includes(value)) throw new LeafError(`leaf field ${name} must be one of ${allowed.join(', ')}`);
  return value;
}

function seedField(seed: string): string {
  checkField('seed', seed);
  const why = fullNameProblem(seed);
  if (why !== '') throw new LeafError(`leaf field seed is not owner/name: ${why}`);
  return seed;
}

function versionField(version: string): string {
  checkField('version', version);
  if (parseRegistryVersion(version) === null) throw new LeafError('leaf field version is not MAJOR.MINOR.PATCH or -pre.N');
  return version;
}

function hexField(name: string, value: string, lengths: readonly number[], prefix = ''): string {
  checkField(name, value);
  const body = prefix !== '' && value.startsWith(prefix) ? value.slice(prefix.length) : value;
  if ((prefix !== '' && !value.startsWith(prefix)) || !lengths.includes(body.length) || !/^[0-9a-f]+$/.test(body)) {
    throw new LeafError(`leaf field ${name} is not lowercase hexadecimal of the right length`);
  }
  return value;
}

/** The tree oid of a version leaf: the algorithm is named (`git-sha1:` + 40 hex, `git-sha256:` + 64 hex), lowercase hex only. */
function treeField(value: string): string {
  checkField('tree', value);
  if (!/^(git-sha1:[0-9a-f]{40}|git-sha256:[0-9a-f]{64})$/.test(value)) {
    throw new LeafError('leaf field tree is not git-sha1: and 40, or git-sha256: and 64, lowercase hexadecimal digits');
  }
  return value;
}

/** The seed hash field: `sha256:` and 64 hex, or `-` when the registry did not compute seed hash v1 (a field cannot be empty). */
function hashOrDashField(hash: string | null): string {
  return hash === null || hash === '-' ? '-' : hexField('hash', hash, [64], 'sha256:');
}

const pad = (n: number, width = 2): string => String(n).padStart(width, '0');

/** Unix seconds as `YYYY-MM-DDTHH:MM:SSZ` (UTC), by the civil-calendar arithmetic (no Date: the Clock seam is the only source of time). */
export function formatTime(unixSeconds: number): string {
  if (!Number.isSafeInteger(unixSeconds) || unixSeconds < 0 || unixSeconds > 253_402_300_799) throw new LeafError('leaf time is not a whole number of seconds in 1970 to 9999');
  const days = Math.floor(unixSeconds / 86_400);
  const rem = unixSeconds - days * 86_400;
  // Howard Hinnant's days-to-civil
  const z = days + 719_468;
  const era = Math.floor(z / 146_097);
  const doe = z - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1_460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${pad(Math.floor(rem / 3_600))}:${pad(Math.floor((rem % 3_600) / 60))}:${pad(rem % 60)}Z`;
}

/** The leaf of an event, with its closing newline. Throws LeafError when any field cannot be in a leaf. */
export function buildLeaf(e: LogEvent): string {
  const t = formatTime(e.at);
  let fields: string[];
  switch (e.kind) {
    case 'version':
      fields = ['version', seedField(e.seed), versionField(e.version), hexField('commit', e.commit, [40, 64]), treeField(e.tree), hashOrDashField(e.hash), t];
      break;
    case 'yank':
      fields = ['yank', seedField(e.seed), versionField(e.version), pick('kind', e.yankKind, YANK_KINDS), pick('by', e.by, YANK_BY), t];
      break;
    case 'unyank':
      fields = ['unyank', seedField(e.seed), versionField(e.version), pick('by', e.by, YANK_BY), t];
      break;
    case 'takedown':
      fields = ['takedown', seedField(e.seed), pick('kind', e.takedownKind, TAKEDOWN_KINDS), t];
      break;
    default:
      throw new LeafError('unknown leaf kind');
  }
  const leaf = `${LEAF_FORMAT} ${fields.join(' ')}\n`;
  if (new TextEncoder().encode(leaf).length > LEAF_MAX_BYTES) throw new LeafError('leaf is longer than the most a leaf may be');
  return leaf;
}

/** What a reader can say about a leaf line: the format, the kind (a format or kind it does not know is kept, not refused) and the fields. */
export interface ParsedLeaf {
  format: string;
  kind: string;
  fields: string[];
}

export function parseLeaf(leaf: string): ParsedLeaf {
  if (!leaf.endsWith('\n') || leaf.indexOf('\n') !== leaf.length - 1) throw new LeafError('a leaf is one line ending in a newline');
  const parts = leaf.slice(0, -1).split(' ');
  if (parts.length < 2 || parts.some((p) => p === '')) throw new LeafError('a leaf has fields separated by single spaces');
  return { format: parts[0] as string, kind: parts[1] as string, fields: parts.slice(2) };
}

/** The leaf hash of RFC 6962 section 2.1: SHA-256(0x00 || leaf), as lowercase hex. */
export async function leafHash(leaf: string): Promise<string> {
  const body = new TextEncoder().encode(leaf);
  const data = new Uint8Array(body.length + 1);
  data[0] = 0;
  data.set(body, 1);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
}
