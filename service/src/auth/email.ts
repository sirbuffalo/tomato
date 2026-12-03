// Email addresses (architecture 5, 10, 16, 25.1): the address is stored as given (mail needs it) and found only by its KEYED HASH
// (`accounts.email_hash`: HMAC-SHA-256 under EMAIL_HMAC_KEY of the lowercased address with `+tag` removed). One account per mailbox.
// An address never appears in a log, an audit detail or an error message: this file's errors say nothing about the address.
import { base64url, hex } from '../crypto/bytes';
import { hmacSha256, secretBytes } from '../crypto/hash';
import type { Settings } from '../settings';

export interface NormalizedEmail {
  /** As the person typed it (trimmed): what mail is sent to. */
  address: string;
  /** Lower case, `+tag` removed when the setting says so: what the hash is of. */
  key: string;
  /** The part after `@`, lower case. */
  domain: string;
}

// A deliberately plain grammar: ASCII, one @, no quotes, no comments, no IP literal. Internationalised addresses are not accepted at launch
// (freeze less: widening later is easy, narrowing is not).
const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/;
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/** The normalised address, or null when it is not an acceptable address (the caller says only "not a valid address"). */
export function normalizeEmail(raw: string, settings: Pick<Settings, 'get'>): NormalizedEmail | null {
  const address = raw.trim();
  if (address.length < 3 || address.length > settings.get('email_max_chars')) return null;
  const at = address.lastIndexOf('@');
  if (at < 1 || address.indexOf('@') !== at) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1).toLowerCase();
  if (!LOCAL.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  const labels = domain.split('.');
  if (labels.length < 2 || labels.some((l) => !LABEL.test(l)) || /^\d+$/.test(labels[labels.length - 1] as string)) return null;
  let key = local.toLowerCase();
  if (settings.get('email_key_strip_plus')) {
    const plus = key.indexOf('+');
    if (plus > 0) key = key.slice(0, plus);
  }
  return { address, key: `${key}@${domain}`, domain };
}

/** The keyed hash of a normalised address (hex, 64 characters), or null when EMAIL_HMAC_KEY is missing (fail closed). */
export async function emailHash(emailHmacKey: string | undefined, n: Pick<NormalizedEmail, 'key'>): Promise<string | null> {
  const secret = secretBytes(emailHmacKey);
  if (secret === null) return null;
  return hex(await hmacSha256(secret, n.key));
}

/** Hashes a stored recipient using the same mailbox key as account lookup. */
export async function recipientEmailHash(env: { EMAIL_HMAC_KEY?: string }, settings: Pick<Settings, 'get'>, address: string): Promise<string | null> {
  const recipient = normalizeEmail(address, settings);
  return recipient === null ? null : emailHash(env.EMAIL_HMAC_KEY, recipient);
}

/** True when the domain (or a parent of it) is on the disposable list: the setting's list plus the rows of `disposable_domains`. */
export async function isDisposable(db: D1Database, domain: string, settings: Pick<Settings, 'get'>): Promise<boolean> {
  const listed = new Set(settings.get('disposable_domains').map((d) => d.toLowerCase()));
  const labels = domain.toLowerCase().split('.');
  const candidates: string[] = [];
  for (let i = 0; i < labels.length - 1; i++) candidates.push(labels.slice(i).join('.'));
  if (candidates.some((c) => listed.has(c))) return true;
  // at most eight lookups (a domain has few labels, and the address was already bounded by email_max_chars); one literal statement, bound parameters
  for (const c of candidates.slice(0, 8)) {
    const row = await db.prepare('SELECT 1 AS x FROM disposable_domains WHERE domain = ?').bind(c).first();
    if (row !== null) return true;
  }
  return false;
}

export async function reviewerIdentityHash(env: { EMAIL_HMAC_KEY?: string }, email: string): Promise<string | null> {
  const key = secretBytes(env.EMAIL_HMAC_KEY);
  if (key === null || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  // Access maps exact mailboxes. Do not remove plus-address tags as account uniqueness does.
  return hex(await hmacSha256(key, 'seeds:access:' + email.toLowerCase()));
}

export async function reviewerFormToken(env: { EMAIL_HMAC_KEY?: string }, binding: string, path: string): Promise<string> {
  const key = secretBytes(env.EMAIL_HMAC_KEY);
  if (key === null) throw new Error('Reviewer form key is unavailable.');
  return base64url(await hmacSha256(key, 'seeds:review-form:' + binding + ':' + path));
}
