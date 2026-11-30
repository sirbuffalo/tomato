// A small, strict zlib/DEFLATE reader (RFC 1950, RFC 1951) for git packs. WHY OWN CODE (architecture 9.2): a pack gives no compressed length
// for an object, so the reader must know exactly how many input bytes a zlib stream used to find the next object; the platform's
// DecompressionStream cannot say, and it errors on bytes after the end. This reader also puts the OUTPUT CAP INSIDE the loop: the caller
// states the exact size the pack header declared, and the stream may not produce one byte more (a bomb stops there, not after memory is gone).
//
// The algorithm is the well-known one of zlib's `puff.c` (canonical Huffman decoding with count and symbol tables), written for a hostile
// input: every read is bounds-checked, every table is validated, nothing is allocated from a number in the input before it is checked.
// It runs over a Uint8Array already in memory (the response is read with a byte cap first), so it is synchronous.

export class InflateError extends Error {
  constructor(readonly code: 'truncated' | 'bad_zlib' | 'size_mismatch') {
    super(code);
    this.name = 'InflateError';
  }
}

const MAXBITS = 15;
const MAXLCODES = 286;
const MAXDCODES = 30;
const FIXLCODES = 288;

const LENS_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENS_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface Huffman {
  count: Uint16Array; // number of codes of each length
  symbol: Uint16Array; // symbols ordered by code
}

/** Builds the tables for code lengths `lengths[0..n)`. Returns null when the set is over-subscribed (invalid); an incomplete set is allowed. */
function construct(lengths: Uint8Array, n: number): { h: Huffman; left: number } | null {
  const count = new Uint16Array(MAXBITS + 1);
  const symbol = new Uint16Array(n);
  for (let s = 0; s < n; s++) count[lengths[s] as number]!++;
  let left = 1;
  for (let len = 1; len <= MAXBITS; len++) {
    left <<= 1;
    left -= count[len] as number;
    if (left < 0) return null;
  }
  const offs = new Uint16Array(MAXBITS + 2);
  for (let len = 1; len <= MAXBITS; len++) offs[len + 1] = (offs[len] as number) + (count[len] as number);
  for (let s = 0; s < n; s++) {
    const l = lengths[s] as number;
    if (l !== 0) symbol[offs[l]!++] = s;
  }
  return { h: { count, symbol }, left };
}

let fixedLit: Huffman | undefined;
let fixedDist: Huffman | undefined;
function fixedTables(): [Huffman, Huffman] {
  if (fixedLit === undefined || fixedDist === undefined) {
    const l = new Uint8Array(FIXLCODES);
    for (let s = 0; s < 144; s++) l[s] = 8;
    for (let s = 144; s < 256; s++) l[s] = 9;
    for (let s = 256; s < 280; s++) l[s] = 7;
    for (let s = 280; s < FIXLCODES; s++) l[s] = 8;
    fixedLit = (construct(l, FIXLCODES) as { h: Huffman }).h;
    const d = new Uint8Array(MAXDCODES).fill(5);
    fixedDist = (construct(d, MAXDCODES) as { h: Huffman }).h;
  }
  return [fixedLit, fixedDist];
}

export interface InflateResult {
  /** The bytes, or null when the stream was inflated in skip mode (counted and discarded, only a 32 KiB window kept). */
  output: Uint8Array | null;
  /** The index in the input just after the zlib stream (its Adler-32 included). */
  end: number;
}

const WINDOW = 32768;

/**
 * Inflates the zlib stream that starts at `input[start]` and must produce EXACTLY `size` bytes. `keep` false = skip mode: the bytes are
 * counted and dropped (a 32 KiB ring serves the back-references), for an object too big to keep; the stream is still walked to find its end.
 * Throws InflateError: truncated input, an invalid stream, or a stream that makes more or fewer than `size` bytes.
 */
