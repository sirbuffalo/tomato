// An in-memory git host that speaks smart HTTP (protocol v2, or the v0 advertisement), as an `HttpClient`: the OUTSIDE CALL of the git reader
// is faked, the reader itself (url rules, guard, pkt-lines, ls-refs, fetch, pack reader, tree rules) is the real code. Records every request
// (so a test can prove no credential header was sent) and can be told to misbehave: refuse a want, answer slowly, send a pack of a hostile kind.
import { concat, utf8 } from '../../src/git/bytes';
import { DELIM, FLUSH, parsePkts, pkt, lineText } from '../../src/git/pktline';
import type { HttpClient, HttpRequest, HttpResponse } from '../../src/seams/http';
import { type MemRepo, packOf } from './git-objects';

export interface HostedRepo {
  repo: MemRepo;
  refs: { name: string; oid: string }[];
  /** `fetch=shallow filter` or without `filter`. Default true. */
  filter: boolean;
  /** `uploadpack.allowAnySHA1InWant`: an object that is not a tip may be wanted. Default true. */
  anySha1: boolean;
  /** 2 (default) or 0: a host that ignores `Git-Protocol: version=2`. */
  protocol: 2 | 0;
  /** Replaces the pack of the next fetch response(s) with these bytes (a hostile pack). */
  packOverride?: Uint8Array;
}

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: Uint8Array;
}

export function bodyOf(bytes: Uint8Array, chunk = 65_536): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) controller.close();
      else {
        controller.enqueue(bytes.subarray(at, Math.min(bytes.length, at + chunk)));
        at += chunk;
      }
    },
  });
}

export function response(status: number, body: Uint8Array | null, headers: Record<string, string> = {}): HttpResponse {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, header: (n: string) => h[n.toLowerCase()] ?? null, body: body === null ? null : bodyOf(body) };
}

export class FakeGitHost implements HttpClient {
  readonly hosted = new Map<string, HostedRepo>();
  readonly requests: RecordedRequest[] = [];
  /** A test's own answer for a URL (a redirect, a slow body, a 5xx): returns undefined to fall through to the repository. */
  respond: ((req: HttpRequest) => HttpResponse | Promise<HttpResponse> | undefined) | undefined;

