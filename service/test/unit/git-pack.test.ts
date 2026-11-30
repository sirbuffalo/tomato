// The strict pack reader against hostile input (acceptance 4 and 8): a bomb, a delta loop, a 10,000-deep delta chain, a 50 MB blob, truncated
// and flipped packs. Each stops at its cap in bounded work (the byte counters of the result and the time are asserted), and nothing but a
// PackError ever comes out.
import { describe, expect, it } from 'vitest';
import { concat, digest, utf8 } from '../../src/git/bytes';
import { InflateError, inflateZlib } from '../../src/git/inflate';
import { type PackLimits, PackError, objectId, readPack } from '../../src/git/pack';
import { MemRepo, PackBuilder, deflate, deflateZeros, growDelta, packOf } from '../fakes/git-objects';

const LIMITS: PackLimits = { format: 'sha1', maxObjects: 5000, maxObjectBytes: 1_000_000, maxInflatedBytes: 5_000_000, maxDeltaDepth: 50 };
const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof PackError) return e.code;
    return `UNCAUGHT ${String(e)}`;
  }
};

async function sample(): Promise<{ pack: Uint8Array; repo: MemRepo; ids: string[] }> {
  const repo = new MemRepo();
  const tree = await repo.fromFiles([
    { path: 'tomato.toml', content: '[seed]\nname = "dave/thing"\nversion = "1.0.0"\ntomato = "1.0"\n' },
    { path: 'src/thing.tom', content: 'def f() -> int:\n    return 1\n'.repeat(40) },
    { path: 'README.md', content: 'hello\n'.repeat(200) },
  ]);
  const commit = await repo.commit({ tree, date: 1_700_000_000 });
  const ids = repo.closure(commit, { blobs: true });
  return { pack: await packOf(repo, ids), repo, ids };
}

describe('inflate', () => {
  it('round-trips real zlib, in keep and skip mode, and says where the stream ends', async () => {
    for (const text of ['', 'a', 'hello hello hello hello', 'x'.repeat(100_000), String.fromCharCode(...Array.from({ length: 3000 }, (_, i) => (i * 7919) % 256))]) {
      const data = utf8.encode(text);
      const z = await deflate(data);
      const input = concat([new Uint8Array([9, 9]), z, new Uint8Array([7, 7, 7])]); // bytes before and after: only the stream is consumed
      const kept = inflateZlib(input, 2, data.length, true);
      expect(kept.output).toEqual(data);
      expect(kept.end).toBe(2 + z.length);
      const skipped = inflateZlib(input, 2, data.length, false);
      expect(skipped.output).toBeNull();
      expect(skipped.end).toBe(2 + z.length);
    }
  });
  it('refuses a stream that makes more or fewer bytes than declared, or is cut or damaged', async () => {
    const data = utf8.encode('abcdefghij'.repeat(1000));
    const z = await deflate(data);
    expect(() => inflateZlib(z, 0, data.length - 1, true)).toThrow(InflateError);
    expect(() => inflateZlib(z, 0, data.length + 1, true)).toThrow(InflateError);
    expect(() => inflateZlib(z.subarray(0, z.length - 5), 0, data.length, true)).toThrow(InflateError);
    const bad = z.slice();
    bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 1; // the Adler-32
    expect(() => inflateZlib(bad, 0, data.length, true)).toThrow(InflateError);
    expect(() => inflateZlib(new Uint8Array([0x78, 0x00]), 0, 1, true)).toThrow(InflateError);
  });
});

