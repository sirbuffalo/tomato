// Makes test/vectors/seed-hash.json: trees and their seed hash v1, computed TWO independent ways, which must agree or this script fails:
//   1. the repository's own `tomato seed hash FOLDER` (the client's implementation, in Tomato);
//   2. a loop of `sha256sum` over the files, the lines built here (sorted bytewise, mode 755 or 644, a top-level builds/ left out), and
//      `sha256sum` of the lines (design section 6 says the hash "is small enough to cross-check with sha256sum and a loop").
// (File contents are stored as hex in lines of 40 digits: the repository's secret scan reads a long unbroken run as a possible key, and slowly.)
// The TypeScript `seedHashV1` (src/seed/hash.ts) is then tested against the file (test/unit/seed-hash.test.ts). No shell: execFileSync only.
//
//   TOMATO=/path/to/tomato node tools/make-hash-vectors.mjs      (run from anywhere; the compiler needs `std/` beside it: use one built in the checkout)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const tomato = process.env.TOMATO ?? 'tomato';

const text = (s) => Buffer.from(s, 'utf8');
const bytes256 = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
const many = Array.from({ length: 40 }, (_, i) => ({ path: `src/m${String(i).padStart(2, '0')}.tom`, content: text(`def f${i}() -> int:\n    return ${i}\n`) }));

const FIXTURES = [
  { name: 'one file', files: [{ path: 'tomato.toml', content: text('[seed]\nname = "dave/thing"\n') }] },
  { name: 'an empty file and a one-byte file', files: [{ path: 'empty', content: Buffer.alloc(0) }, { path: 'one', content: text('x') }] },
  { name: 'an executable file', files: [{ path: 'run', content: text('#!/bin/sh\necho hi\n'), mode: '755' }, { path: 'plain', content: text('data\n') }] },
  { name: 'sort order is bytewise over the whole path', files: ['a-b', 'a.b', 'a/b', 'a/c/d', 'a0', 'B', 'Z', '_x', 'z'].map((p) => ({ path: p, content: text(`file ${p}\n`) })) },
  { name: 'a top-level builds/ is left out, a nested one is not', files: [{ path: 'builds/out', content: text('built\n') }, { path: 'builds/deep/x', content: text('x\n') }, { path: 'src/builds/y', content: text('y\n') }, { path: 'src/a.tom', content: text('a\n') }] },
  { name: 'UTF-8 names sort by their bytes', files: [{ path: 'é.txt', content: text('e acute\n') }, { path: '日本.txt', content: text('nihon\n') }, { path: 'z.txt', content: text('z\n') }, { path: 'Ω', content: text('omega\n') }] },
  { name: 'every byte value in one file', files: [{ path: 'all-bytes.bin', content: bytes256 }] },
  { name: 'spaces and double spaces in names', files: [{ path: 'a b', content: text('1\n') }, { path: 'a  b', content: text('2\n') }, { path: 'dir with space/f g', content: text('3\n') }] },
  { name: 'a dotfile and a file with no newline at the end', files: [{ path: '.gitignore', content: text('builds/\n') }, { path: 'LICENSE', content: text('MIT') }] },
  { name: 'a 300 KB file', files: [{ path: 'big.dat', content: Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 31 + (i >> 8)) & 255)) }] },
  { name: 'forty small modules', files: [{ path: 'tomato.toml', content: text('[seed]\n') }, ...many] },
  { name: 'line endings are bytes: CRLF and CR are not changed', files: [{ path: 'crlf.txt', content: text('a\r\nb\r\n') }, { path: 'cr.txt', content: text('a\rb\r') }] },
];

function sha256sum(input) {
  return execFileSync('sha256sum', [], { input }).toString().split(' ')[0];
}

function loopHash(dir, files) {
  const kept = files.filter((f) => !f.path.startsWith('builds/'));
  kept.sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  let lines = '';
  for (const f of kept) {
    const out = execFileSync('sha256sum', ['--', path.join(dir, f.path)]).toString().split(' ')[0];
    lines += `${out}  ${f.mode === '755' ? '755' : '644'}  ${f.path}\n`;
  }
  return `sha256:${sha256sum(Buffer.from(lines, 'utf8'))}`;
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hash-vectors-'));
const vectors = [];
try {
  for (const [i, fx] of FIXTURES.entries()) {
    const dir = path.join(work, `f${i}`);
    for (const f of fx.files) {
      const full = path.join(dir, f.path);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, f.content);
      fs.chmodSync(full, f.mode === '755' ? 0o755 : 0o644);
    }
    const fromTomato = execFileSync(tomato, ['seed', 'hash', dir], { cwd: root }).toString().trim();
    const fromLoop = loopHash(dir, fx.files);
    if (fromTomato !== fromLoop) throw new Error(`${fx.name}: tomato seed hash says ${fromTomato}, the sha256sum loop says ${fromLoop}`);
    vectors.push({ name: fx.name, files: fx.files.map((f) => ({ path: f.path, mode: f.mode === '755' ? '755' : '644', content_hex: f.content.toString('hex').match(/.{1,40}/g) ?? [] })), hash: fromTomato });
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
const out = path.join(here, '..', 'test', 'vectors', 'seed-hash.json');
fs.writeFileSync(out, `${JSON.stringify(vectors, null, 1)}\n`);
console.log(`wrote ${vectors.length} vectors to ${out}, each equal by tomato seed hash and by the sha256sum loop`);
