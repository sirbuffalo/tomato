// What the verifier reads from a git host (architecture 9.2, D177a). A READ SESSION on one repository, in three kinds of request, so that
// the metadata and the full tree are separate fetches and a large library is never downloaded in full:
//
//   1. `fetchSkeleton(wantOid)`: the tag object (if annotated), the commit and EVERY TREE of that commit, and no blob (protocol v2 `fetch`
//      of exactly the advertised object, `deepen 1`, `filter blob:none`). A host without `filter` sends the blobs too (a plain shallow
//      fetch) under the same caps, and `blobs` then holds the ones that came.
//   2. `fetchBlobs(oids)`: the few blobs the verifier names by id (the manifest, then the page text, then the CHANGELOG).
//   3. the same `fetchBlobs`, called for ALL the files of a small tree, to compute seed hash v1 (only when the tree is small, a setting).
//
// Every call has hard caps (bytes while streaming, wall time, objects, inflated bytes). They protect the Worker; they are not limits on a
// seed (section 29.6). The caps are passed in; the verifier never runs anything it reads.
import type { ObjectFormat, ParsedCommit, ParsedTree } from '../git/objects';

export type { ObjectFormat };

export type FetchError =
  | 'unreachable' // network error, 5xx: transient
  | 'not_found' // 401, 403, 404, 410: a private or missing repository
  | 'rate_limited'
  | 'host_unsupported' // not the smart protocol, no `shallow` support, a 4xx we cannot use
  | 'want_refused' // the host will not send the object we asked for ("not our ref")
  | 'too_large' // a read cap was reached (bytes, objects or inflated bytes)
  | 'timeout'
  | 'bad_pack' // a response that is not a valid pack, or lacks what it must hold
  | 'not_a_commit' // the tag names a tree or a blob
  | 'bad_url' // the repository URL breaks the rules of 9.1
  | 'bad_redirect'; // a redirect to something that breaks them

export interface FetchLimits {
  /** `fetch_max_bytes`: the response body, counted while streaming. */
  maxBytes: number;
  /** `fetch_max_ms`: wall time of one request, body included. */
  maxMs: number;
  /** `pack_max_objects`. */
  maxObjects: number;
  /** `max_file_bytes`: the largest object kept. */
  maxObjectBytes: number;
  /** `max_tree_bytes`: the most inflated bytes of one request. */
  maxInflatedBytes: number;
  /** `pack_max_delta_depth`. */
  maxDeltaDepth: number;
}

export interface FetchStats {
  /** Body bytes read. */
  bytes: number;
  objects: number;
  inflatedBytes: number;
  requests: number;
}

export interface TagInfo {
  oid: string;
  /** The message of the annotated tag, as text. Never the tagger. */
  message: string;
}

export interface Skeleton {
  /** The annotated tag object, when the wanted object was one. */
  tag: TagInfo | null;
  commitOid: string;
  commit: ParsedCommit;
  /** Every tree the pack held, by object id; null when that tree object is malformed (a reachable one is a `bad_tree`). */
  trees: Map<string, ParsedTree | null>;
  /** Blobs that came with the skeleton (a host without `filter`), by id. */
  blobs: Map<string, Uint8Array>;
  stats: FetchStats;
}

export interface BlobsResult {
  /** The blobs that came, by id, within `maxObjectBytes`. */
  blobs: Map<string, Uint8Array>;
  /** Wanted and not delivered whole (over `maxObjectBytes`, or the host left it out). */
  missing: string[];
  stats: FetchStats;
}

export type Fallible<T> = ({ ok: true } & T) | { ok: false; error: FetchError; retryAfterSeconds?: number };

export interface GitSession {
  readonly format: ObjectFormat;
  /** True when the host advertised `filter`: the skeleton then has no blobs. */
  readonly partialFetch: boolean;
  /** `withBlobs` asks for the plain shallow fetch with no filter (the fallback of a host that will not send a blob by id), under the same caps. */
  fetchSkeleton(wantOid: string, opts?: { withBlobs?: boolean }): Promise<Fallible<{ skeleton: Skeleton }>>;
  fetchBlobs(oids: readonly string[]): Promise<Fallible<{ result: BlobsResult }>>;
}

export interface GitFetcher {
  /** Opens a session on the repository: one discovery request, then the fetches. `readUrl` is `seeds.read_url`. */
  open(readUrl: string, limits: FetchLimits): Promise<Fallible<{ session: GitSession }>>;
}