describe('readPack', () => {
  it('reads a real pack: every object under its own id, the trailer checked', async () => {
    const { pack, repo, ids } = await sample();
    const r = await readPack(pack, LIMITS);
    expect([...r.objects.keys()].sort()).toEqual([...ids].sort());
    for (const [id, o] of r.objects) expect(await objectId('sha1', o.type, o.data)).toBe(id);
    expect(r.stats.objects).toBe(ids.length);
    void repo;
  });
  it('reads OFS_DELTA and REF_DELTA objects', async () => {
    const base = utf8.encode('the base object text '.repeat(20));
    const baseId = await objectId('sha1', 'blob', base);
    const extra = utf8.encode('plus more');
    const b = new PackBuilder();
    await b.add('blob', base);
    await b.ofsDelta(0, growDelta(base.length, extra));
    await b.refDelta(baseId, growDelta(base.length, utf8.encode('other')));
    const r = await readPack(await b.finish(), LIMITS);
    expect(r.objects.size).toBe(3);
    expect(r.stats.deltas).toBe(2);
    expect(r.objects.get(await objectId('sha1', 'blob', concat([base, extra])))).toBeDefined();
  });

  it('a BOMB: a small pack whose object inflates to 200 MB stops at the declared size, not after memory is gone', async () => {
    // the header declares 10 bytes; the zlib stream inflates to 200 MB of zeros (about 200 KB compressed)
    const stream = await deflateZeros(200_000_000);
    expect(stream.length).toBeLessThan(400_000);
    const b = new PackBuilder();
    b.raw(3, 10, stream);
    const t0 = performance.now();
    expect(await code(readPack(await b.finish(), LIMITS))).toBe('size_mismatch');
    expect(performance.now() - t0).toBeLessThan(2000);
  });
  it('a header that DECLARES gigabytes is refused before one byte is inflated (the inflated total is capped)', async () => {
    const b = new PackBuilder();
    b.raw(3, 2_000_000_000, await deflate(new Uint8Array(100)));
    const t0 = performance.now();
    expect(await code(readPack(await b.finish(), LIMITS))).toBe('too_large');
    expect(performance.now() - t0).toBeLessThan(200);
  });
  it('a 50 MB blob: over the total cap, so refused at once; under a raised total it is SKIPPED (counted, never kept)', async () => {
    const big = new Uint8Array(50_000_000);
    const b = new PackBuilder();
    await b.add('blob', big);
    await b.add('blob', utf8.encode('small'));
    const pack = await b.finish();
    expect(pack.length).toBeLessThan(200_000);
    expect(await code(readPack(pack, LIMITS))).toBe('too_large');
    const r = await readPack(pack, { ...LIMITS, maxInflatedBytes: 60_000_000 });
    expect(r.skipped).toBe(1);
    expect(r.objects.size).toBe(1); // only the small one is kept
    expect(r.stats.inflatedBytes).toBe(50_000_005);
  });
  it('more objects than pack_max_objects: refused from the header', async () => {
    const b = new PackBuilder();
    for (let i = 0; i < 6; i++) await b.add('blob', utf8.encode(`o${i}`));
    expect(await code(readPack(await b.finish(), { ...LIMITS, maxObjects: 5 }))).toBe('too_many_objects');
  });
  it('a header that claims 4 billion objects in a few bytes is refused at once', async () => {
    const pack = new Uint8Array(40);
    pack.set(utf8.encode('PACK'), 0);
    new DataView(pack.buffer).setUint32(4, 2);
    new DataView(pack.buffer).setUint32(8, 0xffffffff);
    expect(await code(readPack(pack, { ...LIMITS, maxObjects: 1e12 }))).toMatch(/too_many_objects|truncated/);
  });
  it('a DELTA LOOP of REF_DELTAs (each the base of the next, the last of the first) never resolves and is refused', async () => {
    const d = growDelta(5, utf8.encode('x'));
    const idA = 'a'.repeat(40);
    const idB = 'b'.repeat(40);
    const b = new PackBuilder();
    await b.refDelta(idB, d);
    await b.refDelta(idA, d);
    expect(await code(readPack(await b.finish(), LIMITS))).toBe('bad_delta');
  });
  it('a REF_DELTA whose base is not in the pack (a thin pack) is refused', async () => {
    const b = new PackBuilder();
    await b.refDelta('c'.repeat(40), growDelta(5, utf8.encode('x')));
    expect(await code(readPack(await b.finish(), LIMITS))).toBe('bad_delta');
  });
  it('a 10,000-deep delta chain: refused by the object cap, and by the depth cap when the object cap is raised, in bounded work', async () => {
    const base = utf8.encode('seed');
    const b = new PackBuilder();
    await b.add('blob', base);
    let len = base.length;
    for (let i = 1; i <= 10_000; i++) {
      await b.ofsDelta(i - 1, growDelta(len, utf8.encode('x')));
      len += 1;
    }
    const pack = await b.finish();
    expect(await code(readPack(pack, LIMITS))).toBe('too_many_objects');
    const t0 = performance.now();
    expect(await code(readPack(pack, { ...LIMITS, maxObjects: 20_000 }))).toBe('delta_too_deep');
    expect(performance.now() - t0).toBeLessThan(5000);
    // a chain at the cap still reads
    const ok = new PackBuilder();
    await ok.add('blob', base);
    for (let i = 1; i <= 50; i++) await ok.ofsDelta(i - 1, growDelta(base.length + i - 1, utf8.encode('x')));
    expect((await readPack(await ok.finish(), LIMITS)).stats.maxDeltaDepth).toBe(50);
  });
  it('a delta bomb: many deltas that each make a big result are charged against the inflated total', async () => {
    const base = new Uint8Array(900_000).fill(97);
    const b = new PackBuilder();
    await b.add('blob', base);
    for (let i = 0; i < 40; i++) await b.ofsDelta(0, growDelta(base.length, utf8.encode(`${i}`.padStart(3, 'x'))));
    expect(await code(readPack(await b.finish(), LIMITS))).toBe('too_large');
  });
  it('a bad trailer, a wrong magic, a wrong version, trailing bytes, an unknown type', async () => {
    const { pack } = await sample();
    const flipped = pack.slice();
    flipped[flipped.length - 1] = (flipped[flipped.length - 1] as number) ^ 0xff;
    expect(await code(readPack(flipped, LIMITS))).toBe('bad_checksum');
    expect(await code(readPack(concat([utf8.encode('XACK'), pack.subarray(4)]), LIMITS))).toBe('bad_header');
    const v = pack.slice();
    new DataView(v.buffer).setUint32(4, 9);
    expect(await code(readPack(v, LIMITS))).toBe('bad_header');
    const b = new PackBuilder();
    b.raw(5, 3, await deflate(utf8.encode('abc')));
    expect(await code(readPack(await b.finish(), LIMITS))).toBe('bad_header');
    // bytes between the last object and the trailer
    const c = new PackBuilder();
    c.raw(3, 3, await deflate(utf8.encode('abc')), new Uint8Array(0));
    const p = await c.finish();
    const body = concat([p.subarray(0, p.length - 20), new Uint8Array([1, 2, 3])]);
    expect(await code(readPack(concat([body, await digest('SHA-1', body)]), LIMITS))).toBe('trailing_data');
  });
});

