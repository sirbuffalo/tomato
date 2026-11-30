// The strict pack reader of architecture 9.2 (gitformat-pack): our own, small, because the limits must live inside the loop and the input
// is hostile. A reviewer reads it in one sitting. It reads a pack that is already in memory (the HTTP body was read with a byte cap first),
// and it enforces, as it goes:
//   - at most `maxObjects` objects (the header's count is checked before one object is read);
//   - every object's inflated size is the size its header declares, not one byte more (inflate.ts), and the sum of all inflated bytes,
//     delta results included, is at most `maxInflatedBytes` (a pack of 8 MB that inflates to gigabytes stops at the cap);
//   - an object over `maxObjectBytes` is walked in skip mode (counted, never kept) so the next object can be found;
//   - delta chains at most `maxDeltaDepth` long; a REF_DELTA cycle never resolves and is refused; a missing base is refused;
//   - the pack's own trailing checksum, and the object id of every kept object computed from its bytes (an object is only ever used
//     under the id its content hashes to, so a host cannot substitute one).
// Every failure is a PackError with a stable code; nothing else is thrown for any input (the fuzz test asserts it).
import { concat, digest, toHex, utf8 } from './bytes';
import { InflateError, inflateZlib } from './inflate';
import { HASH_LEN, type ObjectFormat } from './objects';

export type PackErrorCode =
  | 'bad_header' // not a pack, an unknown version, an unknown object type
  | 'truncated'
  | 'bad_zlib'
  | 'size_mismatch' // an object inflates to more or less than its header says
  | 'too_many_objects'
  | 'too_large' // the inflated total is over the cap
  | 'bad_delta' // a delta that does not apply, or whose base is missing or a cycle
  | 'delta_too_deep'
  | 'bad_checksum'
  | 'trailing_data';

export class PackError extends Error {
  constructor(readonly code: PackErrorCode) {
    super(code);
    this.name = 'PackError';
  }
}

export type ObjectType = 'commit' | 'tree' | 'blob' | 'tag';

export interface PackObject {
  type: ObjectType;
  data: Uint8Array;
}

export interface PackLimits {
  format: ObjectFormat;
  maxObjects: number;
  /** An object (or delta result) over this is skipped, never kept. */
  maxObjectBytes: number;
  /** All inflated bytes of the pack together: kept, skipped and delta results. */
  maxInflatedBytes: number;
  maxDeltaDepth: number;
}

export interface PackResult {
  /** Kept objects by object id (lowercase hex). */
  objects: Map<string, PackObject>;
  /** Object ids the pack held but were too big to keep (never hashed: their bytes were not kept). */
  skipped: number;
  stats: { objects: number; inflatedBytes: number; deltas: number; maxDeltaDepth: number };
}

const TYPE_NAMES: Record<number, ObjectType> = { 1: 'commit', 2: 'tree', 3: 'blob', 4: 'tag' };

interface RawEntry {
  offset: number;
  /** 1..4 for a whole object, 6 OFS_DELTA, 7 REF_DELTA. */
  kind: number;
  /** For a whole object: the bytes (null when skipped). For a delta: the delta payload (null when skipped). */
  data: Uint8Array | null;
  /** The declared size. */
  size: number;
  baseOffset?: number;
  baseOid?: string;
  /** Resolved result, once known. */
  type?: ObjectType;
  result?: Uint8Array | null;
  depth?: number;
}

function readVarintSize(pack: Uint8Array, at: number): { type: number; size: number; next: number } {
  if (at >= pack.length) throw new PackError('truncated');
  let c = pack[at++] as number;
  const type = (c >> 4) & 7;
  let size = c & 15;
  let shift = 4;
  while (c & 0x80) {
    if (at >= pack.length) throw new PackError('truncated');
    if (shift > 49) throw new PackError('bad_header'); // a size of 2^53 and beyond is no object
    c = pack[at++] as number;
    size += (c & 0x7f) * 2 ** shift;
    shift += 7;
  }
  return { type, size, next: at };
}

