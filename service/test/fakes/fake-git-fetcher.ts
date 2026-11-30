import type { FetchError, FetchLimits, FetchResult, GitFetcher, TreeEntry } from '../../src/seams/git-fetcher';

export interface FakeCommit {
  commit: string;
  commitDate: number;
  entries: TreeEntry[];
}

/** In-memory commits keyed by `readUrl` and the wanted object id (the tag's advertised oid). */
export class FakeGitFetcher implements GitFetcher {
  private readonly commits = new Map<string, FakeCommit>();
  readonly failures = new Map<string, FetchError>();
  readonly fetches: { readUrl: string; wantOid: string }[] = [];

  add(readUrl: string, wantOid: string, commit: FakeCommit): void {
    this.commits.set(`${readUrl}\n${wantOid}`, commit);
  }
  async fetchTree(readUrl: string, wantOid: string, limits: FetchLimits): Promise<FetchResult> {
    this.fetches.push({ readUrl, wantOid });
    const failure = this.failures.get(readUrl);
    if (failure) return { ok: false, error: failure };
    const c = this.commits.get(`${readUrl}\n${wantOid}`);
    if (!c) return { ok: false, error: 'not_found' };
    const bytes = c.entries.reduce((n, e) => n + (e.content?.length ?? 0), 0);
    if (c.entries.length > limits.maxFiles || bytes > limits.maxTreeBytes) return { ok: false, error: 'too_large' };
    return {
      ok: true,
      commit: c.commit,
      commitDate: c.commitDate,
      entries: c.entries,
      stats: { bytes, objects: c.entries.length },
    };
  }
}
