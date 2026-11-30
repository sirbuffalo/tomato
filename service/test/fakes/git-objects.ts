// Git objects and packs, built in memory for tests (workerd and Node). Real object ids (SHA-1 or SHA-256 of the real encoding), real zlib
// (CompressionStream), so what the reader sees is what git would send. Also the pieces of a hostile pack: a lying header, a delta chain.
import { concat, toHex, utf8 } from '../../src/git/bytes';
import { digest } from '../../src/git/bytes';
import type { ObjectFormat } from '../../src/git/objects';
import { type ObjectType, objectId } from '../../src/git/pack';

export async function deflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** A zlib stream of one stored block (no compression): fast and exact, for the many small deltas of a chain. */
export function storedZlib(data: Uint8Array): Uint8Array {
  if (data.length > 65535) throw new Error('storedZlib is for small data');
  let a = 1;
  let b = 0;
  for (const x of data) {
    a = (a + x) % 65521;
    b = (b + a) % 65521;
  }
  const n = data.length;
  return concat([Uint8Array.of(0x78, 0x01, 0x01, n & 0xff, n >> 8, ~n & 0xff, (~n >> 8) & 0xff), data, Uint8Array.of((b >> 8) & 0xff, b & 0xff, (a >> 8) & 0xff, a & 0xff)]);
}

/** The zlib stream of `n` zero bytes, made in 1 MB pieces (a bomb that never exists whole in memory). */
export async function deflateZeros(n: number): Promise<Uint8Array> {
  let left = n;
  const piece = new Uint8Array(1_000_000);
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (left <= 0) controller.close();
      else {
        controller.enqueue(left >= piece.length ? piece : piece.subarray(0, left));
        left -= piece.length;
      }
    },
  });
  return new Uint8Array(await new Response(source.pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
}

const TYPE_NUM: Record<ObjectType, number> = { commit: 1, tree: 2, blob: 3, tag: 4 };

export interface FileSpec {
  path: string;
  /** Text or bytes; absent for a gitlink (submodule). */
  content?: string | Uint8Array;
  mode?: '100644' | '100755' | '120000' | '160000';
  /** For a gitlink: the commit id it points at. */
  oid?: string;
}

const asBytes = (v: string | Uint8Array): Uint8Array => (typeof v === 'string' ? utf8.encode(v) : v);

export class MemRepo {
  readonly objects = new Map<string, { type: ObjectType; data: Uint8Array }>();
  constructor(readonly format: ObjectFormat = 'sha1') {}

  async put(type: ObjectType, data: Uint8Array): Promise<string> {
    const oid = await objectId(this.format, type, data);
    this.objects.set(oid, { type, data });
    return oid;
  }

  blob(content: string | Uint8Array): Promise<string> {
    return this.put('blob', asBytes(content));
  }

  /** A tree from entries; sorted the way git sorts (a folder's name counts as `name/`). Names are text or raw bytes. */
  tree(entries: { mode: string; name: string | Uint8Array; oid: string }[]): Promise<string> {
    const items = entries.map((e) => ({ ...e, key: concat([asBytes(e.name), e.mode === '40000' ? utf8.encode('/') : new Uint8Array(0)]), n: asBytes(e.name) }));
    items.sort((a, b) => {
      const n = Math.min(a.key.length, b.key.length);
      for (let i = 0; i < n; i++) if (a.key[i] !== b.key[i]) return (a.key[i] as number) - (b.key[i] as number);
      return a.key.length - b.key.length;
    });
    const hexToBytes = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
    return this.put('tree', concat(items.flatMap((e) => [utf8.encode(`${e.mode} `), e.n, new Uint8Array([0]), hexToBytes(e.oid)])));
  }

  /** The root tree of a list of files (nested folders are made). Returns the root tree's id. */
  async fromFiles(files: FileSpec[]): Promise<string> {
    interface Dir {
      files: Map<string, { mode: string; oid: string }>;
      dirs: Map<string, Dir>;
    }
    const root: Dir = { files: new Map(), dirs: new Map() };
    for (const f of files) {
      const parts = f.path.split('/');
      let d = root;
      for (const p of parts.slice(0, -1)) {
        let next = d.dirs.get(p);
        if (next === undefined) {
          next = { files: new Map(), dirs: new Map() };
          d.dirs.set(p, next);
        }
        d = next;
      }
      const mode = f.mode ?? '100644';
      const oid = mode === '160000' ? (f.oid as string) : await this.blob(f.content ?? '');
      d.files.set(parts[parts.length - 1] as string, { mode, oid });
    }
    const build = async (d: Dir): Promise<string> => {
      const entries: { mode: string; name: string; oid: string }[] = [];
      for (const [name, f] of d.files) entries.push({ mode: f.mode, name, oid: f.oid });
      for (const [name, sub] of d.dirs) entries.push({ mode: '40000', name, oid: await build(sub) });
      return this.tree(entries);
    };
    return build(root);
  }

  commit(o: { tree: string; parents?: string[]; date: number; message?: string; author?: string }): Promise<string> {
    const a = o.author ?? 'Ada Lovelace <ada@example.invalid>';
    const text = [`tree ${o.tree}`, ...(o.parents ?? []).map((p) => `parent ${p}`), `author ${a} ${o.date} +0000`, `committer ${a} ${o.date} +0000`, '', o.message ?? 'a commit', ''].join('\n');
    return this.put('commit', utf8.encode(text));
  }

  tag(o: { object: string; type?: string; name: string; message: string; tagger?: string }): Promise<string> {
    const t = o.tagger ?? 'Grace Hopper <grace@example.invalid>';
    const text = [`object ${o.object}`, `type ${o.type ?? 'commit'}`, `tag ${o.name}`, `tagger ${t} 1700000000 +0000`, '', o.message].join('\n');
    return this.put('tag', utf8.encode(text));
  }

  /** The objects reachable from `oid`: the commit's tree and all below it (and the tag chain), as a list in the order git sends them. */
  closure(oid: string, opts: { blobs: boolean }): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const hex = (b: Uint8Array): string => toHex(b);
    const hl = this.format === 'sha1' ? 20 : 32;
    const visit = (id: string): void => {
      if (seen.has(id)) return;
      seen.add(id);
      const o = this.objects.get(id);
      if (o === undefined) return;
      if (o.type === 'blob' && !opts.blobs) return;
      out.push(id);
      if (o.type === 'tag') visit(/^object ([0-9a-f]+)/m.exec(new TextDecoder().decode(o.data))?.[1] as string);
      else if (o.type === 'commit') visit(/^tree ([0-9a-f]+)/m.exec(new TextDecoder().decode(o.data))?.[1] as string);
      else if (o.type === 'tree') {
        let at = 0;
        while (at < o.data.length) {
          const nul = o.data.indexOf(0, at);
          const mode = new TextDecoder().decode(o.data.subarray(at, o.data.indexOf(32, at)));
          const child = hex(o.data.subarray(nul + 1, nul + 1 + hl));
          at = nul + 1 + hl;
          if (mode !== '160000') visit(child); // a gitlink's commit is in another repository
        }
      }
    };
    visit(oid);
    return out;
  }
}

