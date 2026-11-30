// Reading the tags of a repository (architecture section 8.2: `git ls-remote --tags` semantics over https).
// DRAFT for stage 0: stage 2 builds the real reader (smart HTTP v2 `ls-refs`, the v0 fallback) and may
// extend these types. The poller (stage 3) sees only this interface, so it can run elsewhere (open question 9).

/** One advertised tag. `commit` is the peeled commit (equal to `oid` for a lightweight tag). */
export interface TagRef {
  /** The tag name without `refs/tags/`. */
  name: string;
  /** The object id the ref advertises (for an annotated tag, the tag object). */
  oid: string;
  /** The commit the tag finally names. */
  commit: string;
}

export type TagReadError =
  | 'unreachable' // network error or timeout
  | 'not_found' // 404/410: counts as a failure, never as a deletion (8.2)
  | 'private' // 401/403: the registry reads public repositories only; a failure like not_found, named apart for the owner's mail (27.2)
  | 'rate_limited' // 429/403 with or without Retry-After
  | 'host_unsupported' // dumb protocol, or a refusal of what we need
  | 'too_many_tags'
  | 'response_too_large'
  | 'bad_url'
  | 'bad_redirect'
  | 'timeout'
  | 'bad_response';

export type TagReadResult =
  | { ok: true; tags: TagRef[] }
  | { ok: false; error: TagReadError; retryAfterSeconds?: number };

export interface TagSource {
  /** `readUrl` is the https URL the registry reads (`seeds.read_url`). Limits are settings, passed in. */
  listTags(readUrl: string, limits: { maxTags: number; maxBytes: number; maxMs: number }): Promise<TagReadResult>;
}
