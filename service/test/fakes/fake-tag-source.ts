import type { TagReadError, TagReadResult, TagRef, TagSource } from '../../src/seams/tag-source';

/**
 * In-memory repositories: a map from the read URL to its tags. Tests change the map to move or delete a tag
 * ("git tag -f", "git tag -d") and can make a URL fail. Counts the reads per URL (politeness tests, stage 3).
 */
export class FakeTagSource implements TagSource {
  readonly repos = new Map<string, TagRef[]>();
  readonly failures = new Map<string, TagReadError>();
  readonly reads = new Map<string, number>();

  setTags(url: string, tags: TagRef[]): void {
    this.repos.set(url, tags);
  }
  async listTags(readUrl: string, limits: { maxTags: number; maxBytes: number; maxMs: number }): Promise<TagReadResult> {
    this.reads.set(readUrl, (this.reads.get(readUrl) ?? 0) + 1);
    const failure = this.failures.get(readUrl);
    if (failure) return { ok: false, error: failure };
    const tags = this.repos.get(readUrl);
    if (!tags) return { ok: false, error: 'not_found' };
    if (tags.length > limits.maxTags) return { ok: false, error: 'too_many_tags' };
    return { ok: true, tags: tags.map((t) => ({ ...t })) };
  }
}
