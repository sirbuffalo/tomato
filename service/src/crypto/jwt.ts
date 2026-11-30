// JSON Web Signatures, as small as the sign-in providers need (architecture 10.2, 10.6): parse a compact JWS, verify RS256 or ES256 against
// a JWK, and sign ES256 (Apple's client secret). The ALGORITHM ALLOW-LIST is the caller's (each provider has one); this file never accepts
// `none` or an HMAC algorithm whatever it is asked, and never lets the token's header choose the key type.
import { base64url, fromBase64, fromBase64url, fromUtf8, utf8 } from './bytes';

export type JwsAlg = 'RS256' | 'ES256';
export const SUPPORTED_ALGS: readonly JwsAlg[] = ['RS256', 'ES256'];

export class JwtError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'JwtError';
  }
}

export interface ParsedJws {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: Uint8Array;
  signature: Uint8Array;
}

/** The largest compact JWS accepted (an ID token is a few KB; a larger one is refused before any parsing). */
export const JWS_MAX_CHARS = 16_384;

function jsonPart(part: string): Record<string, unknown> {
  const v: unknown = JSON.parse(fromUtf8(fromBase64url(part)));
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new JwtError('malformed');
  return v as Record<string, unknown>;
}

export function parseJws(token: string): ParsedJws {
  if (token.length > JWS_MAX_CHARS) throw new JwtError('malformed');
  const parts = token.split('.');
  if (parts.length !== 3) throw new JwtError('malformed');
  const [h, p, s] = parts as [string, string, string];
  try {
    return { header: jsonPart(h), payload: jsonPart(p), signingInput: utf8(`${h}.${p}`), signature: fromBase64url(s) };
  } catch (e) {
    if (e instanceof JwtError) throw e;
    throw new JwtError('malformed');
  }
}

export interface Jwk {
  kty?: unknown;
  kid?: unknown;
  alg?: unknown;
  use?: unknown;
  n?: unknown;
  e?: unknown;
  crv?: unknown;
  x?: unknown;
  y?: unknown;
}

/** Verifies the signature with `alg` (already checked against the provider's allow-list) and `jwk`. The JWK must match the algorithm. */
export async function verifySignature(alg: JwsAlg, jwk: Jwk, signingInput: Uint8Array, signature: Uint8Array): Promise<boolean> {
  if (jwk.use !== undefined && jwk.use !== 'sig') return false;
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  try {
    if (alg === 'RS256') {
      if (jwk.kty !== 'RSA' || typeof jwk.n !== 'string' || typeof jwk.e !== 'string') return false;
      const key = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: jwk.n, e: jwk.e, ext: true }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
      return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, signingInput);
    }
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return false;
    if (signature.length !== 64) return false;
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, signingInput);
  } catch {
    return false;
  }
}

/** Imports a PKCS#8 PEM private key (Apple's `.p8`) for ES256 signing. Throws JwtError('bad_key') when it is not one. */
export async function importEs256PrivateKey(pem: string): Promise<CryptoKey> {
  const body = pem
    .replace(/-----BEGIN [A-Z ]+-----/, '')
    .replace(/-----END [A-Z ]+-----/, '')
    .replace(/\s+/g, '');
  try {
    return await crypto.subtle.importKey('pkcs8', fromBase64(body), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  } catch {
    throw new JwtError('bad_key');
  }
}

export async function signEs256(key: CryptoKey, header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
  const h = base64url(utf8(JSON.stringify({ ...header, alg: 'ES256' })));
  const p = base64url(utf8(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`${h}.${p}`)));
  return `${h}.${p}.${base64url(sig)}`;
}
