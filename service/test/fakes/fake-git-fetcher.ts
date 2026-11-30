import { httpGitFetcher } from '../../src/git/fetch';
import type { GitHttpConfig } from '../../src/git/discover';
import { urlPolicyFor } from '../../src/git/url';
import type { Fallible, FetchLimits, GitFetcher, GitSession } from '../../src/seams/git-fetcher';
import { FakeGitHost } from './fake-git-host';

export const TEST_GIT_CONFIG: GitHttpConfig = { policy: urlPolicyFor('test', 512), maxRedirects: 2, userAgent: 'tomato-seed-registry-test/1' };

/**
 * The seam's fake: in-memory repositories behind a fake smart-HTTP host, read by the REAL fetcher (so a test of the verifier also runs the
 * url rules, the pack reader and the protocol code). `host` is where a test adds repositories, hostile answers and sees the requests.
 */
export class FakeGitFetcher implements GitFetcher {
  readonly host = new FakeGitHost();
  readonly opens: string[] = [];
  private readonly inner = httpGitFetcher(this.host, async () => TEST_GIT_CONFIG);
  /// the sessions' request counts, for "never downloaded in full" assertions: every `want` line sent
  async open(readUrl: string, limits: FetchLimits): Promise<Fallible<{ session: GitSession }>> {
    this.opens.push(readUrl);
    return this.inner.open(readUrl, limits);
  }
}
