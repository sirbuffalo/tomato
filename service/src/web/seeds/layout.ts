import { csp, esc, TURNSTILE_ORIGIN } from '../html';
import { ACCOUNT_STYLES } from '../account-styles';
import type { Req } from '../../routes/guard';
import { isoDate } from '../../auth/dates';
import { SEED_STYLES } from './styles';

// The mark from seeds-site/assets/tomato-icon-square.svg, embedded so the site needs no asset binding.
const TOMATO_MARK = `<svg aria-hidden="true" width="34" height="34" viewBox="-9 6 340 340">
<g fill="none" stroke="#eb3c27" stroke-linecap="round" stroke-linejoin="round">
<path stroke-width="32.3" d="M95 138C32 184 34 260 85 305M229 138C284 184 287 260 234 305"/>
<path stroke-width="16.7" d="M121 277L201 170"/>
<circle cx="128" cy="191" r="23" stroke-width="16.7"/><circle cx="198" cy="257" r="23" stroke-width="16.7"/>
</g><path fill="#009639" d="M163 138C139 116 96 102 83 88C67 68 115 64 146 86C145 59 160 32 182 30C207 27 181 58 182 85C210 68 244 68 244 83C242 97 190 115 163 138Z"/>
</svg>`;

export const REGISTRY_GUIDE = 'https://github.com/tomatolang/tomato/blob/main/docs/registry.md';
export const MANIFEST_GUIDE = 'https://github.com/tomatolang/tomato/blob/main/docs/manifest.md';

type PageOptions = { status?: number; cookies?: string[]; script?: string };

export function seedPage(r: Req, title: string, body: string, opts: PageOptions = {}): Response {
  const guest = r.session === null;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Tomato Seeds</title>
<style nonce="${r.nonce}">${ACCOUNT_STYLES}${SEED_STYLES}</style></head><body class="seed-site">
<a class="skip" href="#main">Skip to content</a>
<header class="site-header"><nav class="site-width" aria-label="Main navigation">
<a class="brand" href="/">${TOMATO_MARK}<span>Tomato <strong>Seeds</strong></span></a>
<div class="nav-links"><a href="/seeds">Browse</a><a href="${REGISTRY_GUIDE}">Guide</a>
${guest ? '<a href="/signin">Sign in</a>' : '<a href="/account">Account</a>'}
<a class="button nav-submit" href="/submit">Submit a seed</a></div></nav></header>
<main class="site-width" id="main">${body}</main>
<footer class="site-footer"><div class="site-width"><a href="https://tomatolang.com/">Tomato language</a><div>
<a href="/policy">Listing policy</a><a href="/privacy">Privacy</a></div></div></footer>
${opts.script === undefined ? '' : `<script nonce="${r.nonce}">${opts.script}</script>`}</body></html>`;
  const policy = csp(r.nonce).replace(`connect-src ${TURNSTILE_ORIGIN}`, `connect-src 'self' ${TURNSTILE_ORIGIN}; img-src 'self'`);
  const headers = new Headers({
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': policy,
    'cache-control': 'no-store',
  });
  for (const cookie of opts.cookies ?? []) headers.append('set-cookie', cookie);
  return new Response(html, { status: opts.status ?? 200, headers });
}

export function seedPath(seed: string): string {
  return '/seeds/' + seed.split('/').map(encodeURIComponent).join('/');
}

export function versionPath(seed: string, version: string): string {
  return `${seedPath(seed)}/versions/${encodeURIComponent(version)}`;
}

export function statusPath(seed: string): string {
  return '/account' + seedPath(seed);
}

export function dateLabel(seconds: number | null | undefined): string {
  if (seconds == null) return '—';
  const ms = seconds * 1000;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return '—';
  const label = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeZone: 'UTC' }).format(ms);
  return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 253_402_300_799
    ? `<time datetime="${isoDate(seconds)}">${esc(label)}</time>`
    : esc(label);
}

export function externalGit(git: string): string {
  try {
    const url = new URL(git);
    if (url.protocol === 'https:' && !url.username && !url.password) return `<a href="${esc(url.href)}" rel="noopener noreferrer">${esc(git)}</a>`;
  } catch {
    // The registry can store a Git remote that is not a browser URL.
  }
  return `<code>${esc(git)}</code>`;
}

export function nextLink(path: string, cursor: string | null | undefined, query: Record<string, string> = {}): string {
  if (!cursor) return '';
  const params = new URLSearchParams({ ...query, after: cursor });
  return `<nav aria-label="Pagination" class="pagination"><a class="button secondary" rel="next" href="${esc(path + '?' + params)}">Next page →</a></nav>`;
}
