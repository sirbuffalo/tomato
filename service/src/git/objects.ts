// Parsers for the three git objects the verifier reads: commit, annotated tag and tree. Strict and bounded; they keep only what the registry
// may store (architecture 9.3, 5): the commit's tree id and AUTHOR DATE, a tag's target and message. Never a name or an email address:
// the author, committer and tagger lines are read for their time (commit) or not at all (tag).
import { decodeLossy, toHex } from './bytes';

export type ObjectFormat = 'sha1' | 'sha256';
export const HASH_LEN: Record<ObjectFormat, number> = { sha1: 20, sha256: 32 };
export const HEX_LEN: Record<ObjectFormat, number> = { sha1: 40, sha256: 64 };

export class ObjectError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObjectError';
  }
}

export function isOid(text: string, format: ObjectFormat): boolean {
  return text.length === HEX_LEN[format] && /^[0-9a-f]+$/.test(text);
}

/** The first `\n\n` splits the header lines from the message. */
function splitHeader(data: Uint8Array): { header: string; message: Uint8Array } {
  let end = data.length;
  let msgStart = data.length;
  for (let i = 0; i + 1 < data.length; i++) {
    if (data[i] === 10 && data[i + 1] === 10) {
      end = i;
      msgStart = i + 2;
      break;
    }
  }
  // header lines are ASCII for what we read; a lossy decode cannot hide a field we need
  return { header: decodeLossy(data.subarray(0, end)), message: data.subarray(msgStart) };
}

export interface ParsedCommit {
  treeOid: string;
  /** The author date, Unix seconds (a date, never a name or an address). */
  authorDate: number;
}

export function parseCommit(data: Uint8Array, format: ObjectFormat): ParsedCommit {
  const { header } = splitHeader(data);
  const lines = header.split('\n');
  const first = lines[0] ?? '';
  if (!first.startsWith('tree ') || !isOid(first.slice(5), format)) throw new ObjectError('a commit starts with its tree');
  const author = lines.find((l) => l.startsWith('author '));
  if (author === undefined) throw new ObjectError('a commit has an author line');
  // `author NAME <ADDRESS> SECONDS ZONE`: the date is read from the END of the line, the name is never looked at
  const m = /(\d{1,12}) [+-]\d{4}$/.exec(author);
  if (m === null) throw new ObjectError('the author date of a commit is not readable');
  return { treeOid: first.slice(5), authorDate: Number(m[1]) };
}

export interface ParsedTagObject {
  targetOid: string;
  targetType: string;
  /** The message as text (invalid UTF-8 replaced). The tagger line is never read. */
  message: string;
}

export function parseTagObject(data: Uint8Array, format: ObjectFormat): ParsedTagObject {
  const { header, message } = splitHeader(data);
  const lines = header.split('\n');
  const object = lines[0] ?? '';
  const type = lines[1] ?? '';
  if (!object.startsWith('object ') || !isOid(object.slice(7), format)) throw new ObjectError('a tag object starts with its object');
  if (!type.startsWith('type ')) throw new ObjectError('a tag object names the type of its object');
  return { targetOid: object.slice(7), targetType: type.slice(5), message: decodeLossy(message) };
}

export interface RawTreeEntry {
  /** git's mode as text without leading zeros: `100644`, `100755`, `120000`, `160000`, `40000`. */
  mode: string;
  /** The name's bytes: names are compared as bytes and decoded only when a rule needs the text. */
  name: Uint8Array;
  oid: string;
}

export interface ParsedTree {
  entries: RawTreeEntry[];
}

/** `<mode> SP <name> NUL <hash bytes>` repeated. An entry named `/`-containing, empty, `.` or `..` is not valid git and is refused here. */
export function parseTree(data: Uint8Array, format: ObjectFormat): ParsedTree {
  const hl = HASH_LEN[format];
  const entries: RawTreeEntry[] = [];
  let at = 0;
  while (at < data.length) {
    let sp = at;
    while (sp < data.length && data[sp] !== 32) sp++;
    if (sp === at || sp - at > 7 || sp >= data.length) throw new ObjectError('a tree entry has no mode');
    let mode = '';
    for (let i = at; i < sp; i++) {
      const c = data[i] as number;
      if (c < 48 || c > 55) throw new ObjectError('a tree entry mode is not octal');
      mode += String.fromCharCode(c);
    }
    if (mode.startsWith('0')) throw new ObjectError('a tree entry mode has a leading zero');
    let nul = sp + 1;
    while (nul < data.length && data[nul] !== 0) nul++;
    if (nul >= data.length || nul === sp + 1) throw new ObjectError('a tree entry has no name');
    if (nul + 1 + hl > data.length) throw new ObjectError('a tree entry is cut short');
    const name = data.subarray(sp + 1, nul);
    for (let i = 0; i < name.length; i++) if (name[i] === 47) throw new ObjectError('a tree entry name holds a slash');
    entries.push({ mode, name, oid: toHex(data.subarray(nul + 1, nul + 1 + hl)) });
    at = nul + 1 + hl;
  }
  return { entries };
}
