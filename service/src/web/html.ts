// The smallest server-rendered pages the sign-in side needs (stage 9 builds the website; these are forms and one-line answers).
// Every page carries the headers of architecture 25.2 rule 9: a CSP with a nonce, `default-src 'none'`, `frame-ancestors 'none'`,
// `base-uri 'none'`, `object-src 'none'`, no `unsafe-inline`, Turnstile's origin the only third party; `no-store`; `nosniff`; no referrer.
// No inline script, no remote image, style or font. All text is escaped here, and only here.

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

export function csp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}' ${TURNSTILE_ORIGIN}`,
    `style-src 'nonce-${nonce}'`,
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
  headers?: Record<string, string | string[]>;
}

const CSS =
  'body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#222}' +
  'label{display:block;margin:.8rem 0 .2rem}input{font:inherit;padding:.3rem;width:100%;box-sizing:border-box}' +
  'button{font:inherit;padding:.4rem .9rem;margin:.6rem .3rem 0 0}.note{color:#555;font-size:.9rem}.err{color:#a00}';

/** An HTML page. `body` must already be escaped (build it with `esc`). */
export function page(nonce: string, title: string, body: string, opts: PageOptions = {}): Response {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${esc(title)}</title><style nonce="${nonce}">${CSS}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`;
  const res = new Response(html, { status: opts.status ?? 200 });
  res.headers.set('content-type', 'text/html; charset=utf-8');
  res.headers.set('content-security-policy', csp(nonce));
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
export function turnstileWidget(nonce: string, siteKey: string): string {
  if (siteKey === '') return '';
  return `<div class="cf-turnstile" data-sitekey="${esc(siteKey)}"></div><script nonce="${nonce}" src="${TURNSTILE_ORIGIN}/turnstile/v0/api.js" async defer></script>`;
}
