import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { currentHead, decodeHead } from '../src/registry/publication';
import { transaction } from './database';

const CHECKPOINT = 'log/checkpoint';
const MAX_OBJECT_BYTES = 256 * 1024 * 1024;

interface Stored {
  data: Uint8Array;
  etag: string;
  size: number;
  metadata: string;
  cache_control: string | null;
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function attributes(key: string, row: Omit<Stored, 'data'>) {
  return {
    key, etag: row.etag, httpEtag: `"${row.etag}"`, size: row.size,
    customMetadata: JSON.parse(row.metadata) as Record<string, string>,
    httpMetadata: row.cache_control === null ? {} : { cacheControl: row.cache_control },
  };
}

export class LocalObjects {
  constructor(private readonly db: DatabaseSync, private readonly maxBytes = MAX_OBJECT_BYTES) {}

  private checkpoint(): Stored | undefined {
    const head = this.db.prepare('SELECT metadata FROM origin_objects WHERE key = ?').get(currentHead);
    if (!head) return undefined;
    const { checkpoint, mutableCache } = JSON.parse(String(head.metadata)) as Record<string, string>;
    if (!checkpoint || !mutableCache) throw new Error('Incomplete committed checkpoint.');
    const data = Buffer.from(checkpoint);
    return { data, etag: digest(data), size: data.byteLength, metadata: '{}', cache_control: mutableCache };
  }

  async head(key: string) {
    const row = key === CHECKPOINT ? this.checkpoint() :
      this.db.prepare('SELECT etag, size, metadata, cache_control FROM origin_objects WHERE key = ?').get(key) as Omit<Stored, 'data'> | undefined;
    return row ? attributes(key, row) : null;
  }

  async get(key: string) {
    const row = key === CHECKPOINT ? this.checkpoint() :
      this.db.prepare('SELECT data, etag, size, metadata, cache_control FROM origin_objects WHERE key = ?').get(key) as unknown as Stored | undefined;
    if (!row) return null;
    const data = row.data;
    return {
      ...attributes(key, row),
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(data); controller.close(); } }),
      text: async () => Buffer.from(data).toString('utf8'),
      arrayBuffer: async () => Uint8Array.from(data).buffer,
    };
  }

  async put(key: string, body: string | Uint8Array, options: R2PutOptions = {}) {
    const { onlyIf, customMetadata = {}, httpMetadata, sha256 } = options;
    if (onlyIf instanceof Headers || httpMetadata instanceof Headers ||
        onlyIf && (onlyIf.uploadedAfter || onlyIf.uploadedBefore ||
          onlyIf.etagDoesNotMatch !== undefined && onlyIf.etagDoesNotMatch !== '*')) {
      throw new Error('Unsupported local object conditions.');
    }
    const data = Buffer.from(body);
    const sha = digest(data);
    if (sha256 !== undefined && sha256 !== sha) throw new Error('Wrong local object digest.');
    const row = { data, etag: sha, size: data.byteLength, metadata: JSON.stringify(customMetadata), cache_control: httpMetadata?.cacheControl ?? null };
    // The actual checkpoint is projected from the atomically swapped head.
    if (key === CHECKPOINT) return attributes(key, row);
    return transaction(this.db, () => {
      const old = this.db.prepare('SELECT etag, size, metadata FROM origin_objects WHERE key = ?').get(key);
      if (onlyIf?.etagMatches !== undefined && old?.etag !== onlyIf.etagMatches || onlyIf?.etagDoesNotMatch === '*' && old) return null;
      if (key === currentHead) {
        const next = decodeHead(data.toString('utf8'));
        const prior = old ? JSON.parse(String(old.metadata)) as Record<string, string> : null;
        const archive = this.db.prepare('SELECT etag, metadata FROM origin_objects WHERE key = ?').get(`heads/${next.serial}.toml`);
        if (next.serial !== Number(prior?.serial ?? 0) + 1 || next.previous !== (old?.etag ?? '') ||
            customMetadata.serial !== String(next.serial) || !customMetadata.checkpoint || !customMetadata.signature ||
            archive?.etag !== sha || archive.metadata !== row.metadata) throw new Error('Local head does not extend the committed archive.');
      }
      const initial = Number(this.db.prepare('SELECT bytes FROM origin_object_usage WHERE id = 1').get()?.bytes);
      const previous = old ? Number(old.size) + Buffer.byteLength(String(old.metadata)) : 0;
      if (initial - previous + row.size + Buffer.byteLength(row.metadata) > this.maxBytes) throw new Error('Local index storage capacity reached.');
      this.db.prepare(`INSERT INTO origin_objects VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET data=excluded.data, etag=excluded.etag, size=excluded.size,
          metadata=excluded.metadata, cache_control=excluded.cache_control`)
        .run(key, data, sha, row.size, row.metadata, row.cache_control);
      return attributes(key, row);
    });
  }

  async delete(keys: string[]) {
    transaction(this.db, () => {
      const remove = this.db.prepare('DELETE FROM origin_objects WHERE key = ?');
      for (const key of keys) {
        if (!/^heads\/[1-9]\d*\.toml$/.test(key)) throw new Error('Only archived heads can be deleted.');
        remove.run(key);
      }
    });
  }

  async list({ cursor = '', limit = 1000 }: { cursor?: string; limit?: number } = {}) {
    const rows = this.db.prepare('SELECT key, size FROM origin_objects WHERE key > ? ORDER BY key LIMIT ?')
      .all(cursor, limit + 1) as { key: string; size: number }[];
    const objects = rows.slice(0, limit);
    return rows.length > limit ? { objects, truncated: true, cursor: objects.at(-1)?.key } : { objects, truncated: false };
  }

  asBucket(): R2Bucket { return this as unknown as R2Bucket; }
}

export const emptyBucket = { async list() { return { objects: [], truncated: false }; } } as unknown as R2Bucket;
