// Randomness is an interface, so ids, salts and tokens are deterministic in tests.
// Only the system implementation (src/adapters/system-random.ts) may touch crypto.

export interface Random {
  /** `n` random bytes. */
  bytes(n: number): Uint8Array;
  /** A random string of `n` bytes in lowercase hex (2n characters). */
  hex(n: number): string;
  /** An integer in [0, maxExclusive). */
  int(maxExclusive: number): number;
}

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}