function readOfs(pack: Uint8Array, at: number): { offset: number; next: number } {
  if (at >= pack.length) throw new PackError('truncated');
  let c = pack[at++] as number;
  let off = c & 0x7f;
  let guard = 0;
  while (c & 0x80) {
    if (at >= pack.length || ++guard > 8) throw new PackError('truncated');
    c = pack[at++] as number;
    off = (off + 1) * 128 + (c & 0x7f);
  }
  return { offset: off, next: at };
}

function deltaSizes(delta: Uint8Array): { baseSize: number; resultSize: number; next: number } {
  let at = 0;
  const read = (): number => {
    let v = 0;
    let shift = 0;
    for (;;) {
      if (at >= delta.length || shift > 49) throw new PackError('bad_delta');
      const c = delta[at++] as number;
      v += (c & 0x7f) * 2 ** shift;
      shift += 7;
      if (!(c & 0x80)) return v;
    }
  };
  const baseSize = read();
  const resultSize = read();
  return { baseSize, resultSize, next: at };
}

/** Applies a delta to its base. `resultSize` is checked against the cap by the caller before this runs. */
function applyDelta(base: Uint8Array, delta: Uint8Array): Uint8Array {
  const { baseSize, resultSize, next } = deltaSizes(delta);
  if (baseSize !== base.length) throw new PackError('bad_delta');
  const out = new Uint8Array(resultSize);
  let at = next;
  let o = 0;
  while (at < delta.length) {
    const op = delta[at++] as number;
    if (op & 0x80) {
      let off = 0;
      let len = 0;
      for (let i = 0; i < 4; i++) if (op & (1 << i)) off |= (delta[at++] ?? 0) << (8 * i);
      for (let i = 0; i < 3; i++) if (op & (0x10 << i)) len |= (delta[at++] ?? 0) << (8 * i);
      if (at > delta.length) throw new PackError('bad_delta');
      off >>>= 0;
      if (len === 0) len = 0x10000;
      if (off + len > base.length || o + len > resultSize) throw new PackError('bad_delta');
      out.set(base.subarray(off, off + len), o);
      o += len;
    } else if (op !== 0) {
      if (at + op > delta.length || o + op > resultSize) throw new PackError('bad_delta');
      out.set(delta.subarray(at, at + op), o);
      at += op;
      o += op;
    } else {
      throw new PackError('bad_delta'); // opcode 0 is reserved
    }
  }
  if (o !== resultSize) throw new PackError('bad_delta');
  return out;
}

/** The id of an object: the hash of `<type> <size>\0<bytes>`. */
export async function objectId(format: ObjectFormat, type: ObjectType, data: Uint8Array): Promise<string> {
  const head = utf8.encode(`${type} ${data.length}\0`);
  return toHex(await digest(format === 'sha1' ? 'SHA-1' : 'SHA-256', concat([head, data])));
}

export async function readPack(pack: Uint8Array, limits: PackLimits): Promise<PackResult> {
  try {
    return await readPackInner(pack, limits);
  } catch (e) {
    if (e instanceof PackError) throw e;
    if (e instanceof InflateError) throw new PackError(e.code === 'truncated' ? 'truncated' : e.code === 'size_mismatch' ? 'size_mismatch' : 'bad_zlib');
    // anything else (a RangeError from a hostile size, say) is a bad pack too: the reader never lets another error out
    throw new PackError('bad_header');
  }
}

