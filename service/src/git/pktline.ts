// git's pkt-line framing (gitprotocol-common): four hex digits give the length including themselves; 0000 flush, 0001 delimiter,
// 0002 response-end. Strict: a bad length, a length over 65520 or a truncated line is an error, never a guess.
import { utf8 } from './bytes';

export class PktError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PktError';
  }
}

export type Pkt = { kind: 'data'; data: Uint8Array } | { kind: 'flush' } | { kind: 'delim' } | { kind: 'end' };

export const MAX_PKT_DATA = 65516; // the 4-byte header plus this is 65520 bytes
export const FLUSH = utf8.encode('0000');
export const DELIM = utf8.encode('0001');

export function pkt(text: string | Uint8Array): Uint8Array {
  const body = typeof text === 'string' ? utf8.encode(text) : text;
  if (body.length > MAX_PKT_DATA) throw new PktError('a pkt-line is at most 65516 bytes of data');
  const head = utf8.encode((body.length + 4).toString(16).padStart(4, '0'));
  const out = new Uint8Array(4 + body.length);
  out.set(head, 0);
  out.set(body, 4);
  return out;
}

/** Splits a whole buffer into pkt-lines. `maxPkts` bounds the work (a hostile body of millions of tiny lines). */
export function parsePkts(buf: Uint8Array, maxPkts: number): Pkt[] {
  const out: Pkt[] = [];
  let at = 0;
  while (at < buf.length) {
    if (out.length >= maxPkts) throw new PktError('too many pkt-lines');
    if (at + 4 > buf.length) throw new PktError('truncated pkt-line header');
    let len = 0;
    for (let i = 0; i < 4; i++) {
      const c = buf[at + i] as number;
      const v = c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : -1; // lowercase hex only, as git writes it
      if (v < 0) throw new PktError('bad pkt-line length');
      len = len * 16 + v;
    }
    if (len === 0) out.push({ kind: 'flush' });
    else if (len === 1) out.push({ kind: 'delim' });
    else if (len === 2) out.push({ kind: 'end' });
    else if (len < 4) throw new PktError('bad pkt-line length');
    else {
      if (len > 65520) throw new PktError('pkt-line over 65520 bytes');
      if (at + len > buf.length) throw new PktError('truncated pkt-line');
      out.push({ kind: 'data', data: buf.subarray(at + 4, at + len) });
    }
    at += len === 0 || len === 1 || len === 2 ? 4 : len;
  }
  return out;
}

/** The text of a data pkt without its trailing newline. */
export function lineText(data: Uint8Array): string {
  let end = data.length;
  if (end > 0 && data[end - 1] === 10) end--;
  let s = '';
  for (let i = 0; i < end; i++) s += String.fromCharCode(data[i] as number);
  return s;
}
