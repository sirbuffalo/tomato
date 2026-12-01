import { createHash } from 'node:crypto';

interface Entry {
  key: string;
  data: Buffer;
  etag: string;
  customMetadata?: Record<string, string>;
  httpMetadata?: R2HTTPMetadata;
}

export class TestIndexBucket {
  readonly objects = new Map<string, Entry>();

  async put(key: string, data: string | Uint8Array, options: R2PutOptions = {}): Promise<Entry | null> {
    const prior = this.objects.get(key);
    const condition = options.onlyIf;
    if (condition && !(condition instanceof Headers)) {
      if (condition.etagMatches && prior?.etag !== condition.etagMatches) return null;
      if (condition.etagDoesNotMatch === '*' && prior) return null;
    }
    const bytes = Buffer.from(data);
    const etag = createHash('sha256').update(bytes).digest('hex');
    const { customMetadata, httpMetadata } = options;
    const object: Entry = {
      key, data: bytes, etag,
      ...(customMetadata ? { customMetadata } : {}),
      ...(httpMetadata && !(httpMetadata instanceof Headers) ? { httpMetadata } : {}),
    };
    this.objects.set(key, object);
    return object;
  }

  async get(key: string) {
    const entry = this.objects.get(key);
    if (entry === undefined) return null;
    return {
      ...entry, size: entry.data.byteLength, body: new Response(Uint8Array.from(entry.data)).body, httpEtag: `"${entry.etag}"`,
      text: async () => entry.data.toString(), arrayBuffer: async () => Uint8Array.from(entry.data).buffer,
    };
  }

  async head(key: string) {
    return this.objects.get(key) ?? null;
  }

  async delete(keys: string[]) {
    for (const key of keys) this.objects.delete(key);
  }

  asR2(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}
