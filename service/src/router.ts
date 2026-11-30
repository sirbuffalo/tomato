// A small router: exact segments and `:name` parameters, no regular expressions, no framework.
// Path segments are matched after percent-decoding; a `:name` segment never matches an empty string.

import { ApiError } from './errors';

export type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'DELETE';

export interface RouteContext<C> {
  request: Request;
  url: URL;
  params: Record<string, string>;
  /** What the caller of `dispatch` passes along (the dependencies of one request). */
  ctx: C;
}

export type Handler<C> = (rc: RouteContext<C>) => Response | Promise<Response>;

interface Route<C> {
  method: Method;
  segments: string[];
  handler: Handler<C>;
}

function split(path: string): string[] {
  return path.split('/').filter((s, i, a) => !(s === '' && (i === 0 || i === a.length - 1)));
}

export class Router<C> {
  private readonly routes: Route<C>[] = [];

  add(method: Method, pattern: string, handler: Handler<C>): this {
    this.routes.push({ method, segments: split(pattern), handler });
    return this;
  }

  get(pattern: string, handler: Handler<C>): this {
    return this.add('GET', pattern, handler);
  }
  post(pattern: string, handler: Handler<C>): this {
    return this.add('POST', pattern, handler);
  }
  put(pattern: string, handler: Handler<C>): this {
    return this.add('PUT', pattern, handler);
  }
  delete(pattern: string, handler: Handler<C>): this {
    return this.add('DELETE', pattern, handler);
  }

  /** Finds the route and calls it. Throws ApiError 404 or 405; the caller turns an ApiError into a response. */
  async dispatch(request: Request, ctx: C): Promise<Response> {
    const url = new URL(request.url);
    let parts: string[];
    try {
      parts = split(url.pathname).map((s) => decodeURIComponent(s));
    } catch {
      throw new ApiError(400, 'bad_path', 'The path is not valid.');
    }
    const method = request.method.toUpperCase();
    const allowed = new Set<string>();
    for (const route of this.routes) {
      const params = match(route.segments, parts);
      if (params === null) continue;
      // HEAD is answered by the GET route, without a body
      if (route.method === method || (method === 'HEAD' && route.method === 'GET')) {
        const res = await route.handler({ request, url, params, ctx });
        return method === 'HEAD' ? new Response(null, res) : res;
      }
      allowed.add(route.method);
      if (route.method === 'GET') allowed.add('HEAD');
    }
    if (allowed.size > 0) {
      throw new ApiError(405, 'method_not_allowed', 'This method is not allowed here.', {}, { allow: [...allowed].sort().join(', ') });
    }
    throw new ApiError(404, 'not_found', 'Nothing here.');
  }
}

function match(pattern: string[], parts: string[]): Record<string, string> | null {
  if (pattern.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i] as string;
    const part = parts[i] as string;
    if (p.startsWith(':')) {
      if (part === '') return null;
      params[p.slice(1)] = part;
    } else if (p !== part) {
      return null;
    }
  }
  return params;
}
