// The guarded HTTP of the git reader (architecture 9.1, 9.2, 8.2). Every request of the registry to a git host goes through `guardedRequest`:
//   - the URL is checked by the rules of 9.1 (url.ts) before the first request and again at every redirect (at most `maxRedirects`, https only);
//   - no credential of any kind: the headers are built here, from a fixed list, and none is `Authorization`, `Cookie` or `Proxy-Authorization`;
//   - the body is read as a stream into one buffer and the read STOPS at `maxBytes` (counted while streaming, the rest of the stream is cancelled);
//   - the wall time of the whole exchange, body included, is capped at `maxMs`, also against a host that sends one byte a second.
import { concat } from './bytes';
import { type UrlPolicy, checkReadUrl } from './url';
import type { HttpClient, HttpResponse } from '../seams/http';

export type HttpFailureCode =
  | 'bad_url' // the first URL breaks the rules of 9.1
  | 'bad_redirect' // a redirect to a URL that breaks them, a redirect loop or too many redirects
  | 'unreachable' // network error, 5xx
  | 'not_found' // 401, 403 (without Retry-After), 404, 410: a private or missing repository
  | 'rate_limited' // 429, or 403 with Retry-After
  | 'host_unsupported' // another 4xx, a 3xx without a place to go
  | 'too_large' // the body is over the byte cap
  | 'timeout';

export class HttpFailure extends Error {
  constructor(
    readonly code: HttpFailureCode,
    readonly retryAfterSeconds?: number,
    /** The HTTP status behind `not_found`: 401 and 403 are a private repository, 404 and 410 a missing one (27.2 names the two). */
    readonly status?: number,
  ) {
    super(code);
    this.name = 'HttpFailure';
  }
}

export interface HttpLimits {
  maxBytes: number;
  maxMs: number;
  maxRedirects: number;
  userAgent: string;
}

export interface GuardedRequest {
  method: 'GET' | 'POST';
  url: string;
  /** Extra headers from the protocol only: `Git-Protocol`, `Content-Type`, `Accept`. A forbidden name is a bug and throws. */
  headers?: Record<string, string>;
  body?: Uint8Array;
}

export interface GuardedResponse {
  status: number;
  contentType: string;
  body: Uint8Array;
  /** The URL that finally answered (after redirects). */
  finalUrl: string;
}

const FORBIDDEN = new Set(['authorization', 'cookie', 'proxy-authorization', 'x-api-key']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null || !/^[0-9]{1,7}$/.test(value.trim())) return undefined;
  return Number(value.trim());
}

/** Reads the body with a byte cap and a deadline. Throws HttpFailure('too_large' | 'timeout' | 'unreachable'). */
async function readCapped(res: HttpResponse, maxBytes: number, deadline: Promise<never>, abort: () => void, timedOut: () => boolean): Promise<Uint8Array> {
  if (res.body === null) return new Uint8Array(0);
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) break;
      total += next.value.length;
      if (total > maxBytes) {
        abort();
        void reader.cancel().catch(() => undefined);
        throw new HttpFailure('too_large');
      }
      parts.push(next.value);
    }
  } catch (e) {
    // a timeout, a stream that failed: stop the transfer and let go of the stream
    abort();
    void reader.cancel().catch(() => undefined);
    if (e instanceof HttpFailure) throw e;
    // the transport's own error (an AbortError) can arrive before our deadline's: the cause is the deadline when it has passed
    throw new HttpFailure(timedOut() ? 'timeout' : 'unreachable');
  }
  return parts.length === 1 ? (parts[0] as Uint8Array) : concat(parts);
}

export async function guardedRequest(client: HttpClient, req: GuardedRequest, policy: UrlPolicy, limits: HttpLimits): Promise<GuardedResponse> {
  const first = checkReadUrl(req.url, policy, true);
  if (!first.ok) throw new HttpFailure('bad_url');
  for (const name of Object.keys(req.headers ?? {})) {
    if (FORBIDDEN.has(name.toLowerCase())) throw new Error(`the git reader never sends a ${name} header`);
  }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      late = true;
      controller.abort();
      reject(new HttpFailure('timeout'));
    }, limits.maxMs);
  });
  deadline.catch(() => undefined); // no unhandled rejection when the exchange finishes first
  try {
    let url = first.text;
    for (let hop = 0; ; hop++) {
      const headers: Record<string, string> = { 'user-agent': limits.userAgent, accept: '*/*', ...(req.headers ?? {}) };
      const init = { method: req.method, url, headers, signal: controller.signal, ...(req.body !== undefined ? { body: req.body } : {}) };
      let res: HttpResponse;
      try {
        res = await Promise.race([client.request(init), deadline]);
      } catch (e) {
        if (e instanceof HttpFailure) throw e;
        throw new HttpFailure(late ? 'timeout' : 'unreachable');
      }
      if (REDIRECTS.has(res.status)) {
        void res.body?.cancel().catch(() => undefined);
        // git itself follows a redirect of the first GET; a POST is repeated only for 307 and 308 (the method and body are kept)
        const keepsMethod = req.method === 'GET' || res.status === 307 || res.status === 308;
        const location = res.header('location');
        if (hop >= limits.maxRedirects || location === null || !keepsMethod) throw new HttpFailure('bad_redirect');
        let next: string;
        try {
          next = new URL(location, url).href;
        } catch {
          throw new HttpFailure('bad_redirect');
        }
        const checked = checkReadUrl(next, policy, true);
        if (!checked.ok) throw new HttpFailure('bad_redirect');
        url = checked.text;
        continue;
      }
      if (res.status >= 200 && res.status < 300) {
        const body = await readCapped(res, limits.maxBytes, deadline, () => controller.abort(), () => late);
        return { status: res.status, contentType: (res.header('content-type') ?? '').toLowerCase(), body, finalUrl: url };
      }
      void res.body?.cancel().catch(() => undefined);
      const retryAfter = parseRetryAfter(res.header('retry-after'));
      if (res.status === 429 || (res.status === 403 && retryAfter !== undefined)) throw new HttpFailure('rate_limited', retryAfter);
      if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) throw new HttpFailure('not_found', undefined, res.status);
      if (res.status >= 500) throw new HttpFailure('unreachable', retryAfter);
      throw new HttpFailure('host_unsupported');
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
