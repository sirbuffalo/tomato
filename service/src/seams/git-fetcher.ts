// The shallow fetch of one commit's tree for the verifier (architecture section 9.2).
// DRAFT for stage 0: stage 2 builds the real one (smart HTTP v2 `fetch`, `deepen 1`, our own strict
// pack reader) and may extend these types. The verifier never runs anything it reads.

export interface TreeEntry {
  /** Path from the repository root, `/`-separated, compared as bytes. */
  path: string;
  /** Git mode: 100644, 100755, 120000 (symlink), 160000 (submodule), 040000 (tree). */
  mode: string;
  /** Raw bytes of a blob; absent for trees and submodules. */
  content?: Uint8Array;
}

export type FetchError =
  | 'unreachable'
  | 'not_found'
  | 'rate_limited'
  | 'host_unsupported'
  | 'too_large' // over fetch_max_bytes, pack_max_objects or an inflate cap
  | 'timeout'
  | 'bad_pack'
  | 'bad_url';

export interface FetchLimits {
  maxBytes: number;
  maxMs: number;
  maxObjects: number;
  maxFileBytes: number;
  maxTreeBytes: number;
  maxFiles: number;
  maxDepth: number;
}

export type FetchResult =
  | {
      ok: true;
      /** The peeled commit. */
      commit: string;
      /** The commit's author date, Unix seconds. Dates only: never names or emails (section 5). */
      commitDate: number;
      entries: TreeEntry[];
      stats: { bytes: number; objects: number };
    }
  | { ok: false; error: FetchError };

export interface GitFetcher {
  /** `wantOid` is the advertised object id of the tag (section 9.2). */
  fetchTree(readUrl: string, wantOid: string, limits: FetchLimits): Promise<FetchResult>;
}
