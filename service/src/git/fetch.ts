// The real `GitFetcher`: protocol v2 `fetch` over smart HTTP (gitprotocol-v2), reading into our own strict pack reader (pack.ts).
//
// Three kinds of request, each with the caps of `FetchLimits`:
//   skeleton  `want <the advertised tag object>`, `deepen 1`, `filter blob:none`: the tag object, the commit and every tree, no blob;
//             without `filter` on the host, the same without the filter (the blobs come too, under the same caps);
//   blobs     `want <blob id>` for the few files the verifier names (no `deepen`: a blob has no history).
// "A tip a host advertises is always allowed to be wanted" (9.2), which is why the skeleton wants exactly the advertised object. A blob
// want needs a host that allows wanting an object by id (`uploadpack.allowAnySHA1InWant`, which partial clones need and the large hosts
// have); one that refuses is `want_refused`, and the verifier falls back to a plain shallow fetch under the caps.
import { concat } from './bytes';
import { REQUEST_TYPE, RESULT_TYPE, type GitHttpConfig, discover, httpLimits } from './discover';
import { HttpFailure, guardedRequest } from './http';
import { type ObjectFormat, ObjectError, isOid, parseCommit, parseTagObject, parseTree, type ParsedTree } from './objects';
import { PackError, type PackObject, readPack } from './pack';
import { DELIM, FLUSH, PktError, lineText, parsePkts, pkt } from './pktline';
import type { HttpClient } from '../seams/http';
import type {
  BlobsResult,
  FetchError,
  FetchLimits,
  FetchStats,
  Fallible,
  GitFetcher,
  GitSession,
  Skeleton,
} from '../seams/git-fetcher';

const MAX_TAG_CHAIN = 5;
const FETCH_PKTS_BASE = 4096; // a response is a few lines and the pack's side-band packets (git sends one per 8 KB of pack at the least)
const fetchPktCap = (maxBytes: number): number => FETCH_PKTS_BASE + Math.ceil(maxBytes / 512);

class Refused extends Error {
  constructor(readonly error: FetchError) {
    super(error);
  }
}

function errorFromPack(e: PackError): FetchError {
  switch (e.code) {
    case 'too_many_objects':
    case 'too_large':
    case 'delta_too_deep':
      return 'too_large';
    default:
      return 'bad_pack';
  }
}

/** Every failure of a request as a FetchError (and a Retry-After, when the host gave one). */
function classify(e: unknown): { error: FetchError; retryAfterSeconds?: number } {
  if (e instanceof Refused) return { error: e.error };
  if (e instanceof HttpFailure) return e.retryAfterSeconds !== undefined ? { error: e.code, retryAfterSeconds: e.retryAfterSeconds } : { error: e.code };
  if (e instanceof PackError) return { error: errorFromPack(e) };
  if (e instanceof PktError || e instanceof ObjectError) return { error: 'bad_pack' };
  return { error: 'bad_pack' };
}

function fetchBody(format: ObjectFormat, agent: string, args: string[]): Uint8Array {
  return concat([pkt('command=fetch\n'), pkt(`agent=${agent}\n`), pkt(`object-format=${format}\n`), DELIM, ...args.map((a) => pkt(`${a}\n`)), FLUSH]);
}

/** The pack bytes of a v2 `fetch` response (the `packfile` section's side-band 1), or a refusal. */
function packOfResponse(body: Uint8Array, maxBytes: number): Uint8Array {
  const pkts = parsePkts(body, fetchPktCap(maxBytes));
  const out: Uint8Array[] = [];
  let section = '';
  for (const p of pkts) {
    if (p.kind === 'flush' || p.kind === 'end') break;
    if (p.kind === 'delim') {
      section = '';
      continue;
    }
    if (section === 'packfile') {
      const band = p.data[0];
      const payload = p.data.subarray(1);
      if (band === 1) out.push(payload);
      else if (band === 3) throw new Refused(/not our ref|unadvertised|allowed/i.test(lineText(payload)) ? 'want_refused' : 'host_unsupported');
      // band 2 is progress text: ignored (we ask `no-progress`, and the bytes are counted anyway)
      continue;
    }
    const text = lineText(p.data);
    if (text.startsWith('ERR ')) throw new Refused(/not our ref|unadvertised|allowed/i.test(text) ? 'want_refused' : 'host_unsupported');
    if (text === 'packfile') section = 'packfile';
    else if (text === 'shallow-info' || text === 'acknowledgments' || text === 'packfile-uris' || text === 'wanted-refs') section = text;
    // lines inside shallow-info, acknowledgments ... are not needed: with `done` the pack follows
  }
  if (section !== 'packfile' && out.length === 0) throw new Refused('bad_pack');
  return concat(out);
}

