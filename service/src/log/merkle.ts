// RFC 6962 §2.1 proof construction. RFC 9162 §2.1.3.2 and §2.1.4.2 verify
// independently using the index and size, not the prover's recursive splitting.
import { concatBytes, hex } from '../crypto/bytes';
import { constantTimeEqual, sha256 } from '../crypto/hash';

export type Hash = Uint8Array;
export type Subtree = (start: number, size: number) => Promise<Hash>;

export const emptyRoot = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const hashLeaf = (leaf: Uint8Array): Promise<Hash> => sha256(concatBytes(Uint8Array.of(0), leaf));
export const hashNode = (left: Hash, right: Hash): Promise<Hash> => sha256(concatBytes(Uint8Array.of(1), left, right));

export function decodeHash(value: string): Hash {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error('Malformed SHA-256 hash.');
  return Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));
}

function split(size: number): number {
  const power = 2 ** Math.floor(Math.log2(size));
  return power < size ? power : power / 2;
}

const isPerfect = (size: number): boolean => 2 ** Math.floor(Math.log2(size)) === size;
const sizeValid = (size: number): boolean => Number.isSafeInteger(size) && size >= 0;
const equal = (a: Hash, b: Hash): boolean => constantTimeEqual(hex(a), hex(b));

export function subtreeFromPerfect(perfect: Subtree): Subtree {
  async function subtree(start: number, size: number): Promise<Hash> {
    if (size === 0) return decodeHash(emptyRoot);
    if (isPerfect(size)) return perfect(start, size);
    const left = split(size);
    return hashNode(await subtree(start, left), await subtree(start + left, size - left));
  }
  return subtree;
}

export async function inclusionProof(tree: Subtree, size: number, index: number): Promise<Hash[]> {
  if (!sizeValid(size) || !sizeValid(index) || index >= size) throw new RangeError('Invalid inclusion proof range.');
  async function path(start: number, count: number, at: number): Promise<Hash[]> {
    if (count === 1) return [];
    const left = split(count);
    if (at < left) return [...await path(start, left, at), await tree(start + left, count - left)];
    return [...await path(start + left, count - left, at - left), await tree(start, left)];
  }
  return path(0, size, index);
}

export async function consistencyProof(tree: Subtree, oldSize: number, newSize: number): Promise<Hash[]> {
  if (!sizeValid(oldSize) || !sizeValid(newSize) || oldSize > newSize) throw new RangeError('Invalid consistency proof range.');
  async function path(start: number, before: number, after: number, known: boolean): Promise<Hash[]> {
    if (before === after) return known ? [] : [await tree(start, after)];
    const left = split(after);
    if (before <= left) return [...await path(start, before, left, known), await tree(start + left, after - left)];
    return [...await path(start + left, before - left, after - left, false), await tree(start, left)];
  }
  return oldSize === 0 ? [] : path(0, oldSize, newSize, true);
}

export async function verifyInclusion(leaf: Hash, size: number, index: number, root: Hash, proof: readonly Hash[]): Promise<boolean> {
  if (!sizeValid(size) || !sizeValid(index) || index >= size || leaf.length !== 32 || root.length !== 32) return false;
  let first = index;
  let last = size - 1;
  let result = leaf;
  for (const hash of proof) {
    if (last === 0 || hash.length !== 32) return false;
    if (first % 2 === 1 || first === last) {
      result = await hashNode(hash, result);
      while (first !== 0 && first % 2 === 0) {
        first = Math.floor(first / 2);
        last = Math.floor(last / 2);
      }
    } else {
      result = await hashNode(result, hash);
    }
    first = Math.floor(first / 2);
    last = Math.floor(last / 2);
  }
  return last === 0 && equal(result, root);
}

export async function verifyConsistency(oldSize: number, newSize: number, oldRoot: Hash, newRoot: Hash, proof: readonly Hash[]): Promise<boolean> {
  if (!sizeValid(oldSize) || !sizeValid(newSize) || oldSize > newSize || oldRoot.length !== 32 || newRoot.length !== 32) return false;
  if (oldSize === newSize) return proof.length === 0 && equal(oldRoot, newRoot) && (oldSize !== 0 || hex(oldRoot) === emptyRoot);
  if (oldSize === 0) return proof.length === 0 && hex(oldRoot) === emptyRoot;
  let first = oldSize - 1;
  let last = newSize - 1;
  const chain = isPerfect(oldSize) ? [oldRoot, ...proof] : proof;
  let before = chain[0];
  if (!before || before.length !== 32) return false;
  let after = before;
  while (first % 2 === 1) {
    first = Math.floor(first / 2);
    last = Math.floor(last / 2);
  }
  for (const hash of chain.slice(1)) {
    if (last === 0 || hash.length !== 32) return false;
    if (first % 2 === 1 || first === last) {
      before = await hashNode(hash, before);
      after = await hashNode(hash, after);
      while (first !== 0 && first % 2 === 0) {
        first = Math.floor(first / 2);
        last = Math.floor(last / 2);
      }
    } else {
      after = await hashNode(after, hash);
    }
    first = Math.floor(first / 2);
    last = Math.floor(last / 2);
  }
  return last === 0 && equal(before, oldRoot) && equal(after, newRoot);
}