export function inflateZlib(input: Uint8Array, start: number, size: number, keep: boolean): InflateResult {
  let pos = start;
  let bitBuf = 0;
  let bitCnt = 0;
  const out = keep ? new Uint8Array(size) : new Uint8Array(WINDOW);
  let total = 0;
  const mask = keep ? -1 : WINDOW - 1;

  const need = (n: number): number => {
    let v = bitBuf;
    while (bitCnt < n) {
      if (pos >= input.length) throw new InflateError('truncated');
      v |= (input[pos++] as number) << bitCnt;
      bitCnt += 8;
    }
    bitBuf = v >>> n;
    bitCnt -= n;
    return v & ((1 << n) - 1);
  };

  const decode = (h: Huffman): number => {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= MAXBITS; len++) {
      code |= need(1);
      const c = h.count[len] as number;
      if (code - c < first) return h.symbol[index + (code - first)] as number;
      index += c;
      first += c;
      first <<= 1;
      code <<= 1;
    }
    throw new InflateError('bad_zlib');
  };

  const put = (b: number): void => {
    if (total >= size) throw new InflateError('size_mismatch');
    out[keep ? total : total & mask] = b;
    total++;
  };

  // zlib header (RFC 1950): deflate, a window of at most 32 KiB, no preset dictionary, a valid check
  if (input.length - pos < 2) throw new InflateError('truncated');
  const cmf = input[pos] as number;
  const flg = input[pos + 1] as number;
  pos += 2;
  if ((cmf & 15) !== 8 || cmf >> 4 > 7 || ((cmf << 8) | flg) % 31 !== 0 || (flg & 32) !== 0) throw new InflateError('bad_zlib');

  let last = 0;
  do {
    last = need(1);
    const type = need(2);
    if (type === 0) {
      bitBuf = 0;
      bitCnt = 0;
      if (pos + 4 > input.length) throw new InflateError('truncated');
      const len = (input[pos] as number) | ((input[pos + 1] as number) << 8);
      const nlen = (input[pos + 2] as number) | ((input[pos + 3] as number) << 8);
      pos += 4;
      if (len !== (~nlen & 0xffff)) throw new InflateError('bad_zlib');
      if (pos + len > input.length) throw new InflateError('truncated');
      if (total + len > size) throw new InflateError('size_mismatch');
      for (let i = 0; i < len; i++) {
        out[keep ? total : total & mask] = input[pos + i] as number;
        total++;
      }
      pos += len;
    } else if (type === 1 || type === 2) {
      let lit: Huffman;
      let dist: Huffman;
      if (type === 1) {
        [lit, dist] = fixedTables();
      } else {
        const nlen = need(5) + 257;
        const ndist = need(5) + 1;
        const ncode = need(4) + 4;
        if (nlen > MAXLCODES || ndist > MAXDCODES) throw new InflateError('bad_zlib');
        const lengths = new Uint8Array(MAXLCODES + MAXDCODES);
        for (let i = 0; i < ncode; i++) lengths[CL_ORDER[i] as number] = need(3);
        const cl = construct(lengths.subarray(0, 19), 19);
        if (cl === null || cl.left !== 0) throw new InflateError('bad_zlib');
        lengths.fill(0);
        let idx = 0;
        while (idx < nlen + ndist) {
          const sym = decode(cl.h);
          if (sym < 16) {
            lengths[idx++] = sym;
          } else {
            let prev = 0;
            let rep: number;
            if (sym === 16) {
              if (idx === 0) throw new InflateError('bad_zlib');
              prev = lengths[idx - 1] as number;
              rep = 3 + need(2);
            } else if (sym === 17) rep = 3 + need(3);
            else rep = 11 + need(7);
            if (idx + rep > nlen + ndist) throw new InflateError('bad_zlib');
            while (rep--) lengths[idx++] = prev;
          }
        }
        if ((lengths[256] as number) === 0) throw new InflateError('bad_zlib');
        const l = construct(lengths.subarray(0, nlen), nlen);
        if (l === null || (l.left > 0 && nlen - (l.h.count[0] as number) > 1)) throw new InflateError('bad_zlib');
        const d = construct(lengths.subarray(nlen, nlen + ndist), ndist);
        if (d === null || (d.left > 0 && ndist - (d.h.count[0] as number) > 1)) throw new InflateError('bad_zlib');
        lit = l.h;
        dist = d.h;
      }
      for (;;) {
        const sym = decode(lit);
        if (sym < 256) {
          put(sym);
        } else if (sym === 256) {
          break;
        } else {
          const li = sym - 257;
          if (li >= 29) throw new InflateError('bad_zlib');
          const len = (LENS_BASE[li] as number) + need(LENS_EXTRA[li] as number);
          const ds = decode(dist);
          if (ds >= MAXDCODES) throw new InflateError('bad_zlib');
          const d = (DIST_BASE[ds] as number) + need(DIST_EXTRA[ds] as number);
          if (d > total || d > WINDOW) throw new InflateError('bad_zlib');
          if (total + len > size) throw new InflateError('size_mismatch');
          for (let i = 0; i < len; i++) {
            out[keep ? total : total & mask] = out[keep ? total - d : (total - d) & mask] as number;
            total++;
          }
        }
      }
    } else {
      throw new InflateError('bad_zlib');
    }
  } while (last === 0);

  if (total !== size) throw new InflateError('size_mismatch');
  // the Adler-32 of the output, big-endian, after the stream's last (partial) byte
  if (pos + 4 > input.length) throw new InflateError('truncated');
  if (keep) {
    let a = 1;
    let b = 0;
    for (let i = 0; i < size; ) {
      const stop = Math.min(size, i + 5552);
      for (; i < stop; i++) {
        a += out[i] as number;
        b += a;
      }
      a %= 65521;
      b %= 65521;
    }
    const want = (((input[pos] as number) << 24) | ((input[pos + 1] as number) << 16) | ((input[pos + 2] as number) << 8) | (input[pos + 3] as number)) >>> 0;
    if (((b << 16) | a) >>> 0 !== want) throw new InflateError('bad_zlib');
  }
  pos += 4;
  return { output: keep ? out : null, end: pos };
}
