import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

const HEAD = 'head.toml';
const CHECKPOINT = 'log/checkpoint';

interface StoredObject {
  data: Uint8Array;
  etag: string;
  size: number;
  metadata: string;
  cache_control: string | null;
}

/** Implements only the object operations used in the registry rehearsal. */
export class SqliteObjects {
  constructor(private readonly db: DatabaseSync, public maxBytes: number) {
    db.exec(`CREATE TABLE IF NOT EXISTS experiment_objects (
      key TEXT PRIMARY KEY, data BLOB NOT NULL, etag TEXT NOT NULL,
      size INTEGER NOT NULL, metadata TEXT NOT NULL, cache_control TEXT
    ) STRICT`);
  }

  usage(): { objects: number; bytes: number } {
    return this.db.prepare(`SELECT count(*) AS objects,
      coalesce(sum(size + length(CAST(metadata AS BLOB))), 0) AS bytes
      FROM experiment_objects`).get() as { objects: number; bytes: number };
  }

  private row(key: string): StoredObject | undefined {
    const row = this.db.prepare('SELECT * FROM experiment_objects WHERE key = ?')
      .get(key === CHECKPOINT ? HEAD : key) as unknown as StoredObject | undefined;
    if (key !== CHECKPOINT || !row) return row;
    // A reader sees the head and its checkpoint change in the same commit.
    const { checkpoint, mutableCache } = JSON.parse(row.metadata) as Record<string, string>;
    if (!checkpoint) throw new Error('Missing checkpoint.');
    return this.entry(Buffer.from(checkpoint), {}, mutableCache ?? null);
  }

  private entry(data: Uint8Array, metadata: Record<string, string>, cacheControl: string | null): StoredObject {
    return {
      data, etag: createHash('sha256').update(data).digest('hex'), size: data.byteLength,
      metadata: JSON.stringify(metadata), cache_control: cacheControl,
    };
  }

  private attributes(key: string, row: StoredObject) {
    return {
      key, etag: row.etag, httpEtag: `"${row.etag}"`, size: row.size,
      customMetadata: JSON.parse(row.metadata) as Record<string, string>,
      httpMetadata: { cacheControl: row.cache_control ?? undefined },
    };
  }

  async head(key: string) {
    const row = this.row(key);
    return row ? this.attributes(key, row) : null;
  }

  async get(key: string) {
    const row = this.row(key);
    if (!row) return null;
    const data = Buffer.from(row.data);
    return {
      ...this.attributes(key, row),
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(data); controller.close(); } }),
      text: async () => data.toString('utf8'),
      arrayBuffer: async () => Uint8Array.from(data).buffer,
    };
  }

  async put(key: string, body: string | Uint8Array, options: R2PutOptions = {}) {
    const { onlyIf, customMetadata, httpMetadata, sha256 } = options;
    if (onlyIf instanceof Headers || httpMetadata instanceof Headers) throw new Error('Unsupported object options.');
    const row = this.entry(Buffer.from(body), customMetadata ?? {}, httpMetadata?.cacheControl ?? null);
    if (sha256 !== undefined && sha256 !== row.etag) throw new Error('Wrong object digest.');
    // The generator also passes the checkpoint in the head's metadata. Publish it via that CAS alone.
    if (key === CHECKPOINT) return this.attributes(key, row);
    const cost = row.size + Buffer.byteLength(row.metadata);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.row(key);
      if ((onlyIf?.etagMatches !== undefined && previous?.etag !== onlyIf.etagMatches) ||
          (onlyIf?.etagDoesNotMatch === '*' && previous)) {
        this.db.exec('ROLLBACK');
        return null;
      }
      const priorCost = previous ? previous.size + Buffer.byteLength(previous.metadata) : 0;
      if (this.usage().bytes - priorCost + cost > this.maxBytes) throw new Error('Object capacity reached.');
      this.db.prepare('INSERT OR REPLACE INTO experiment_objects VALUES (?, ?, ?, ?, ?, ?)')
        .run(key, row.data, row.etag, row.size, row.metadata, row.cache_control);
      this.db.exec('COMMIT');
      return this.attributes(key, row);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async delete(keys: string[]) {
    const remove = this.db.prepare('DELETE FROM experiment_objects WHERE key = ?');
    for (const key of keys) remove.run(key);
  }

  asR2(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}
