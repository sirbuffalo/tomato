// Sealing (architecture 5 `outbox_mail`, 10.3 the `__Host-oauth` and `__Host-pending` cookies): AES-256-GCM under a SUBKEY of the Worker
// secret SEAL_KEY, one subkey per purpose (HKDF info = the purpose), so a value sealed for one use can never be opened as another.
// The output is `s1.` + base64url(iv || ciphertext || tag). `aad` binds a sealed value to its context (a cookie name, a token's hash).
// Randomness (the IV) comes from the Random seam. A value that does not open (another key, edited, another purpose or context) is `null`.
import type { Random } from '../seams/random';
import { base64url, concatBytes, fromBase64url, fromUtf8, utf8 } from './bytes';
import { hkdf, secretBytes } from './hash';

export type SealPurpose = 'outbox' | 'oauth_state' | 'oauth_result' | 'pending_identity' | 'link_payload' | 'email_change' | 'reviewer_recovery';

const SALT = 'tomato-seeds-seal-v1';
const PREFIX = 's1.';

export class Sealer {
  private readonly keys = new Map<SealPurpose, Promise<CryptoKey>>();
  private constructor(
    private readonly secret: Uint8Array,
    private readonly random: Random,
  ) {}

  /** A sealer, or null when SEAL_KEY is missing or too short (callers fail closed). */
  static from(sealKey: string | undefined, random: Random): Sealer | null {
    const s = secretBytes(sealKey);
    return s === null ? null : new Sealer(s, random);
  }

  private key(purpose: SealPurpose): Promise<CryptoKey> {
    let k = this.keys.get(purpose);
    if (k === undefined) {
      k = hkdf(this.secret, SALT, purpose).then((raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']));
      this.keys.set(purpose, k);
    }
    return k;
  }

  async seal(purpose: SealPurpose, value: unknown, aad = ''): Promise<string> {
    const iv = this.random.bytes(12);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(`${purpose}\n${aad}`) }, await this.key(purpose), utf8(JSON.stringify(value))),
    );
    return PREFIX + base64url(concatBytes(iv, ct));
  }

  async open<T = unknown>(purpose: SealPurpose, sealed: string, aad = ''): Promise<T | null> {
    if (!sealed.startsWith(PREFIX) || sealed.length > 32_768) return null;
    try {
      const raw = fromBase64url(sealed.slice(PREFIX.length));
      if (raw.length < 12 + 16) return null;
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: raw.subarray(0, 12), additionalData: utf8(`${purpose}\n${aad}`) },
        await this.key(purpose),
        raw.subarray(12),
      );
      return JSON.parse(fromUtf8(new Uint8Array(pt))) as T;
    } catch {
      return null;
    }
  }
}
