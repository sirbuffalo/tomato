import { utf8 } from '../crypto/bytes';
import { constantTimeEqual, sha256Hex } from '../crypto/hash';
import type { Deps } from '../deps';
import type { Env } from '../env';
import { LOG_ORIGIN } from '../log/checkpoint';
import { decodeHash } from '../log/merkle';
import { checkPrefix, databaseLeaves } from '../log/restore';
import { writeTiles } from '../log/tiles';
import { requestGenerate } from '../poll/generate';
import {
  archiveHead, cacheMetadata, currentHead, encodeHead, publicationMetadata, readPublication,
  type IndexBucket, type Publication, type Snapshot,
} from './publication';
import { registrySigner, type SigningBindings } from './sign';
import { readTree, writePieces } from './tree';

interface State {
  serial: number;
  head_sha256: string | null;
  log_size: number;
  log_root: string;
}

async function immutable(bucket: IndexBucket, path: string, bytes: Uint8Array, cache: string): Promise<void> {
  const existing = await bucket.head(path);
  const sha256 = await sha256Hex(bytes);
  if (existing) {
    if (!constantTimeEqual(existing.customMetadata?.sha256 ?? '', sha256)) throw new Error('Immutable registry object differs.');
    return;
  }
  const result = await bucket.put(path, bytes, {
    onlyIf: { etagDoesNotMatch: '*' },
    sha256,
    customMetadata: { sha256, immutableCache: cache },
    httpMetadata: { cacheControl: cache },
  });
  if (!result) {
    const winner = await bucket.head(path);
    if (!constantTimeEqual(winner?.customMetadata?.sha256 ?? '', sha256)) throw new Error('Concurrent immutable registry object differs.');
  }
}

export type GenerateResult = 'idle' | 'published' | 'reconciled';

/** Publish one snapshot, or finish D1 bookkeeping for a snapshot already
 * visible in R2. The signed head and signature share one CAS-protected object.
 */
