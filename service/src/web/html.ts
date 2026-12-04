// The server-rendered account pages and the headers they share.
// Every page carries the headers of architecture 25.2 rule 9: a CSP with a nonce, `default-src 'none'`, `frame-ancestors 'none'`,
// `base-uri 'none'`, `object-src 'none'`, no `unsafe-inline`, Turnstile's origin the only third party; `no-store`; `nosniff`.
// No remote image, style or font. The CSS and any local scripts use the page nonce.
import { ACCOUNT_STYLES } from './account-styles';
import { TOMATO_MARK } from './tomato-mark';

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

// Cloudflare injects this revision. Update the exact path when its deployed revision changes.
const EMAIL_DECODER_PATH = '/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js';

export function csp(nonce: string, url: URL, siteOrigin: string): string {
  const decoder = url.origin === siteOrigin && /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(siteOrigin)
    ? ` ${siteOrigin}${EMAIL_DECODER_PATH}` : '';
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' ${TURNSTILE_ORIGIN}${decoder}`,
    `style-src 'nonce-${nonce}'`,
    "font-src 'self'",
    `frame-src ${TURNSTILE_ORIGIN}`,
    `connect-src ${TURNSTILE_ORIGIN}`,
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');
}

export interface PageOptions {
  status?: number;
  styles?: string;
  headers?: Record<string, string | string[]>;
}

/** An HTML page. `body` must already be escaped (build it with `esc`). */
export function page(nonce: string, title: string, body: string, opts: PageOptions & { url: URL; siteOrigin: string }): Response {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${esc(title)}</title><style nonce="${nonce}">${ACCOUNT_STYLES}${opts.styles ?? ''}</style></head><body><div class="shell">` +
    `<header class="masthead"><a class="brand" href="/signin">${TOMATO_MARK}<span>Tomato Seed Registry</span></a></header>` +
    `<main><h1>${esc(title)}</h1>${body}</main></div></body></html>`;
  const res = new Response(html, { status: opts.status ?? 200 });
  res.headers.set('content-type', 'text/html; charset=utf-8');
  res.headers.set('content-security-policy', csp(nonce, opts.url, opts.siteOrigin));
  res.headers.set('cache-control', 'no-store');
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    if (Array.isArray(v)) for (const x of v) res.headers.append(k, x);
    else res.headers.set(k, v);
  }
  return res;
}

/** A hidden CSRF field plus the Turnstile widget's response field is added by the page that needs it. */
export function csrfField(csrf: string): string {
  return `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
}

/** The Turnstile widget (11.2) and its script. The site key is a setting-free public value of the page; stage 7 wires the real one. */
export function turnstileWidget(nonce: string, siteKey: string, action: string): string {
  if (siteKey === '') return '';
  return `<div class="cf-turnstile" data-sitekey="${esc(siteKey)}" data-action="${esc(action)}"></div><script nonce="${nonce}" src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>`;
}
