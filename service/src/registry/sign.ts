// The only reader of the registry signing secrets. Both protocols use the
// same Ed25519 key with distinct messages and signature envelopes.
import { concatBytes, fromBase64url, utf8 } from '../crypto/bytes';
import type { Env } from '../env';
import { base64, checkpointBody, decodeBase64, noteKeyId } from '../log/checkpoint';

const MAGIC = utf8('SSHSIG');
const ALGORITHM = utf8('ssh-ed25519');
const NAMESPACE = utf8('tomato-seeds-index-v1');
const HASH = utf8('sha512');

function uint32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

function field(value: Uint8Array): Uint8Array {
  return concatBytes(uint32(value.length), value);
}

interface Key {
  privateKey: CryptoKey;
  publicKey: Uint8Array;
}

async function importKey(secret: string | undefined): Promise<Key> {
  if (!secret || secret.length > 128) throw new Error('Registry signing key is missing or invalid.');
  try {
    const der = decodeBase64(secret);
    // WebCrypto derives the public key during PKCS8 import. Export a non-secret
    // copy of x, then keep only a non-extractable key for signing.
    const temporary = await crypto.subtle.importKey('pkcs8', der, 'Ed25519', true, ['sign']);
    const jwk = await crypto.subtle.exportKey('jwk', temporary);
    const x = jwk instanceof ArrayBuffer ? undefined : jwk.x;
    if (!x) throw new Error('Missing public key');
    const privateKey = await crypto.subtle.importKey('pkcs8', der, 'Ed25519', false, ['sign']);
    return { privateKey, publicKey: fromBase64url(x) };
  } catch {
    throw new Error('Registry signing key is invalid.');
  }
}

export interface RegistrySigner {
  signHead(head: Uint8Array): Promise<string>;
  signCheckpoint(origin: string, size: number, root: Uint8Array): Promise<string>;
}

export type SigningBindings = Pick<Env, 'INDEX_SIGNING_KEY' | 'INDEX_SIGNING_KEY_NEXT'>;

export async function registrySigner(env: SigningBindings): Promise<RegistrySigner> {
  const primary = await importKey(env.INDEX_SIGNING_KEY);
  const next = env.INDEX_SIGNING_KEY_NEXT === undefined ? null : await importKey(env.INDEX_SIGNING_KEY_NEXT);
  return {
    async signHead(head) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', head));
      const framing = concatBytes(field(NAMESPACE), field(new Uint8Array()), field(HASH));
      const message = concatBytes(MAGIC, framing, field(digest));
      const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', primary.privateKey, message));
      const publicBlob = concatBytes(field(ALGORITHM), field(primary.publicKey));
      const signatureBlob = concatBytes(field(ALGORITHM), field(signature));
      const encoded = base64(concatBytes(MAGIC, uint32(1), field(publicBlob), framing, field(signatureBlob)));
      return `-----BEGIN SSH SIGNATURE-----\n${encoded.match(/.{1,70}/g)!.join('\n')}\n-----END SSH SIGNATURE-----\n`;
    },
    async signCheckpoint(origin, size, root) {
      const body = checkpointBody(origin, size, root);
      const lines: string[] = [];
      for (const key of next ? [primary, next] : [primary]) {
        const id = await noteKeyId(origin, key.publicKey);
        const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', key.privateKey, utf8(body)));
        lines.push(`— ${origin} ${base64(concatBytes(id, signature))}\n`);
      }
      return body + '\n' + lines.join('');
    },
  };
}
