// The random credentials of architecture 25.1 and their one stored form. A raw value is made here, shown ONCE, and stored only as the SHA-256
// of the raw text (`credentialHash`): 256 random bits for tokens, sessions, CSRF values, email links and device codes, so a plain hash is enough
// (no salt, no stretching). Recovery codes (stage 6) and the device USER code are the named, shorter exceptions. Randomness only from `Random`.
import { base32, base64url, utf8 } from '../crypto/bytes';
import { sha256, sha256Hex } from '../crypto/hash';
import type { Random } from '../seams/random';

export const TOKEN_PREFIX = 'tsd_';
const TOKEN_BODY_CHARS = 52; // base32 of 32 bytes
const TOKEN_CHECK_CHARS = 8; // base32 of 5 bytes of a SHA-256

/** 256 random bits as 43 base64url characters: a session id, a CSRF value, an email-link token, a device code. */
export function randomCredential(random: Random): string {
  return base64url(random.bytes(32));
}

/** `tsd_` + 32 random bytes in base32 + an 8-character checksum (so a typo, or a scanner's guess, is refused without a database read). */
export async function newApiToken(random: Random): Promise<string> {
  const body = base32(random.bytes(32));
  const check = base32((await sha256(utf8(TOKEN_PREFIX + body))).subarray(0, 5));
  return TOKEN_PREFIX + body + check;
}

/** True when `raw` has the shape and the checksum of an API token. It says nothing about whether the token exists. */
export async function apiTokenWellFormed(raw: string): Promise<boolean> {
  if (!raw.startsWith(TOKEN_PREFIX) || raw.length !== TOKEN_PREFIX.length + TOKEN_BODY_CHARS + TOKEN_CHECK_CHARS) return false;
  const body = raw.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + TOKEN_BODY_CHARS);
  if (!/^[A-Z2-7]+$/.test(body)) return false;
  const check = base32((await sha256(utf8(TOKEN_PREFIX + body))).subarray(0, 5));
  return raw.endsWith(check);
}

/** What a token list shows: `tsd_` and the first characters of the body. Not enough to use the token. */
export function apiTokenPrefix(raw: string): string {
  return raw.slice(0, TOKEN_PREFIX.length + 8);
}

export function credentialHash(raw: string): Promise<string> {
  return sha256Hex(raw);
}

// The device USER code: eight characters a person types, from an alphabet with no look-alikes (no vowels, so no words; no 0/1/I/L/O/U).
// 20^8 is about 34.6 bits: short on purpose (25.1's one named exception); its defences are its life, the tries per account and that it
// grants nothing without a signed-in approval.
const USER_CODE_ALPHABET = 'BCDFGHJKMNPQRSTVWXZ2';
export const USER_CODE_LENGTH = 8;

export function newUserCode(random: Random): string {
  let s = '';
  for (let i = 0; i < USER_CODE_LENGTH; i++) s += USER_CODE_ALPHABET[random.int(USER_CODE_ALPHABET.length)];
  return s;
}

/** What a person typed (any case, spaces or a hyphen) as the canonical code, or null when it cannot be one. */
export function canonicalUserCode(typed: string): string | null {
  const t = typed.toUpperCase().replace(/[\s-]/g, '');
  if (t.length !== USER_CODE_LENGTH) return null;
  for (const c of t) if (!USER_CODE_ALPHABET.includes(c)) return null;
  return t;
}

export function displayUserCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

