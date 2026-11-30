import { utf8 } from '../../crypto/bytes';

/** Standard base64 (with padding) of a string, for HTTP Basic credentials. */
export function base64(s: string): string {
  const b = utf8(s);
  let bin = '';
  for (const x of b) bin += String.fromCharCode(x);
  return btoa(bin);
}