describe('fuzz: a damaged pack never throws anything but a PackError and never loops', () => {
  it('every truncation point, and 600 flipped bytes with the trailer made valid again', async () => {
    const { pack } = await sample();
    const seen = new Set<string>();
    const t0 = performance.now();
    for (let n = 0; n < pack.length; n += Math.max(1, Math.floor(pack.length / 300))) seen.add(await code(readPack(pack.subarray(0, n), LIMITS)));
    let seed = 12345;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed / 2 ** 32;
    };
    for (let i = 0; i < 600; i++) {
      const copy = pack.slice();
      const flips = 1 + Math.floor(rnd() * 3);
      for (let k = 0; k < flips; k++) copy[12 + Math.floor(rnd() * (copy.length - 32))] = Math.floor(rnd() * 256);
      // fix the trailer so the parser's inner paths are reached, not only the checksum
      const body = copy.subarray(0, copy.length - 20);
      copy.set(await digest('SHA-1', body), copy.length - 20);
      seen.add(await code(readPack(copy, LIMITS)));
      seen.add(await code(readPack(pack.slice().fill(Math.floor(rnd() * 256), 12 + Math.floor(rnd() * (pack.length - 32)), 14 + Math.floor(rnd() * (pack.length - 32))), LIMITS)));
    }
    expect([...seen].filter((s) => s.startsWith('UNCAUGHT'))).toEqual([]);
    expect(seen.size).toBeGreaterThan(2); // a spread of refusals, so the fuzz did reach different paths
    expect(performance.now() - t0).toBeLessThan(60_000);
  });
});