export async function generate(env: Pick<Env, 'DB' | 'INDEX'> & SigningBindings, deps: Deps): Promise<GenerateResult> {
  const db = env.DB;
  const storage = env.INDEX;
  const settings = await deps.loadSettings();
  const now = deps.clock.nowSeconds();
  const lease = now + settings.get('generate_lease_s');
  const state = await db.prepare(`UPDATE index_state SET lease_until = ?1, dirty = 0
    WHERE id = 1 AND lease_until <= ?2 AND (dirty = 1 OR lease_until > 0)
      AND (generated_at IS NULL OR generated_at <= ?3)
    RETURNING serial, head_sha256, log_size, log_root`)
    .bind(lease, now, now - settings.get('generate_min_gap_s')).first<State>();
  if (!state) return 'idle';

  const page = settings.get('generate_log_page');
  let published: Publication;
  let result: GenerateResult;
  try {
    const old = await readPublication(storage, currentHead);
    const prior = { size: state.log_size, root: state.log_root };
    if (old && old.snapshot.serial === state.serial + 1) {
      if (!constantTimeEqual(old.snapshot.previous, state.head_sha256 ?? '')) throw new Error('Published index is ahead on another history.');
      await checkPrefix(databaseLeaves(db, old.snapshot.log.size, page), old.snapshot.log);
      // Changes might have happened after the snapshot that reached R2.
      await db.prepare('UPDATE index_state SET dirty = 1 WHERE id = 1 AND lease_until = ?').bind(lease).run();
      published = old;
      result = 'reconciled';
    } else {
      if ((old?.snapshot.serial ?? 0) !== state.serial || !constantTimeEqual(old?.hash ?? '', state.head_sha256 ?? '') ||
          (old && (old.snapshot.log.size !== prior.size || !constantTimeEqual(old.snapshot.log.root, prior.root)))) {
        throw new Error('Published index and D1 disagree. Restore the published state before generating.');
      }

      const serial = state.serial + 1;
      const path = archiveHead(serial);
      const signer = await registrySigner(env);
      const pending = await readPublication(storage, path);
      if (pending) {
        if (pending.snapshot.serial !== serial || !constantTimeEqual(pending.snapshot.previous, state.head_sha256 ?? '') || pending.snapshot.log.size < prior.size) {
          throw new Error('Staged registry publication does not extend this history.');
        }
        await checkPrefix(databaseLeaves(db, pending.snapshot.log.size, page), pending.snapshot.log);
        await db.prepare('UPDATE index_state SET dirty = 1 WHERE id = 1 AND lease_until = ?').bind(lease).run();
        published = pending;
      } else {
        const cache = cacheMetadata(settings);
        const write = (key: string, data: Uint8Array): Promise<void> => immutable(storage, key, data, cache.immutableCache);
        const tree = await readTree(db, settings);
        const log = await writeTiles(databaseLeaves(db, tree.logSize, page), prior, write);
        const pieces = await writePieces(tree.files, settings, write);
        const snapshot: Snapshot = { serial, generated: now, previous: state.head_sha256 ?? '', pieces, log: { origin: LOG_ORIGIN, ...log } };
        const head = encodeHead(snapshot);
        const signature = await signer.signHead(utf8(head));
        const checkpoint = await signer.signCheckpoint(LOG_ORIGIN, log.size, decodeHash(log.root));
        const metadata = { snapshot, signature, checkpoint, ...cache };
        const archived = await storage.put(path, head, { onlyIf: { etagDoesNotMatch: '*' }, customMetadata: publicationMetadata(metadata) });
        if (!archived) throw new Error('Another registry snapshot is already staged.');
        published = { ...metadata, head, hash: await sha256Hex(head), etag: archived.etag };
      }

      if (deps.clock.nowSeconds() >= lease) throw new Error('Registry generator lease expired.');
      await storage.put('log/checkpoint', published.checkpoint, { httpMetadata: { cacheControl: published.mutableCache } });
      const committed = await storage.put(currentHead, published.head, {
        onlyIf: old ? { etagMatches: old.etag } : { etagDoesNotMatch: '*' },
        customMetadata: publicationMetadata(published),
      });
      if (!committed) throw new Error('Published head changed while generating.');
      result = 'published';
    }

    const { snapshot } = published;
    const oldest = Math.max(1, snapshot.serial - settings.get('index_keep_serials') + 1);
    const time = deps.clock.nowSeconds();
    if (time >= lease) throw new Error('Registry generator lease expired.');
    const priorArchives = await db.prepare('SELECT DISTINCT serial FROM index_pieces WHERE serial < ?')
      .bind(oldest).all<{ serial: number }>();
    if (priorArchives.results.length > 0) {
      await storage.delete(priorArchives.results.map(({ serial }) => archiveHead(serial)));
    }
    await db.batch([
      db.prepare('DELETE FROM index_pieces WHERE serial < ?').bind(oldest),
      db.prepare(`INSERT INTO index_pieces (serial, shard, sha256, size)
        SELECT ?, json_extract(value, '$.shard'), json_extract(value, '$.sha256'), json_extract(value, '$.size')
        FROM json_each(?)`).bind(snapshot.serial, JSON.stringify(snapshot.pieces)),
      db.prepare('INSERT INTO log_heads (serial, size, root, checkpoint, created_at) VALUES (?, ?, ?, ?, ?)')
        .bind(snapshot.serial, snapshot.log.size, snapshot.log.root, published.checkpoint, snapshot.generated),
      db.prepare(`UPDATE index_state SET serial = ?, head_sha256 = ?, generated_at = ?, log_size = ?, log_root = ?, lease_until = 0
        WHERE id = 1 AND lease_until = ?`).bind(snapshot.serial, published.hash, time, snapshot.log.size, snapshot.log.root, lease),
    ]);
  } catch (error) {
    await db.prepare('UPDATE index_state SET lease_until = 0, dirty = 1 WHERE id = 1 AND lease_until = ?').bind(lease).run();
    throw error;
  }
  await requestGenerate(deps, db);
  return result;
}
