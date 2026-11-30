import { toHex, type Random } from '../seams/random';

export const systemRandom: Random = {
  bytes(n) {
    const out = new Uint8Array(n);
    // getRandomValues is limited to 65,536 bytes a call
    for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
    return out;
  },
  hex(n) {
    return toHex(this.bytes(n));
  },
  int(maxExclusive) {
    if (!Number.isSafeInteger(maxExclusive) || maxExclusive < 1 || maxExclusive > 2 ** 32) {
      throw new RangeError('int: maxExclusive out of range');
    }
    // rejection sampling: no modulo bias
    const limit = 2 ** 32 - (2 ** 32 % maxExclusive);
    const buf = new Uint32Array(1);
    do crypto.getRandomValues(buf);
    while ((buf[0] as number) >= limit);
    return (buf[0] as number) % maxExclusive;
  },
};
