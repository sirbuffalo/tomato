// Reading the tags of a repository: `git ls-remote --tags` semantics over smart HTTP, with no `git` binary (architecture 8.2).
// Protocol v2 `ls-refs` with `ref-prefix refs/tags/` and `peel`; on a host that speaks only v0/v1 the advertisement of the first request is
// parsed instead. A host with only the "dumb" protocol is `host_unsupported`. This is the real `TagSource`.
import { REQUEST_TYPE, RESULT_TYPE, type GitHttpConfig, discover, httpLimits } from './discover';
import { HttpFailure, guardedRequest } from './http';
import { type ObjectFormat, isOid } from './objects';
import { DELIM, FLUSH, PktError, lineText, parsePkts, pkt } from './pktline';
import type { HttpClient } from '../seams/http';
import type { TagReadError, TagReadResult, TagRef, TagSource } from '../seams/tag-source';

const PREFIX = 'refs/tags/';

function lsRefsRequest(format: ObjectFormat, agent: string): Uint8Array {
  const parts = [pkt('command=ls-refs\n'), pkt(`agent=${agent}\n`), pkt(`object-format=${format}\n`), DELIM, pkt('peel\n'), pkt(`ref-prefix ${PREFIX}\n`), FLUSH];
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

class TooManyTags extends Error {}

/** An HTTP failure as the tag reader's error: the body over `ls_refs_max_bytes` is `response_too_large`. */
export function mapHttpFailure(e: HttpFailure): TagReadError {
  if (e.code === 'not_found' && (e.status === 401 || e.status === 403)) return 'private';
  return e.code === 'too_large' ? 'response_too_large' : e.code;
}

/** The tags of a list of ref lines, validated. Throws `too_many_tags` / `bad_response`. */
function toTags(lines: { name: string; oid: string; peeled?: string }[], format: ObjectFormat, maxTags: number): TagRef[] {
  const tags: TagRef[] = [];
  for (const l of lines) {
    if (!l.name.startsWith(PREFIX)) continue;
    if (tags.length >= maxTags) throw new TooManyTags();
    if (!isOid(l.oid, format) || (l.peeled !== undefined && !isOid(l.peeled, format))) throw new PktError('a ref line holds a bad object id');
    const name = l.name.slice(PREFIX.length);
    if (name === '' || /[\u0000-\u001f\u007f]/.test(name)) continue;
    tags.push({ name, oid: l.oid, commit: l.peeled ?? l.oid });
  }
  return tags;
}

export function httpTagSource(client: HttpClient, config: () => Promise<GitHttpConfig>, agent = 'tomato-seed-registry'): TagSource {
  return {
    async listTags(readUrl, limits): Promise<TagReadResult> {
      let cfg: GitHttpConfig;
      try {
        cfg = await config();
      } catch {
        return { ok: false, error: 'unreachable' };
      }
      const maxPkts = limits.maxTags + 64;
      try {
        // a v0 advertisement lists every ref, branches too: its line count is bounded by the byte cap, the tags by `tags_max` below
        const { discovery, base } = await discover(client, cfg, readUrl, limits.maxBytes, limits.maxMs, Math.min(200_000, Math.ceil(limits.maxBytes / 8)));
        if (discovery.protocol === 0) {
          return { ok: true, tags: toTags(discovery.refs, discovery.format, limits.maxTags) };
        }
        if (!discovery.caps.has('ls-refs')) return { ok: false, error: 'host_unsupported' };
        const res = await guardedRequest(
          client,
          { method: 'POST', url: `${base}/git-upload-pack`, headers: { 'git-protocol': 'version=2', 'content-type': REQUEST_TYPE, accept: RESULT_TYPE }, body: lsRefsRequest(discovery.format, agent) },
          cfg.policy,
          httpLimits(cfg, limits.maxBytes, limits.maxMs),
        );
        const lines: { name: string; oid: string; peeled?: string }[] = [];
        for (const p of parsePkts(res.body, maxPkts)) {
          if (p.kind === 'flush') break;
          if (p.kind !== 'data') throw new PktError('unexpected pkt in ls-refs');
          const text = lineText(p.data);
          if (text.startsWith('ERR ')) return { ok: false, error: 'host_unsupported' };
          const parts = text.split(' ');
          if (parts.length < 2) throw new PktError('bad ls-refs line');
          const line: { name: string; oid: string; peeled?: string } = { oid: parts[0] as string, name: parts[1] as string };
          for (const attr of parts.slice(2)) if (attr.startsWith('peeled:')) line.peeled = attr.slice(7);
          lines.push(line);
        }
        return { ok: true, tags: toTags(lines, discovery.format, limits.maxTags) };
      } catch (e) {
        if (e instanceof TooManyTags) return { ok: false, error: 'too_many_tags' };
        if (e instanceof HttpFailure) {
          const m = mapHttpFailure(e);
          return e.retryAfterSeconds !== undefined ? { ok: false, error: m, retryAfterSeconds: e.retryAfterSeconds } : { ok: false, error: m };
        }
        if (e instanceof PktError) return { ok: false, error: e.message.startsWith('too many') ? 'too_many_tags' : 'bad_response' };
        return { ok: false, error: 'bad_response' };
      }
    },
  };
}