export function httpGitFetcher(client: HttpClient, config: () => Promise<GitHttpConfig>, agent = 'tomato-seed-registry'): GitFetcher {
  return {
    async open(readUrl, limits): Promise<Fallible<{ session: GitSession }>> {
      try {
        const cfg = await config();
        const { discovery, base } = await discover(client, cfg, readUrl, limits.maxBytes, limits.maxMs, 4096);
        if (discovery.protocol !== 2) return { ok: false, error: 'host_unsupported' };
        const fetchCap = discovery.caps.get('fetch');
        // `shallow` is what makes `deepen 1` work: without it a fetch would bring the whole history
        if (fetchCap === undefined || !fetchCap.split(' ').includes('shallow')) return { ok: false, error: 'host_unsupported' };
        const partialFetch = fetchCap.split(' ').includes('filter');
        return { ok: true, session: new HttpSession(client, cfg, base, discovery.format, partialFetch, limits, agent) };
      } catch (e) {
        return { ok: false, ...classify(e) };
      }
    },
  };
}

class HttpSession implements GitSession {
  private requests = 1; // the discovery
  constructor(
    private readonly client: HttpClient,
    private readonly cfg: GitHttpConfig,
    private readonly base: string,
    readonly format: ObjectFormat,
    readonly partialFetch: boolean,
    private readonly limits: FetchLimits,
    private readonly agent: string,
  ) {}

  /** One `fetch` request and the objects of its pack. */
  private async fetchObjects(args: string[]): Promise<{ objects: Map<string, PackObject>; stats: FetchStats }> {
    this.requests++;
    const res = await guardedRequest(
      this.client,
      { method: 'POST', url: `${this.base}/git-upload-pack`, headers: { 'git-protocol': 'version=2', 'content-type': REQUEST_TYPE, accept: RESULT_TYPE }, body: fetchBody(this.format, this.agent, args) },
      this.cfg.policy,
      httpLimits(this.cfg, this.limits.maxBytes, this.limits.maxMs),
    );
    if (!res.contentType.startsWith(RESULT_TYPE)) throw new Refused('host_unsupported');
    const pack = packOfResponse(res.body, this.limits.maxBytes);
    const r = await readPack(pack, {
      format: this.format,
      maxObjects: this.limits.maxObjects,
      maxObjectBytes: this.limits.maxObjectBytes,
      maxInflatedBytes: this.limits.maxInflatedBytes,
      maxDeltaDepth: this.limits.maxDeltaDepth,
    });
    return { objects: r.objects, stats: { bytes: res.body.length, objects: r.stats.objects, inflatedBytes: r.stats.inflatedBytes, requests: this.requests } };
  }

  async fetchSkeleton(wantOid: string, opts?: { withBlobs?: boolean }): Promise<Fallible<{ skeleton: Skeleton }>> {
    if (!isOid(wantOid, this.format)) return { ok: false, error: 'bad_url' };
    try {
      const args = ['ofs-delta', 'no-progress', `want ${wantOid}`, 'deepen 1'];
      if (this.partialFetch && opts?.withBlobs !== true) args.push('filter blob:none');
      args.push('done');
      const { objects, stats } = await this.fetchObjects(args);
      // follow the wanted object to its commit (a tag of a tag is allowed, a few deep)
      let tag: Skeleton['tag'] = null;
      let at = wantOid;
      for (let depth = 0; ; depth++) {
        const o = objects.get(at);
        if (o === undefined || depth > MAX_TAG_CHAIN) return { ok: false, error: 'bad_pack' };
        if (o.type === 'tag') {
          const t = parseTagObject(o.data, this.format);
          if (t.targetType !== 'commit' && t.targetType !== 'tag') return { ok: false, error: 'not_a_commit' };
          if (tag === null) tag = { oid: at, message: t.message };
          at = t.targetOid;
          continue;
        }
        if (o.type !== 'commit') return { ok: false, error: 'not_a_commit' };
        const commit = parseCommit(o.data, this.format);
        const trees = new Map<string, ParsedTree | null>();
        const blobs = new Map<string, Uint8Array>();
        for (const [oid, obj] of objects) {
          if (obj.type === 'tree') {
            try {
              trees.set(oid, parseTree(obj.data, this.format));
            } catch {
              trees.set(oid, null);
            }
          } else if (obj.type === 'blob') blobs.set(oid, obj.data);
        }
        return { ok: true, skeleton: { tag, commitOid: at, commit, trees, blobs, stats } };
      }
    } catch (e) {
      return { ok: false, ...classify(e) };
    }
  }

  async fetchBlobs(oids: readonly string[]): Promise<Fallible<{ result: BlobsResult }>> {
    const wanted = [...new Set(oids)];
    if (wanted.length === 0) return { ok: true, result: { blobs: new Map(), missing: [], stats: { bytes: 0, objects: 0, inflatedBytes: 0, requests: this.requests } } };
    if (wanted.some((o) => !isOid(o, this.format))) return { ok: false, error: 'bad_url' };
    try {
      const { objects, stats } = await this.fetchObjects(['ofs-delta', 'no-progress', ...wanted.map((o) => `want ${o}`), 'done']);
      const blobs = new Map<string, Uint8Array>();
      for (const o of wanted) {
        const got = objects.get(o);
        if (got !== undefined && got.type === 'blob') blobs.set(o, got.data);
      }
      return { ok: true, result: { blobs, missing: wanted.filter((o) => !blobs.has(o)), stats } };
    } catch (e) {
      return { ok: false, ...classify(e) };
    }
  }
}
