// The URL rules of architecture 9.1: the registry reads only public https git URLs. Pure; called for the first URL and again at every redirect.
//
//   only `https`; a public DNS name (no IP literal in any spelling, no `localhost`, no private-looking suffix); no port but 443; no user-info;
//   no fragment, no query; no leading `-`, space or control character; `file:`, `ssh:`, `git:`, `ext::` and scp-like `host:path` are never read.
//
// TEST MODE (and only it) may also read `http://127.0.0.1:PORT`, so the local tests can use a real git server. It is chosen by the build's
// environment name (`urlPolicyFor`), and a test checks that production refuses it.
import type { EnvironmentName } from '../env';

export interface UrlPolicy {
  /** `http://127.0.0.1:PORT` is allowed (test and development builds only). */
  readonly allowLoopbackHttp: boolean;
  /** The longest URL, `git_url_max_chars`. */
  readonly maxChars: number;
}

export function urlPolicyFor(environment: EnvironmentName, maxChars: number): UrlPolicy {
  return { allowLoopbackHttp: environment === 'test' || environment === 'development', maxChars };
}

export type UrlProblem =
  | 'empty'
  | 'too_long'
  | 'control_or_space'
  | 'not_ascii'
  | 'leading_dash'
  | 'scheme'
  | 'unparsable'
  | 'user_info'
  | 'port'
  | 'fragment'
  | 'query'
  | 'ip_literal'
  | 'not_public_name'
  | 'backslash';

export type UrlCheck = { ok: true; url: URL; text: string } | { ok: false; problem: UrlProblem };

const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa', '.lan', '.intranet', '.corp', '.private', '.onion'];

function publicName(host: string): boolean {
  if (host.length > 253 || host.endsWith('.') || host.startsWith('.')) return false;
  if (host === 'localhost' || PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return false;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  for (const l of labels) {
    if (l.length < 1 || l.length > 63 || l.startsWith('-') || l.endsWith('-') || !/^[a-z0-9-]+$/.test(l)) return false;
  }
  // the last label is never all digits (an address in disguise: 127.1, 0x7f.1 after parsing, 2130706433)
  return !/^[0-9]+$/.test(labels[labels.length - 1] as string);
}

const IPV4 = /^[0-9]+(\.[0-9]+){0,3}$/;

/** `allowQuery` is for the protocol's own requests (`info/refs?service=git-upload-pack`); a seed's stored URL never has one. */
export function checkReadUrl(raw: string, policy: UrlPolicy, allowQuery = false): UrlCheck {
  const fail = (problem: UrlProblem): UrlCheck => ({ ok: false, problem });
  if (raw === '') return fail('empty');
  if (raw.length > policy.maxChars) return fail('too_long');
  if (raw.startsWith('-')) return fail('leading_dash');
  if (/[\u0000- \u007f-\u009f]/.test(raw)) return fail('control_or_space');
  if (/[^!-~]/.test(raw)) return fail('not_ascii');
  if (raw.includes('\\')) return fail('backslash');
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(raw);
  if (m === null) return fail('scheme');
  const scheme = (m[1] as string).toLowerCase();
  if (scheme !== 'https' && scheme !== 'http') return fail('scheme');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail('unparsable');
  }
  if (url.username !== '' || url.password !== '' || raw.slice(m[0].length).split('/')[0]?.includes('@')) return fail('user_info');
  if (url.hash !== '' || raw.includes('#')) return fail('fragment');
  if (!allowQuery && (url.search !== '' || raw.includes('?'))) return fail('query');
  const host = url.hostname.toLowerCase();
  if (host.startsWith('[') || host.includes(':')) return fail('ip_literal');
  if (IPV4.test(host)) {
    // the one allowed address: the local test server, over http, in a test build
    if (policy.allowLoopbackHttp && scheme === 'http' && host === '127.0.0.1') return { ok: true, url, text: url.href };
    return fail('ip_literal');
  }
  if (scheme !== 'https') return fail('scheme');
  if (url.port !== '' && url.port !== '443') return fail('port');
  if (!publicName(host)) return fail('not_public_name');
  return { ok: true, url, text: url.href };
}

/** The repository's base without a trailing slash, for appending `/info/refs` and `/git-upload-pack`. */
export function baseOf(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}
