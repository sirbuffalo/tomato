// C2SP tlog-tiles v1.0.0. A tile is 256 hashes at one level. Only full
// tiles contribute a hash to the next level.
import { concatBytes, hex } from '../crypto/bytes';
import { constantTimeEqual } from '../crypto/hash';
import { type Hash, type Subtree, decodeHash, emptyRoot, hashLeaf, hashNode, subtreeFromPerfect } from './merkle';

export const TILE_WIDTH = 256;
export const LEAF_BYTES = 512;

export function tilePath(level: number | 'entries', number: number, width: number): string {
  const digits = String(number).padStart(Math.ceil(String(number).length / 3) * 3, '0');
  const groups = digits.match(/.{3}/g)!;
  const index = groups.map((group, i) => i === groups.length - 1 ? group : 'x' + group).join('/');
  return `log/tile/${level}/${index}${width === TILE_WIDTH ? '' : `.p/${width}`}`;
}

export function encodeBundle(entries: readonly Uint8Array[]): Uint8Array {
  return concatBytes(...entries.flatMap((leaf) => {
    if (leaf.length > LEAF_BYTES) throw new Error('Oversized log leaf.');
    return [Uint8Array.of(leaf.length >>> 8, leaf.length & 255), leaf];
  }));
}

export function decodeBundle(bytes: Uint8Array, width: number): Uint8Array[] {
  if (bytes.length > width * (LEAF_BYTES + 2)) throw new Error('Oversized entry bundle.');
  const entries: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.length && entries.length < width) {
    if (offset + 2 > bytes.length) throw new Error('Truncated entry bundle.');
    const length = bytes[offset]! * 256 + bytes[offset + 1]!;
    offset += 2;
    if (length > LEAF_BYTES || offset + length > bytes.length) throw new Error('Invalid entry length.');
    entries.push(bytes.slice(offset, offset + length));
    offset += length;
  }
  if (entries.length !== width || offset !== bytes.length) throw new Error('Wrong entry bundle width.');
  return entries;
}

export type ReadTile = (path: string) => Promise<Uint8Array | null>;
type WriteTile = (path: string, bytes: Uint8Array) => Promise<void>;

async function foldPerfect(bytes: Uint8Array, offset: number, count: number): Promise<Hash> {
  if (count === 1) return bytes.slice(offset, offset + 32);
  const left = await foldPerfect(bytes, offset, count / 2);
  const right = await foldPerfect(bytes, offset + count * 16, count / 2);
  return hashNode(left, right);
}

/** Locate an aligned subtree in the highest tile level that can represent it. */
export function tiledTree(read: ReadTile, publishedSize: number): Subtree {
  const tiles = new Map<string, Promise<Uint8Array>>();
  const subtrees = new Map<string, Promise<Hash>>();
  async function load(start: number, size: number): Promise<Hash> {
    const level = Math.floor(Math.log2(size) / 8);
    const unit = TILE_WIDTH ** level;
    const at = start / unit;
    const number = Math.floor(at / TILE_WIDTH);
    const width = Math.min(TILE_WIDTH, Math.floor(publishedSize / unit) - number * TILE_WIDTH);
    if (width <= 0 || at % TILE_WIDTH + size / unit > width) throw new Error('Subtree is outside the log.');
    const path = tilePath(level, number, width);
    let tile = tiles.get(path);
    if (!tile) {
      tile = read(path).then((bytes) => {
        if (!bytes || bytes.length !== width * 32) throw new Error('Missing or invalid hash tile.');
        return bytes;
      });
      tiles.set(path, tile);
    }
    return foldPerfect(await tile, (at % TILE_WIDTH) * 32, size / unit);
  }
  return subtreeFromPerfect((start, size) => {
    const key = `${start}:${size}`;
    let found = subtrees.get(key);
    if (!found) {
      found = load(start, size);
      subtrees.set(key, found);
    }
    return found;
  });
}

/** Builds the root in one pass with O(log n) working hashes. */
export class Frontier {
  size = 0;
  private readonly peaks: (Hash | undefined)[] = [];

  async append(hash: Hash): Promise<void> {
    let level = 0;
    while (this.peaks[level]) {
      hash = await hashNode(this.peaks[level]!, hash);
      this.peaks[level] = undefined;
      level++;
    }
    this.peaks[level] = hash;
    this.size++;
  }

  async root(): Promise<Hash> {
    let result: Hash | undefined;
    for (const peak of this.peaks) if (peak) result = result ? await hashNode(peak, result) : peak;
    return result ?? decodeHash(emptyRoot);
  }
}

/** Build/rebuild tiles from ordered leaves. Old widths remain immutable. */
export async function writeTiles(
  leaves: AsyncIterable<Uint8Array>,
  previous: { size: number; root: string },
  write: WriteTile,
): Promise<{ size: number; root: string }> {
  const frontier = new Frontier();
  const levels: { number: number; hashes: Hash[] }[] = [];
  let entries: Uint8Array[] = [];

  async function add(level: number, hash: Hash): Promise<void> {
    const tile = levels[level] ??= { number: 0, hashes: [] };
    tile.hashes.push(hash);
    if (tile.hashes.length < TILE_WIDTH) return;
    const bytes = concatBytes(...tile.hashes);
    if ((tile.number + 1) * TILE_WIDTH ** (level + 1) > previous.size) {
      await write(tilePath(level, tile.number, TILE_WIDTH), bytes);
    }
    tile.hashes = [];
    tile.number++;
    await add(level + 1, await foldPerfect(bytes, 0, TILE_WIDTH));
  }

  async function flushEntries(): Promise<void> {
    const number = Math.floor((frontier.size - 1) / TILE_WIDTH);
    if (frontier.size > previous.size) await write(tilePath('entries', number, entries.length), encodeBundle(entries));
    entries = [];
  }

  for await (const leaf of leaves) {
    const hash = await hashLeaf(leaf);
    await frontier.append(hash);
    if (frontier.size === previous.size && !constantTimeEqual(hex(await frontier.root()), previous.root)) {
      throw new Error('Transparency log does not match the published prefix.');
    }
    await add(0, hash);
    entries.push(leaf);
    if (entries.length === TILE_WIDTH) await flushEntries();
  }
  if (frontier.size < previous.size) throw new Error('Transparency log is shorter than the published prefix.');
  if (entries.length > 0) await flushEntries();
  for (const [level, tile] of levels.entries()) {
    const end = (tile.number * TILE_WIDTH + tile.hashes.length) * TILE_WIDTH ** level;
    if (tile.hashes.length > 0 && end > previous.size) {
      await write(tilePath(level, tile.number, tile.hashes.length), concatBytes(...tile.hashes));
    }
  }
  return { size: frontier.size, root: hex(await frontier.root()) };
}
