// Hashes, keyed hashes, key derivation and the constant-time comparison (S2, S10). WebCrypto only (crypto.subtle); randomness is NOT here
// (it goes through the Random seam).
import { hex, utf8 } from './bytes';

function bytesOf(data: string | Uint8Array): Uint8Array {
  return typeof data === 'string' ? utf8(data) : data;
}

export async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytesOf(data)));
}

/** Lower-case hex of SHA-256: how every random credential is stored (`token_hash`, `id_hash`, `csrf_hash`, ...). */
export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  return hex(await sha256(data));
}

export async function hmacSha256(key: Uint8Array, data: string | Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, bytesOf(data)));
}

/** HKDF-SHA-256 (RFC 5869) of `secret` to `length` bytes for one purpose (`info`). Each use of a Worker secret derives its own subkey. */
export async function hkdf(secret: Uint8Array, salt: string, info: string, length = 32): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf8(salt), info: utf8(info) }, k, length * 8);
  return new Uint8Array(bits);
}

/**
 * Constant-time equality of two strings (S10): the time depends only on the length of `b` (the expected value, whose length is public:
 * a hash), never on where the first difference is. Different lengths are unequal, still after a full pass.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a.charCodeAt(i % Math.max(1, a.length)) || 0) ^ b.charCodeAt(i);
  return diff === 0;
}

/** The minimum length of a Worker secret's text (a secret shorter than this is treated as absent: fail closed). */
export const SECRET_MIN_CHARS = 32;

/** The bytes of a Worker secret, or null when it is missing or too short to be one. */
export function secretBytes(value: string | undefined): Uint8Array | null {
  if (value === undefined || value.length < SECRET_MIN_CHARS) return null;
  return utf8(value);
}
