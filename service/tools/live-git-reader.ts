// Read-only live-host diagnostic. Bundle with esbuild; see LIVE-GIT-READER.md.
import { fetchHttp } from '../src/adapters/fetch-http';
import { discover } from '../src/git/discover';
import { httpTagSource } from '../src/git/lsrefs';
import { httpGitFetcher } from '../src/git/fetch';
import { urlPolicyFor } from '../src/git/url';

const url = process.argv[2];
if (!url) throw new Error('usage: live-git-reader URL [advertised-oid]');
const config = { policy: urlPolicyFor('production', 512), maxRedirects: 2, userAgent: 'tomato-seed-registry-test/1' };
const client = fetchHttp(async (u, i) => {
  try {
    const response = await fetch(u, i);
    console.log('HTTP', i.method, new URL(u).host, response.status, response.headers.get('content-type'), 'retry-after', response.headers.get('retry-after'));
    return response;
  } catch (e) { console.log('transport', String(e), String((e as Error & { cause?: unknown }).cause)); throw e; }
});
const limits = { maxBytes: 5_000_000, maxMs: 15_000, maxObjects: 10000, maxObjectBytes: 2_000_000, maxInflatedBytes: 10_000_000, maxDeltaDepth: 50 };
try {
  const d = await discover(client, config, url, limits.maxBytes, limits.maxMs, 200000);
  console.log('discovery', JSON.stringify(d.discovery.protocol === 2 ? { protocol: 2, caps: Object.fromEntries(d.discovery.caps) } : { protocol: 0, refs: d.discovery.refs.length }));
} catch (e) { console.log('discovery error', String(e)); }
const tags = await httpTagSource(client, async () => config).listTags(url, { maxTags: 10000, maxBytes: limits.maxBytes, maxMs: limits.maxMs });
console.log('tags', JSON.stringify(tags.ok ? { count: tags.tags.length, sample: tags.tags.slice(0, 2) } : tags));
const oid = process.argv[3] ?? (tags.ok ? tags.tags[0]?.oid : undefined);
if (oid) {
  const opened = await httpGitFetcher(client, async () => config).open(url, limits);
  if (!opened.ok) console.log('open', JSON.stringify(opened));
  else {
    console.log('session', JSON.stringify({ format: opened.session.format, partialFetch: opened.session.partialFetch, oid }));
    const sk = await opened.session.fetchSkeleton(oid);
    if (!sk.ok) console.log('skeleton', JSON.stringify(sk));
    else {
      console.log('skeleton', JSON.stringify({ commit: sk.skeleton.commitOid, trees: sk.skeleton.trees.size, blobs: sk.skeleton.blobs.size, stats: sk.skeleton.stats }));
      const entries = [...sk.skeleton.trees.values()].flatMap(t => t?.entries ?? []);
      const blob = entries.find(e => e.mode === '100644' || e.mode === '100755');
      if (blob) {
        const b = await opened.session.fetchBlobs([blob.oid]);
        console.log('blob', JSON.stringify(b.ok ? { oid: blob.oid, count: b.result.blobs.size, missing: b.result.missing, stats: b.result.stats } : b));
      } else console.log('blob', 'no regular file in fetched trees');
    }
  }
} else console.log('fetch skipped: no tag or supplied advertised oid');
