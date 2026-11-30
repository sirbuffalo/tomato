// Cookies (architecture 25.2 rule 7, 16): every cookie is `__Host-` prefixed (so it is Secure, has Path=/ and no Domain: a sibling subdomain
// cannot set it), `Secure`, `HttpOnly`, and `SameSite=Lax`; the single reasoned exception is Apple's `__Host-oauth`, whose callback is a
// cross-site POST (10.3). Only the cookies named here are ever read; a cookie without the prefix is not looked at (a test says so).

export const COOKIE = {
  session: '__Host-session',
  csrf: '__Host-csrf',
  oauth: '__Host-oauth',
  oauthResult: '__Host-oauthres',
  pending: '__Host-pending',
} as const;
export type CookieName = (typeof COOKIE)[keyof typeof COOKIE];

/** The value of one cookie of a request, or null. Reads only the exact name; a value longer than `maxChars` counts as absent. */
export function readCookie(request: Request, name: CookieName, maxChars = 4096): string | null {
  const header = request.headers.get('cookie');
  if (header === null) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const v = part.slice(eq + 1).trim();
    return v.length > 0 && v.length <= maxChars && /^[A-Za-z0-9._~+/=-]+$/.test(v) ? v : null;
  }
  return null;
}

export interface CookieOptions {
  maxAgeS: number;
  sameSite?: 'Lax' | 'None' | 'Strict';
}

/** A `Set-Cookie` value. `maxAgeS` of 0 deletes the cookie. */
export function setCookie(name: CookieName, value: string, opts: CookieOptions): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=${opts.sameSite ?? 'Lax'}; Max-Age=${Math.max(0, Math.floor(opts.maxAgeS))}`;
}

export function clearCookie(name: CookieName, sameSite: 'Lax' | 'None' = 'Lax'): string {
  return setCookie(name, '', { maxAgeS: 0, sameSite });
}
