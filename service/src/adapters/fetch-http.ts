import type { HttpClient, HttpRequest, HttpResponse } from '../seams/http';

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * The real HTTP client: `fetch` with redirects NOT followed (the guard follows them, one hop at a time, re-checking each) and no credentials.
 * `fetchFn` is injected: production passes `fetch`, the integration tests pass the Node `fetch` against 127.0.0.1.
 */
export function fetchHttp(fetchFn: FetchLike): HttpClient {
  return {
    async request(req: HttpRequest): Promise<HttpResponse> {
      const init: RequestInit = { method: req.method, headers: req.headers, redirect: 'manual', signal: req.signal };
      if (req.body !== undefined) init.body = req.body;
      const res = await fetchFn(req.url, init);
      return {
        status: res.status,
        header: (name: string) => res.headers.get(name),
        body: res.body,
      };
    },
  };
}
