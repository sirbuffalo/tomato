import { concatBytes, fromBase64, utf8 } from '../crypto/bytes';
import { sha256 } from '../crypto/hash';

export const LOG_ORIGIN = 'seeds.tomatolang.com/log';

export function base64(bytes: Uint8Array): string {
  // Callers encode keys, signatures and hashes only.
  return btoa(String.fromCharCode(...bytes));
}

export function decodeBase64(value: string): Uint8Array {
  const bytes = fromBase64(value);
  if (base64(bytes) !== value) throw new Error('Noncanonical base64.');
  return bytes;
}

export function checkpointBody(origin: string, size: number, root: Uint8Array): string {
  return `${origin}\n${size}\n${base64(root)}\n`;
}

export async function noteKeyId(name: string, publicKey: Uint8Array): Promise<Uint8Array> {
  return (await sha256(concatBytes(utf8(name + '\n'), Uint8Array.of(1), publicKey))).slice(0, 4);
}
