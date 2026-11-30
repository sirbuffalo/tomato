// The error shape of the API (architecture section 7): {"error": CODE, "message": TEXT, ...}.
// The CODE is stable and a command prints the right line from it; the MESSAGE is for people and may change.
// API.md lists the codes that exist; stage 7 adds the rest as it builds each endpoint.

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function errorResponse(e: ApiError): Response {
  return json({ error: e.code, message: e.message, ...e.extra }, e.status, e.headers);
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
  });
}
