// Regenerates test/vectors/*.json from the repository's own Tomato code (see tools/make_vectors.tom).
//   TOMATO=/path/to/tomato  node tools/make-vectors.mjs        (or: npm run vectors)
// TOMATO is a `tomato` that can compile (it needs clang) and that can read the repository's compiler sources: the one built from
// compiler/bootstrap/tomato.ll (docs: compiler/bootstrap/README.md, one clang command) or any release new enough to parse them.
// The sources the script imports (compiler/src/*.tom) are COPIED next to a copy of the script in a temporary folder, because a Tomato
// module is found next to the program; nothing in the repository is changed except test/vectors/.
// Node only: no shell is started (the repository holds no shell file), `tomato` is run with an argument list.
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const tomato = process.env.TOMATO !== undefined && process.env.TOMATO !== '' ? process.env.TOMATO : 'tomato';
const work = mkdtempSync(path.join(tmpdir(), 'make-vectors-'));
try {
  const sources = path.join(root, 'compiler', 'src');
  const tom = readdirSync(sources).filter((f) => f.endsWith('.tom'));
  if (tom.length === 0) throw new Error(`no .tom file in ${sources}`);
  for (const f of tom) copyFileSync(path.join(sources, f), path.join(work, f));
  copyFileSync(path.join(here, 'make_vectors.tom'), path.join(work, 'make_vectors.tom'));
  mkdirSync(path.join(work, 'out'));
  execFileSync(tomato, ['run', 'make_vectors.tom'], { cwd: work, stdio: 'inherit' });
  const made = readdirSync(path.join(work, 'out')).filter((f) => f.endsWith('.json'));
  if (made.length === 0) throw new Error('make_vectors.tom wrote no .json file');
  const dest = path.join(here, '..', 'test', 'vectors');
  mkdirSync(dest, { recursive: true });
  for (const f of made) copyFileSync(path.join(work, 'out', f), path.join(dest, f));
  process.stdout.write(`wrote ${made.length} files to ${path.relative(process.cwd(), dest) || '.'}\n`);
} catch (e) {
  process.stderr.write(`make-vectors: ${e instanceof Error ? e.message : String(e)}\n`);
  process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
