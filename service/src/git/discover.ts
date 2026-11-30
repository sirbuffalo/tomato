// The first request of every read: `GET info/refs?service=git-upload-pack` with `Git-Protocol: version=2` (gitprotocol-http, gitprotocol-v2).
// A v2 server answers with its capabilities; an older one ignores the header and answers with its refs (v0/v1 advertisement); a "dumb" server
// answers with something else, which is `host_unsupported`.
import { type GuardedResponse, HttpFailure, type HttpLimits, guardedRequest } from './http';
import type { ObjectFormat } from './objects';
import { type Pkt, PktError, lineText, parsePkts } from './pktline';
import { type UrlPolicy, baseOf, checkReadUrl } from './url';
import type { HttpClient } from '../seams/http';

export interface RefLine {
  name: string;
  oid: string;
  /** `peeled:` of v2, or the `^{}` line of v0: the object a tag finally names. */
  peeled?: string;
}

export type Discovery =
  | { protocol: 2; format: ObjectFormat; caps: Map<string, string> }
  | { protocol: 0; format: ObjectFormat; refs: RefLine[] };

export interface GitHttpConfig {
  policy: UrlPolicy;
  maxRedirects: number;
  userAgent: string;
}

export const ADVERT_TYPE = 'application/x-git-upload-pack-advertisement';
export const RESULT_TYPE = 'application/x-git-upload-pack-result';
export const REQUEST_TYPE = 'application/x-git-upload-pack-request';

export function httpLimits(cfg: GitHttpConfig, maxBytes: number, maxMs: number): HttpLimits {
  return { maxBytes, maxMs, maxRedirects: cfg.maxRedirects, userAgent: cfg.userAgent };
}

/** The pkt-lines of a response, with any `# service=` banner (v0/v1 and some v2 servers) and its flush skipped. */
function withoutBanner(pkts: Pkt[]): Pkt[] {
  const first = pkts[0];
  if (first !== undefined && first.kind === 'data' && lineText(first.data).startsWith('# service=')) {
    return pkts[1]?.kind === 'flush' ? pkts.slice(2) : pkts.slice(1);
  }
  return pkts;
}

function formatFromCaps(caps: string[]): ObjectFormat {
  const f = caps.find((c) => c.startsWith('object-format='));
  return f === 'object-format=sha256' ? 'sha256' : 'sha1';
}

export function parseDiscovery(body: Uint8Array, maxPkts: number): Discovery {
  const pkts = withoutBanner(parsePkts(body, maxPkts));
  const first = pkts[0];
  if (first === undefined || first.kind !== 'data') throw new HttpFailure('host_unsupported');
  const firstText = lineText(first.data);
  if (firstText === 'version 2') {
    const caps = new Map<string, string>();
    for (const p of pkts.slice(1)) {
      if (p.kind === 'flush') break;
      if (p.kind !== 'data') throw new HttpFailure('host_unsupported');
      const text = lineText(p.data);
      const eq = text.indexOf('=');
      if (eq < 0) caps.set(text, '');
      else caps.set(text.slice(0, eq), text.slice(eq + 1));
    }
    const format: ObjectFormat = caps.get('object-format') === 'sha256' ? 'sha256' : 'sha1';
    return { protocol: 2, format, caps };
  }
  // v0 / v1: `[version 1]`, then `OID SP refname [NUL capabilities]`, `OID SP refname^{}` for a peeled tag, a flush
  const refs: RefLine[] = [];
  let format: ObjectFormat = 'sha1';
  const byName = new Map<string, RefLine>();
  let sawRef = false;
  for (const p of pkts) {
    if (p.kind === 'flush') break;
    if (p.kind !== 'data') throw new HttpFailure('host_unsupported');
    let text = lineText(p.data);
    const nul = text.indexOf('\0');
    if (nul >= 0) {
      format = formatFromCaps(text.slice(nul + 1).split(' '));
      text = text.slice(0, nul);
    }
    if (!sawRef && text === 'version 1') continue;
    const sp = text.indexOf(' ');
    if (sp < 0) throw new HttpFailure('host_unsupported');
    sawRef = true;
    const oid = text.slice(0, sp);
    const name = text.slice(sp + 1);
    if (name.endsWith('^{}')) {
      const base = byName.get(name.slice(0, -3));
      if (base !== undefined) base.peeled = oid;
      continue;
    }
    const ref: RefLine = { name, oid };
    byName.set(name, ref);
    refs.push(ref);
  }
  return { protocol: 0, format, refs };
}

/** One discovery request. Throws HttpFailure or PktError. */
export async function discover(client: HttpClient, cfg: GitHttpConfig, readUrl: string, maxBytes: number, maxMs: number, maxPkts: number): Promise<{ discovery: Discovery; base: string; response: GuardedResponse }> {
  const checked = checkReadUrl(readUrl, cfg.policy);
  if (!checked.ok) throw new HttpFailure('bad_url');
  const base = baseOf(checked.url);
  const response = await guardedRequest(
    client,
    { method: 'GET', url: `${base}/info/refs?service=git-upload-pack`, headers: { 'git-protocol': 'version=2', accept: ADVERT_TYPE } },
    cfg.policy,
    httpLimits(cfg, maxBytes, maxMs),
  );
  // a host that answers with HTML or text is a web page or a dumb server: not the smart protocol
  if (!response.contentType.startsWith(ADVERT_TYPE)) throw new HttpFailure('host_unsupported');
  const discovery = parseDiscovery(response.body, maxPkts);
  // git follows a redirect of this first request: when it ended on `.../info/refs`, the next requests go to its base
  const final = new URL(response.finalUrl);
  const moved = final.pathname.endsWith('/info/refs') ? `${final.origin}${final.pathname.slice(0, -'/info/refs'.length).replace(/\/+$/, '')}` : base;
  return { discovery, base: moved, response };
}

export { PktError };