/** Builds a pack. Whole objects by `add`; a raw entry (a lying header, a delta) by `raw`. */
export class PackBuilder {
  private readonly parts: Uint8Array[] = [];
  private count = 0;
  /** Offsets of the entries added, for OFS_DELTA. */
  readonly offsets: number[] = [];
  private size = 12;

  constructor(readonly format: ObjectFormat = 'sha1') {}

  private header(type: number, size: number): Uint8Array {
    const out: number[] = [];
    let first = (type << 4) | (size & 15);
    let rest = Math.floor(size / 16);
    while (rest > 0) {
      out.push(first | 0x80);
      first = rest & 0x7f;
      rest = Math.floor(rest / 128);
    }
    out.push(first);
    return Uint8Array.from(out);
  }

  private push(...bytes: Uint8Array[]): void {
    this.offsets.push(this.size);
    for (const b of bytes) {
      this.parts.push(b);
      this.size += b.length;
    }
    this.count++;
  }

  async add(type: ObjectType, data: Uint8Array): Promise<void> {
    this.push(this.header(TYPE_NUM[type], data.length), await deflate(data));
  }

  /** An entry whose header says `declaredSize` and whose zlib stream is `stream` (a lie, or a precomputed stream). */
  raw(typeNum: number, declaredSize: number, stream: Uint8Array, between: Uint8Array = new Uint8Array(0)): void {
    this.push(this.header(typeNum, declaredSize), between, stream);
  }

  async ofsDelta(baseIndex: number, delta: Uint8Array): Promise<void> {
    const back = this.size - (this.offsets[baseIndex] as number);
    const enc: number[] = [back & 0x7f];
    let v = Math.floor(back / 128);
    while (v > 0) {
      v -= 1;
      enc.unshift(0x80 | (v & 0x7f));
      v = Math.floor(v / 128);
    }
    this.push(this.header(6, delta.length), Uint8Array.from(enc), storedZlib(delta));
  }

  async refDelta(baseOid: string, delta: Uint8Array): Promise<void> {
    const base = Uint8Array.from(baseOid.match(/../g) ?? [], (x) => parseInt(x, 16));
    this.push(this.header(7, delta.length), base, storedZlib(delta));
  }

  async finish(): Promise<Uint8Array> {
    const head = new Uint8Array(12);
    head.set(utf8.encode('PACK'), 0);
    const view = new DataView(head.buffer);
    view.setUint32(4, 2);
    view.setUint32(8, this.count);
    const body = concat([head, ...this.parts]);
    return concat([body, await digest(this.format === 'sha1' ? 'SHA-1' : 'SHA-256', body)]);
  }
}

/** A pack of `ids` from a repository. */
export async function packOf(repo: MemRepo, ids: string[]): Promise<Uint8Array> {
  const b = new PackBuilder(repo.format);
  for (const id of ids) {
    const o = repo.objects.get(id) as { type: ObjectType; data: Uint8Array };
    await b.add(o.type, o.data);
  }
  return b.finish();
}

/** A delta that copies the whole base and appends `extra`. */
export function growDelta(baseLength: number, extra: Uint8Array): Uint8Array {
  const varint = (n: number): number[] => {
    const o: number[] = [];
    do {
      let b = n & 0x7f;
      n = Math.floor(n / 128);
      if (n > 0) b |= 0x80;
      o.push(b);
    } while (n > 0);
    return o;
  };
  const copy = [0x80 | 0x10 | 0x20 | 0x40, baseLength & 0xff, (baseLength >> 8) & 0xff, (baseLength >> 16) & 0xff]; // offset 0, a 3-byte length
  return Uint8Array.from([...varint(baseLength), ...varint(baseLength + extra.length), ...copy, extra.length, ...extra]);
}

export const sha1Hex = async (data: Uint8Array): Promise<string> => toHex(await digest('SHA-1', data));