  add(baseUrl: string, repo: MemRepo, refs: { name: string; oid: string }[], over: Partial<Pick<HostedRepo, 'filter' | 'anySha1' | 'protocol'>> = {}): HostedRepo {
    const h: HostedRepo = { repo, refs, filter: true, anySha1: true, protocol: 2, ...over };
    this.hosted.set(baseUrl.replace(/\/+$/, ''), h);
    return h;
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body: req.body ?? new Uint8Array(0) });
    const custom = this.respond?.(req);
    if (custom !== undefined) return custom;
    const u = new URL(req.url);
    const infoRefs = u.pathname.endsWith('/info/refs');
    const base = `${u.origin}${u.pathname.replace(/\/(info\/refs|git-upload-pack)$/, '')}`;
    const host = this.hosted.get(base);
    if (host === undefined) return response(404, utf8.encode('not found'));
    if (infoRefs) return this.advertise(host, req);
    return this.upload(host, req);
  }

  private advertise(h: HostedRepo, req: HttpRequest): HttpResponse {
    const advert = 'application/x-git-upload-pack-advertisement';
    const fmt = h.repo.format;
    if (h.protocol === 2 && req.headers['git-protocol'] === 'version=2') {
      const caps = [pkt('version 2\n'), pkt('agent=fake-git\n'), pkt('ls-refs=unborn\n'), pkt(`fetch=shallow wait-for-done${h.filter ? ' filter' : ''}\n`), pkt('server-option\n'), pkt(`object-format=${fmt}\n`), FLUSH];
      return response(200, concat(caps), { 'content-type': advert });
    }
    const lines: Uint8Array[] = [pkt('# service=git-upload-pack\n'), FLUSH];
    let first = true;
    const refs = [{ name: 'HEAD', oid: h.refs[0]?.oid ?? '0'.repeat(40) }, ...h.refs];
    for (const r of refs) {
      const caps = first ? `\0multi_ack thin-pack side-band-64k ofs-delta shallow object-format=${fmt} agent=fake-git` : '';
      lines.push(pkt(`${r.oid} ${r.name}${caps}\n`));
      first = false;
      const o = h.repo.objects.get(r.oid);
      if (o?.type === 'tag') {
        let at = r.oid;
        for (let i = 0; i < 5; i++) {
          const t = h.repo.objects.get(at);
          if (t?.type !== 'tag') break;
          at = /^object ([0-9a-f]+)/m.exec(new TextDecoder().decode(t.data))?.[1] as string;
        }
        lines.push(pkt(`${at} ${r.name}^{}\n`));
      }
    }
    lines.push(FLUSH);
    return response(200, concat(lines), { 'content-type': advert });
  }

  private async upload(h: HostedRepo, req: HttpRequest): Promise<HttpResponse> {
    const result = 'application/x-git-upload-pack-result';
    const pkts = parsePkts(req.body ?? new Uint8Array(0), 100_000);
    const cmd = pkts[0]?.kind === 'data' ? lineText(pkts[0].data) : '';
    const args: string[] = [];
    let afterDelim = false;
    for (const p of pkts) {
      if (p.kind === 'delim') afterDelim = true;
      else if (p.kind === 'data' && afterDelim) args.push(lineText(p.data));
    }
    if (cmd === 'command=ls-refs') {
      const peel = args.includes('peel');
      const prefixes = args.filter((a) => a.startsWith('ref-prefix ')).map((a) => a.slice(11));
      const out: Uint8Array[] = [];
      for (const r of h.refs) {
        if (prefixes.length > 0 && !prefixes.some((p) => r.name.startsWith(p))) continue;
        let line = `${r.oid} ${r.name}`;
        const o = h.repo.objects.get(r.oid);
        if (peel && o?.type === 'tag') {
          let at = r.oid;
          for (let i = 0; i < 5; i++) {
            const t = h.repo.objects.get(at);
            if (t?.type !== 'tag') break;
            at = /^object ([0-9a-f]+)/m.exec(new TextDecoder().decode(t.data))?.[1] as string;
          }
          line += ` peeled:${at}`;
        }
        out.push(pkt(`${line}\n`));
      }
      out.push(FLUSH);
      return response(200, concat(out), { 'content-type': result });
    }
    if (cmd !== 'command=fetch') return response(400, utf8.encode('bad command'));
    const wants = args.filter((a) => a.startsWith('want ')).map((a) => a.slice(5));
    const advertised = new Set(h.refs.map((r) => r.oid));
    for (const w of wants) {
      if (!h.repo.objects.has(w) || (!advertised.has(w) && !h.anySha1)) return response(200, concat([pkt(`ERR upload-pack: not our ref ${w}\n`), FLUSH]), { 'content-type': result });
    }
    const filter = h.filter && args.includes('filter blob:none');
    const ids = [...new Set(wants.flatMap((w) => (h.repo.objects.get(w)?.type === 'blob' ? [w] : h.repo.closure(w, { blobs: !filter }))))];
    const pack = h.packOverride ?? (await packOf(h.repo, ids));
    const out: Uint8Array[] = [];
    if (args.some((a) => a.startsWith('deepen '))) out.push(pkt('shallow-info\n'), pkt(`shallow ${wants[0]}\n`), DELIM);
    out.push(pkt('packfile\n'));
    for (let at = 0; at < pack.length; at += 65_000) out.push(pkt(concat([Uint8Array.of(1), pack.subarray(at, at + 65_000)])));
    out.push(FLUSH);
    return response(200, concat(out), { 'content-type': result });
  }
}