async function readPackInner(pack: Uint8Array, limits: PackLimits): Promise<PackResult> {
  const hl = HASH_LEN[limits.format];
  if (pack.length < 12 + hl) throw new PackError('truncated');
  if (pack[0] !== 0x50 || pack[1] !== 0x41 || pack[2] !== 0x43 || pack[3] !== 0x4b) throw new PackError('bad_header');
  const view = new DataView(pack.buffer, pack.byteOffset, pack.byteLength);
  const version = view.getUint32(4);
  if (version !== 2 && version !== 3) throw new PackError('bad_header');
  const count = view.getUint32(8);
  if (count > limits.maxObjects) throw new PackError('too_many_objects');
  // an object takes at least 3 bytes; a count that cannot fit is a lie, refused before any work
  if (count * 3 > pack.length) throw new PackError('truncated');
  const bodyEnd = pack.length - hl;
  const trailer = pack.subarray(bodyEnd);
  const sum = await digest(limits.format === 'sha1' ? 'SHA-1' : 'SHA-256', pack.subarray(0, bodyEnd));
  for (let i = 0; i < hl; i++) if (sum[i] !== trailer[i]) throw new PackError('bad_checksum');

  const body = pack.subarray(0, bodyEnd);
  let inflated = 0;
  const charge = (n: number): void => {
    inflated += n;
    if (inflated > limits.maxInflatedBytes) throw new PackError('too_large');
  };

  const entries: RawEntry[] = [];
  const byOffset = new Map<number, RawEntry>();
  let at = 12;
  for (let i = 0; i < count; i++) {
    const offset = at;
    const h = readVarintSize(pack, at);
    at = h.next;
    const entry: RawEntry = { offset, kind: h.type, data: null, size: h.size };
    if (h.type === 6) {
      const o = readOfs(pack, at);
      at = o.next;
      if (o.offset <= 0 || o.offset > offset - 12) throw new PackError('bad_delta');
      entry.baseOffset = offset - o.offset;
    } else if (h.type === 7) {
      if (at + hl > bodyEnd) throw new PackError('truncated');
      entry.baseOid = toHex(pack.subarray(at, at + hl));
      at += hl;
    } else if (!(h.type in TYPE_NAMES)) {
      throw new PackError('bad_header');
    }
    // the declared size is charged BEFORE inflating, so a header that promises a gigabyte stops here
    charge(h.size);
    const keep = h.size <= limits.maxObjectBytes;
    const r = inflateZlib(body, at, h.size, keep);
    at = r.end;
    entry.data = r.output;
    entries.push(entry);
    byOffset.set(offset, entry);
  }
  if (at !== bodyEnd) throw new PackError('trailing_data');

  const objects = new Map<string, PackObject>();
  let skipped = 0;
  let deltas = 0;
  let deepest = 0;
  const byOid = new Map<string, RawEntry>(); // resolved whole objects and delta results, for REF_DELTA bases

  const settle = async (e: RawEntry, type: ObjectType, result: Uint8Array | null, depth: number): Promise<void> => {
    e.type = type;
    e.result = result;
    e.depth = depth;
    if (result === null) {
      skipped++;
      return;
    }
    const id = await objectId(limits.format, type, result);
    if (!objects.has(id)) objects.set(id, { type, data: result });
    byOid.set(id, e);
  };

  // whole objects first
  for (const e of entries) {
    if (e.kind >= 1 && e.kind <= 4) await settle(e, TYPE_NAMES[e.kind] as ObjectType, e.data, 0);
  }
  // then deltas, until no more can be resolved; what is left has a missing base or sits in a cycle
  let pending = entries.filter((e) => e.kind === 6 || e.kind === 7);
  deltas = pending.length;
  while (pending.length > 0) {
    const stillPending: RawEntry[] = [];
    let progress = false;
    for (const e of pending) {
      const base = e.kind === 6 ? byOffset.get(e.baseOffset as number) : byOid.get(e.baseOid as string);
      // an OFS_DELTA base is an earlier object of this pack (checked when it was read); a REF_DELTA base may be a delta not resolved yet
      if (base === undefined && e.kind === 6) throw new PackError('bad_delta');
      if (base === undefined || base.type === undefined) {
        stillPending.push(e);
        continue;
      }
      const depth = (base.depth as number) + 1;
      if (depth > limits.maxDeltaDepth) throw new PackError('delta_too_deep');
      if (depth > deepest) deepest = depth;
      if (e.data === null || base.result === null || base.result === undefined) {
        // the delta or its base was too big to keep: the result cannot be built; it counts as skipped
        await settle(e, base.type, null, depth);
        progress = true;
        continue;
      }
      const sizes = deltaSizes(e.data);
      charge(sizes.resultSize);
      if (sizes.resultSize > limits.maxObjectBytes) {
        await settle(e, base.type, null, depth);
      } else {
        await settle(e, base.type, applyDelta(base.result, e.data), depth);
      }
      progress = true;
    }
    if (!progress) throw new PackError('bad_delta'); // a cycle: every remaining delta waits for another
    pending = stillPending;
  }
  return { objects, skipped, stats: { objects: count, inflatedBytes: inflated, deltas, maxDeltaDepth: deepest } };
}
