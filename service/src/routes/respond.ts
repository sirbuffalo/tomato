// The small answers the website routes share: a redirect, an HTML page with cookies, a form field as bounded text.
import { page } from '../web/html';
import type { Req } from './guard';

export function redirect(to: string, cookies: string[] = []): Response {
  const res = new Response(null, { status: 303, headers: { location: to, 'cache-control': 'no-store' } });
  for (const c of cookies) res.headers.append('set-cookie', c);
  return res;
}

export function html(r: Req, title: string, body: string, status = 200, cookies: string[] = []): Response {
  return page(r.nonce, title, body, {
    url: r.url, siteOrigin: r.svc.settings.get('site_origin'), status,
    headers: cookies.length > 0 ? { 'set-cookie': cookies } : {},
  });
}

/** A field of a body as trimmed text of at most `max` characters; anything else is the empty string. */
export function str(v: unknown, max: number): string {
  return typeof v === 'string' && v.length <= max ? v.trim() : '';
}
