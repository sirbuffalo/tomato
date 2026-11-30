// The tree rules of architecture 9.3 and design section 6, over the trees of the skeleton fetch (no blob is read here).
// The same refusals as the client's `fetch_tree` (compiler/src/seedstore.tom), applied to the seed's folder only (what is outside `subdir` is not part
// of the seed and is not looked at): regular files and folders only (a symlink or a submodule: bad_tree), no `.`, `..`, empty or `.git` part
// (any case), no backslash, no name that is not valid UTF-8, no two file paths equal when case is folded. Stricter than the client in one way:
// a control character in a name (a newline in a path would split a line of the seed hash) is refused too. Names are compared as BYTES.
//
// The walk is iterative, counts every entry it visits (a tree may share a subtree, so the count is not the pack's size) and stops at `maxEntries`.
import { compareBytes, decodeStrict, equalBytes, utf8 } from './bytes';
import type { ParsedTree } from './objects';

export interface SeedFile {
  /** Path from the seed's folder, `/`-separated. */
  path: string;
  oid: string;
  executable: boolean;
  /** Under the seed's top-level `builds/`: never part of the hash (design section 6). */
  inBuilds: boolean;
}

export type TreeFault =
  | { kind: 'bad_tree'; detail: string }
  | { kind: 'not_a_seed'; detail: string }
  | { kind: 'incomplete'; detail: string } // a tree the host did not send: a bad answer, tried again
  | { kind: 'too_large'; detail: string }; // a read cap: the verifier cannot read this tree (seed_too_large_to_verify)

export type WalkResult = { ok: true; files: SeedFile[]; folderOid: string } | { ok: false; fault: TreeFault };

export interface WalkLimits {
  maxDepth: number;
  maxEntries: number;
}

const FOLDER = '40000';

function nameProblem(name: Uint8Array): string | null {
  const text = decodeStrict(name);
  if (text === null) return 'a file name that is not valid UTF-8';
  if (text === '' || text === '.' || text === '..') return 'a path with an empty, . or .. part';
  if (text.toLowerCase() === '.git') return 'a .git entry';
  if (/[\\\u0000-\u001f\u007f]/.test(text)) return 'a backslash or a control character in a path';
  if (name.length > 255) return 'a name over 255 bytes';
  return null;
}

/** Finds the tree of the seed's folder: `subdir` is '' (the repository's root) or `a/b`, each part a folder. */
function descend(trees: Map<string, ParsedTree | null>, rootOid: string, subdir: string): { ok: true; oid: string } | { ok: false; fault: TreeFault } {
  let oid = rootOid;
  if (subdir === '') return { ok: true, oid };
  for (const part of subdir.split('/')) {
    const tree = trees.get(oid);
    if (tree === undefined) return { ok: false, fault: { kind: 'incomplete', detail: 'a tree is missing from the answer' } };
    if (tree === null) return { ok: false, fault: { kind: 'bad_tree', detail: 'a malformed tree' } };
    const want = utf8.encode(part);
    const entry = tree.entries.find((e) => equalBytes(e.name, want));
    if (entry === undefined) return { ok: false, fault: { kind: 'not_a_seed', detail: 'the seed folder is not in the repository' } };
    if (entry.mode !== FOLDER) return { ok: false, fault: { kind: 'bad_tree', detail: 'the seed folder is a file, a link or a submodule' } };
    oid = entry.oid;
  }
  return { ok: true, oid };
}

export function walkSeedFolder(trees: Map<string, ParsedTree | null>, rootOid: string, subdir: string, limits: WalkLimits): WalkResult {
  const start = descend(trees, rootOid, subdir);
  if (!start.ok) return start;
  const files: SeedFile[] = [];
  const folded = new Set<string>();
  let visited = 0;
  // an explicit stack of (tree id, path prefix, depth): no recursion for a hostile tree to overflow
  const stack: { oid: string; prefix: string; depth: number }[] = [{ oid: start.oid, prefix: '', depth: 0 }];
  while (stack.length > 0) {
    const { oid, prefix, depth } = stack.pop() as { oid: string; prefix: string; depth: number };
    const tree = trees.get(oid);
    if (tree === undefined) return { ok: false, fault: { kind: 'incomplete', detail: 'a tree is missing from the answer' } };
    if (tree === null) return { ok: false, fault: { kind: 'bad_tree', detail: 'a malformed tree' } };
    // two entries with one name in one tree is not a valid tree
    const sorted = [...tree.entries].sort((a, b) => compareBytes(a.name, b.name));
    for (let i = 1; i < sorted.length; i++) {
      if (equalBytes((sorted[i - 1] as (typeof sorted)[number]).name, (sorted[i] as (typeof sorted)[number]).name)) return { ok: false, fault: { kind: 'bad_tree', detail: 'two entries with one name' } };
    }
    for (const e of tree.entries) {
      visited++;
      if (visited > limits.maxEntries) return { ok: false, fault: { kind: 'too_large', detail: 'more tree entries than the verifier reads in one job' } };
      const why = nameProblem(e.name);
      if (why !== null) return { ok: false, fault: { kind: 'bad_tree', detail: why } };
      const name = decodeStrict(e.name) as string;
      const path = prefix === '' ? name : `${prefix}/${name}`;
      if (e.mode === '120000') return { ok: false, fault: { kind: 'bad_tree', detail: 'a symbolic link, which a seed cannot contain' } };
      if (e.mode === '160000') return { ok: false, fault: { kind: 'bad_tree', detail: 'a submodule, and a seed holds only plain files' } };
      if (e.mode === FOLDER) {
        if (depth + 1 > limits.maxDepth) return { ok: false, fault: { kind: 'too_large', detail: 'a folder deeper than the verifier walks' } };
        stack.push({ oid: e.oid, prefix: path, depth: depth + 1 });
        continue;
      }
      if (e.mode !== '100644' && e.mode !== '100755') return { ok: false, fault: { kind: 'bad_tree', detail: 'an entry that is not a plain file or a folder' } };
      const inBuilds = path.startsWith('builds/');
      if (!inBuilds) {
        const key = path.toLowerCase();
        if (folded.has(key)) return { ok: false, fault: { kind: 'bad_tree', detail: 'two files with the same name when upper and lower case are the same' } };
        folded.add(key);
      }
      files.push({ path, oid: e.oid, executable: e.mode === '100755', inBuilds });
    }
  }
  return { ok: true, files, folderOid: start.oid };
}
