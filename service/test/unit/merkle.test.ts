import { describe, expect, it } from 'vitest';
import { concatBytes, hex, utf8 } from '../../src/crypto/bytes';
import { sha256 } from '../../src/crypto/hash';
import { consistencyProof, decodeHash, emptyRoot, hashLeaf, hashNode, inclusionProof, verifyConsistency, verifyInclusion } from '../../src/log/merkle';
import { tilePath, tiledTree, writeTiles } from '../../src/log/tiles';
import vectors from '../vectors/rfc6962.json';

const empty = { size: 0, root: emptyRoot };
const bytes = (value: string): Uint8Array => Uint8Array.from(value.match(/../g) ?? [], (byte) => parseInt(byte, 16));
async function* stream(leaves: readonly Uint8Array[]): AsyncGenerator<Uint8Array> { yield* leaves; }
const flip = (hash: Uint8Array): Uint8Array => Uint8Array.from(hash, (byte, i) => i === 0 ? byte ^ 1 : byte);

async function build(leaves: Uint8Array[]) {
  const objects = new Map<string, Uint8Array>();
  const write = async (path: string, data: Uint8Array): Promise<void> => { objects.set(path, data); };
  const log = await writeTiles(stream(leaves), empty, write);
  return { log, write, objects, tree: tiledTree(async (path) => objects.get(path) ?? null, log.size) };
}

describe('RFC 6962 Merkle proofs', () => {
  it('matches the published roots and reference proof paths', async () => {
    const leaves = vectors.leaves.map(bytes);
    const { tree } = await build(leaves);
    for (const [size, root] of vectors.roots.entries()) expect(hex(await tree(0, size))).toBe(root);
    for (const { size, index, path } of vectors.inclusion) {
      expect((await inclusionProof(tree, size, index)).map(hex)).toEqual(path);
      expect(await verifyInclusion(await hashLeaf(leaves[index]!), size, index, decodeHash(vectors.roots[size]!), path.map(bytes))).toBe(true);
    }
    for (const { old, new: size, path } of vectors.consistency) {
      expect((await consistencyProof(tree, old, size)).map(hex)).toEqual(path);
      expect(await verifyConsistency(old, size, decodeHash(vectors.roots[old]!), decodeHash(vectors.roots[size]!), path.map(bytes))).toBe(true);
    }
  });

  it('agrees with an independent recursive model for every proof through size 130', async () => {
    const leaves = Array.from({ length: 130 }, (_, n) => utf8(String(n)));
    const { tree } = await build(leaves);
    // The model does not share the production split, tiles, prefix hashes or proof code.
    const halves = <T>(values: T[]): [T[], T[]] => {
      let n = 1;
      while (n * 2 < values.length) n *= 2;
      return [values.slice(0, n), values.slice(n)];
    };
    const computed = new Map<string, Promise<Uint8Array>>();
    function root(values: Uint8Array[]): Promise<Uint8Array> {
      const key = values.map(hex).join(',');
      let found = computed.get(key);
      if (!found) {
        found = (async () => {
          if (values.length === 0) return sha256(new Uint8Array());
          if (values.length === 1) return sha256(concatBytes(Uint8Array.of(0), values[0]!));
          const [left, right] = halves(values);
          return sha256(concatBytes(Uint8Array.of(1), await root(left), await root(right)));
        })();
        computed.set(key, found);
      }
      return found;
    }
    async function audit(values: Uint8Array[], index: number): Promise<Uint8Array[]> {
      if (values.length === 1) return [];
      const [left, right] = halves(values);
      return index < left.length
        ? [...await audit(left, index), await root(right)]
        : [...await audit(right, index - left.length), await root(left)];
    }
    async function consistency(values: Uint8Array[], size: number, known: boolean): Promise<Uint8Array[]> {
      if (size === 0) return [];
      if (size === values.length) return known ? [] : [await root(values)];
      const [left, right] = halves(values);
      return size <= left.length
        ? [...await consistency(left, size, known), await root(right)]
        : [...await consistency(right, size - left.length, false), await root(left)];
    }
    const roots = await Promise.all(Array.from({ length: 131 }, (_, n) => root(leaves.slice(0, n))));
    for (let n = 0; n <= 130; n++) {
      const slice = leaves.slice(0, n);
      const expected = roots[n]!;
      expect(hex(await tree(0, n))).toBe(hex(expected));
      for (let i = 0; i < n; i++) {
        const path = await inclusionProof(tree, n, i);
        expect(path.map(hex)).toEqual((await audit(slice, i)).map(hex));
        expect(await verifyInclusion(await root([leaves[i]!]), n, i, expected, path)).toBe(true);
      }
      for (let m = 0; m <= n; m++) {
        const path = await consistencyProof(tree, m, n);
        expect(path.map(hex)).toEqual((await consistency(slice, m, true)).map(hex));
        expect(await verifyConsistency(m, n, roots[m]!, expected, path)).toBe(true);
      }
    }
  }, 120_000);

  it('rejects mutated proofs, roots and index bounds and separates hash domains', async () => {
    const leaves = vectors.leaves.map(bytes);
    const { tree } = await build(leaves);
    const a = await hashLeaf(leaves[3]!);
    const b = await hashLeaf(leaves[4]!);
    expect(hex(await hashLeaf(concatBytes(Uint8Array.of(1), a, b)))).not.toBe(hex(await hashNode(a, b)));
    const root = await tree(0, 7);
    const path = await inclusionProof(tree, 7, 3);
    for (const bad of [[flip(path[0]!), ...path.slice(1)], path.slice(1), [...path, a]]) {
      expect(await verifyInclusion(a, 7, 3, root, bad)).toBe(false);
    }
    expect(await verifyInclusion(a, 7, 4, root, path)).toBe(false);
    expect(await verifyInclusion(a, 3, 3, root, path)).toBe(false);
    const old = await tree(0, 3);
    const proof = await consistencyProof(tree, 3, 7);
    for (const bad of [[flip(proof[0]!), ...proof.slice(1)], proof.slice(1), [...proof, a]]) {
      expect(await verifyConsistency(3, 7, old, root, bad)).toBe(false);
    }
    expect(await verifyConsistency(4, 7, old, root, proof)).toBe(false);
    expect(await verifyConsistency(7, 3, old, root, proof)).toBe(false);
  });

  it('keeps partial tiles and detects a rewritten, forked or shortened prefix', async () => {
    const leaves = Array.from({ length: 300 }, (_, i) => utf8(String(i)));
    const old = await build(leaves.slice(0, 100));
    const before = old.objects.get(tilePath(0, 0, 100));
    const after = await writeTiles(stream(leaves), old.log, old.write);
    expect(after).toEqual((await build(leaves)).log);
    expect(old.objects.get(tilePath(0, 0, 100))).toBe(before);
    expect(old.objects.get(tilePath(0, 0, 256))?.length).toBe(8192);
    for (const size of [99, 100, 120]) {
      const fork = leaves.slice(0, size);
      fork[60] = utf8('rewritten');
      await expect(writeTiles(stream(fork), old.log, old.write)).rejects.toThrow(/shorter|prefix/);
      const changed = await build(fork);
      if (size >= 100) {
        const proof = await consistencyProof(changed.tree, 100, size);
        expect(await verifyConsistency(100, size, decodeHash(old.log.root), decodeHash(changed.log.root), proof)).toBe(false);
      }
    }
  });
});
