import type { HttpFetch } from '../../src/seams/provider-http';

type Handler = (request: Request) => Response | Promise<Response>;

/**
 * The fake of the one outside-HTTP seam (src/seams/http.ts): tests register a handler for an exact URL (query ignored) or a URL prefix, and every call
 * is recorded. A URL nobody registered is an ERROR naming the host (a test that reaches an unmocked address fails), never a real request.
 */
export class FakeHttp {
  private readonly exact = new Map<string, Handler>();
  private readonly prefixes: Array<[string, Handler]> = [];
  readonly calls: Array<{ method: string; url: string; headers: Record<string, string>; body: string }> = [];

  on(url: string, handler: Handler): void {
    this.exact.set(url, handler);
  }
  onPrefix(prefix: string, handler: Handler): void {
    this.prefixes.push([prefix, handler]);
  }
  clear(): void {
    this.exact.clear();
    this.prefixes.length = 0;
    this.calls.length = 0;
  }
  fetch: HttpFetch = async (url, init) => {
    const u = new URL(url);
    const key = `${u.origin}${u.pathname}`;
    const request = new Request(url, init);
    const body = init.body === undefined || init.body === null ? '' : String(init.body);
    const headers: Record<string, string> = {};
    request.headers.forEach((v, k) => {
      headers[k] = v;
    });
    this.calls.push({ method: request.method, url: key, headers, body });
    const h = this.exact.get(key) ?? this.prefixes.find(([p]) => key.startsWith(p))?.[1];
    if (h === undefined) throw new Error(`FakeHttp: unmocked outside call to ${u.host}`);
    return h(new Request(url, { ...init, body: body === '' ? null : body }));
  };
}
