import { toHex, type Random } from '../../src/seams/random';

/** A deterministic generator (xorshift32 from a seed): the same seed gives the same bytes. NOT secure; tests only. */
export class FakeRandom implements Random {
  private state: number;
  constructor(seed = 1) {
    this.state = seed >>> 0 || 1;
  }
  private next(): number {
    let x = this.state;
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    this.state = x;
    return x;
  }
  bytes(n: number): Uint8Array {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = this.next() & 0xff;
    return out;
  }
  hex(n: number): string {
    return toHex(this.bytes(n));
  }
  int(maxExclusive: number): number {
    return this.next() % maxExclusive;
  }
}
