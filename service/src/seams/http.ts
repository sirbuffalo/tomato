// The one outside call of the git reader: an HTTP request, as data. The real adapter (src/adapters/fetch-http.ts) wraps `fetch`; tests
// give a fake (an in-memory host) or the real adapter pointed at a git server on 127.0.0.1 (integration tests). The guard rules
// (URL checks, redirects, size and time caps, no credentials) live in src/git/http.ts and apply to every implementation.

export interface HttpRequest {
  method: 'GET' | 'POST';
  url: string;
  /** The guard sets these; the registry never sends `Authorization`, `Cookie` or `Proxy-Authorization` (9.1: no credentials, ever). */
  headers: Record<string, string>;
  body?: Uint8Array;
  /** Aborted when the wall-time cap is reached. */
  signal: AbortSignal;
}

export interface HttpResponse {
  status: number;
  /** A header by lowercase name, or null. */
  header(name: string): string | null;
  /** The body as a stream; null for an empty body. The caller reads it with a byte cap and cancels it when the cap is reached. */
  body: ReadableStream<Uint8Array> | null;
}

export interface HttpClient {
  /** MUST NOT follow redirects: the guard re-checks each hop. Rejects on a network error. */
  request(req: HttpRequest): Promise<HttpResponse>;
}
