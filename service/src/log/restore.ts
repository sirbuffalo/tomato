import { fromUtf8, hex, utf8 } from '../crypto/bytes';
import { constantTimeEqual } from '../crypto/hash';
import { hashLeaf } from './merkle';
import { type ReadTile, Frontier, decodeBundle, tilePath, TILE_WIDTH } from './tiles';

export async function* databaseLeaves(db: D1Database, size: number, page: number): AsyncGenerator<Uint8Array> {
  let next = 0;
  while (next < size) {
    const rows = await db.prepare('SELECT idx, leaf FROM log_entries WHERE idx >= ? AND idx < ? ORDER BY idx LIMIT ?')
      .bind(next, size, page).all<{ idx: number; leaf: string }>();
    if (rows.results.length === 0) throw new Error('Transparency log is shorter than expected.');
    for (const row of rows.results) {
      if (row.idx !== next++) throw new Error('Transparency log has a gap.');
      yield utf8(row.leaf);
    }
  }
}

export async function checkPrefix(leaves: AsyncIterable<Uint8Array>, published: { size: number; root: string }): Promise<void> {
  const tree = new Frontier();
  for await (const leaf of leaves) await tree.append(await hashLeaf(leaf));
  if (tree.size !== published.size || !constantTimeEqual(hex(await tree.root()), published.root)) {
    throw new Error('D1 cannot reproduce the published transparency log. Restore its published prefix before generating.');
  }
}

export async function* bundleLeaves(read: ReadTile, size: number): AsyncGenerator<Uint8Array> {
  for (let at = 0; at < size; at += TILE_WIDTH) {
    const width = Math.min(size - at, TILE_WIDTH);
    const bytes = await read(tilePath('entries', at / TILE_WIDTH, width));
    if (!bytes) throw new Error('Missing published entry bundle.');
    yield* decodeBundle(bytes, width);
  }
}

/** Stage 11 supplies the offline mirror fallback and the transactional row
 * writer that re-verifies version leaves against git and flags discrepancies.
 * Validate the whole published prefix before handing over any missing row.
 */
export async function restoreTail(
  databasePrefix: AsyncIterable<Uint8Array>,
  published: { size: number; root: string },
  source: () => AsyncIterable<Uint8Array>,
  restore: (index: number, line: string) => Promise<void>,
): Promise<void> {
  const stored = databasePrefix[Symbol.asyncIterator]();
  let index = 0;
  let firstMissing: number | null = null;
  const checked = async function* (): AsyncGenerator<Uint8Array> {
    for await (const leaf of source()) {
      if (index >= published.size) throw new Error('Extra leaves in restore source.');
      if (firstMissing === null) {
        const row = await stored.next();
        if (row.done) firstMissing = index;
        else if (!constantTimeEqual(hex(row.value), hex(leaf))) throw new Error('D1 differs from the published log.');
      }
      index++;
      yield leaf;
    }
  };
  try {
    await checkPrefix(checked(), published);
    if (firstMissing === null) {
      if (!(await stored.next()).done) throw new Error('D1 prefix has extra leaves.');
      return;
    }
    // Re-read with an explicit verified root before trusting mutable sources.
    const tail: { index: number; line: string }[] = [];
    index = 0;
    const reread = async function* (): AsyncGenerator<Uint8Array> {
      for await (const leaf of source()) {
        if (index >= firstMissing!) tail.push({ index, line: fromUtf8(leaf) });
        index++;
        yield leaf;
      }
    };
    await checkPrefix(reread(), published);
    for (const row of tail) await restore(row.index, row.line);
  } finally {
    await stored.return?.();
  }
}
