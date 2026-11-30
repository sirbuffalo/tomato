import { parse, stringify, TomlDate } from 'smol-toml';
import { utf8 } from '../crypto/bytes';
import { constantTimeEqual, sha256Hex } from '../crypto/hash';
import { LOG_ORIGIN } from '../log/checkpoint';
import { emptyRoot } from '../log/merkle';
import type { Settings } from '../settings';
import { formatTime } from '../translog';
import type { Piece } from './tree';

export type IndexBucket = Pick<R2Bucket, 'get' | 'head' | 'put' | 'delete'>;

export interface Snapshot {
  serial: number;
  generated: number;
  previous: string;
  pieces: Piece[];
  log: { origin: string; size: number; root: string };
}

export interface Publication {
  snapshot: Snapshot;
  head: string;
  hash: string;
  etag: string;
  signature: string;
  checkpoint: string;
  mutableCache: string;
  immutableCache: string;
}

export const currentHead = 'head.toml';
export const archiveHead = (serial: number): string => `heads/${serial}.toml`;

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isHash = (n: unknown): n is string => typeof n === 'string' && /^[0-9a-f]{64}$/.test(n);

export function encodeHead(snapshot: Snapshot): string {
  const { serial, generated, previous, log, pieces } = snapshot;
  return stringify({
    format: 1, name: 'tomato', serial, generated: new TomlDate(formatTime(generated)),
    ...(previous ? { previous: 'sha256:' + previous } : {}),
    log,
    piece: pieces.map(({ path, sha256, size, shard }) => ({ path, sha256, size, shard })),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function decodeHead(head: string): Snapshot {
  const doc: Record<string, unknown> = parse(head);
  const { serial, generated, log, piece } = doc;
  const previous = typeof doc.previous === 'string' && doc.previous.startsWith('sha256:') ? doc.previous.slice(7) : doc.previous;
  const time = generated instanceof TomlDate && generated.isDateTime() && !generated.isLocal() ? generated.getTime() / 1000 : NaN;
  if (doc.format !== 1 || !isInt(serial) || serial === 0 || (previous !== undefined && !isHash(previous)) ||
      !isRecord(log) || log.origin !== LOG_ORIGIN || !isInt(log.size) || !isHash(log.root) ||
      (log.size === 0 && !constantTimeEqual(log.root, emptyRoot)) || !Array.isArray(piece) || piece.length === 0 ||
      !isInt(time)) {
    throw new Error('Invalid published registry head.');
  }
  const pieces = piece.map((p: unknown): Piece => {
    if (!isRecord(p) || !isHash(p.sha256) || !isInt(p.size) || p.path !== `pieces/${p.sha256}.tar` ||
        typeof p.shard !== 'string' || !/^(?:meta|[0-9a-f]{1,2})$/.test(p.shard)) {
      throw new Error('Invalid published registry piece.');
    }
    return { shard: p.shard, sha256: p.sha256, size: p.size, path: p.path };
  });
  return { serial, generated: time, previous: previous ?? '', log: { origin: LOG_ORIGIN, size: log.size, root: log.root }, pieces };
}

export function cacheMetadata(settings: Settings): Pick<Publication, 'mutableCache' | 'immutableCache'> {
  return {
    mutableCache: `public, max-age=${settings.get('index_cache_head_s')}, stale-while-revalidate=${settings.get('index_cache_stale_s')}`,
    immutableCache: `public, max-age=${settings.get('index_cache_immutable_s')}, immutable`,
  };
}

export function publicationMetadata(published: Pick<Publication, 'snapshot' | 'signature' | 'checkpoint' | 'mutableCache' | 'immutableCache'>): Record<string, string> {
  return {
    serial: String(published.snapshot.serial),
    logSize: String(published.snapshot.log.size),
    signature: published.signature,
    checkpoint: published.checkpoint,
    mutableCache: published.mutableCache,
    immutableCache: published.immutableCache,
  };
}

export async function readPublication(bucket: IndexBucket, path: string): Promise<Publication | null> {
  const object = await bucket.get(path);
  if (!object) return null;
  const { signature, checkpoint, mutableCache, immutableCache } = object.customMetadata ?? {};
  if (!signature || !checkpoint || !mutableCache || !immutableCache) throw new Error('Incomplete registry publication.');
  const head = await object.text();
  return { head, snapshot: decodeHead(head), hash: await sha256Hex(utf8(head)), etag: object.etag, signature, checkpoint, mutableCache, immutableCache };
}
