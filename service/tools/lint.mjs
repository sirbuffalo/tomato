// Lint for the rules of the common brief that the type checker cannot see. `npm run lint`.
// Small on purpose (freeze less, depend on less): a file, a regular expression and a reason for each rule.
// Comments and the text of strings that look like prose are not scanned; a rule is a line-level check.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLOCK_FILE = 'src/adapters/system-clock.ts';
const RANDOM_FILE = 'src/adapters/system-random.ts';

/** Each rule: where it applies (not), what it flags, and why. `allow` lists the files that may do the thing. */
export const RULES = [
  { id: 'clock', re: /\b(Date\.now|new Date|performance\.now)\s*\(/, allow: [CLOCK_FILE], why: 'time goes through the Clock seam (src/seams/clock.ts)' },
  { id: 'random', re: /\b(Math\.random|crypto\.getRandomValues|crypto\.randomUUID)\s*\(/, allow: [RANDOM_FILE], why: 'randomness goes through the Random seam (src/seams/random.ts)' },
  { id: 'fetch', re: /(^|[^.\w$])fetch\s*\(|\bglobalThis\.fetch\b/, skip: /^\s*(async\s+)?fetch\s*\([^)]*\)\s*\{/, allow: ['src/deps.ts'], allowDirs: ['src/adapters/'], why: 'every outside call goes through an interface; only an adapter or the wiring in deps.ts may touch fetch' },
  { id: 'console', re: /\bconsole\./, allow: ['src/log.ts'], why: 'logging goes through src/log.ts, which keeps personal data out' },
  { id: 'eval', re: /\beval\s*\(|\bnew Function\s*\(|(^|[^.\w$])import\s*\(/, allow: [], why: 'no eval, no dynamic import (the verifier runs no code, and no module loads by a computed name)' },
  { id: 'any', re: /:\s*any\b|\bas any\b|<any>/, allow: [], why: 'strict TypeScript: no any' },
  { id: 'ts-ignore', re: /@ts-ignore|@ts-nocheck/, raw: true, allow: [], why: 'strict TypeScript: no ts-ignore, not even in a comment' },
  { id: 'process', re: /\bprocess\.env\b/, allow: [], why: 'configuration comes from Env and the settings table, never from process.env' },
];

function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .split('\n')
    .map((l) => l.replace(/(^|[^:'"`\\])\/\/.*$/, '$1'))
    .join('\n');
}

/** Returns a list of `path:line: [rule] why`. `rel` is the path relative to the project root, with `/`. */
export function lintFile(rel, text) {
  const out = [];
  const stripped = stripComments(text).split('\n');
  const raw = text.split('\n');
  for (const rule of RULES) {
    if (rule.allow.includes(rel) || (rule.allowDirs ?? []).some((d) => rel.startsWith(d))) continue;
    (rule.raw ? raw : stripped).forEach((line, i) => {
      if (rule.skip && rule.skip.test(line)) return;
      if (rule.re.test(line)) out.push(`${rel}:${i + 1}: [${rule.id}] ${rule.why}`);
    });
  }
  return out;
}

function walk(dir, rel) {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(dir, r));
    else if (/\.(ts|mts)$/.test(e.name)) out.push(r);
  }
  return out;
}

/** S10: bound parameters only. A `.prepare(` whose text is built (a `${...}` in a template, or a `+`) is flagged; whole-file because a template spans lines. */
export function lintSql(rel, text) {
  const out = [];
  const stripped = stripComments(text);
  const re = /\.prepare\(\s*(`[^`]*`|'[^']*'|"[^"]*"|[^)]*)\s*([+),])/g;
  for (const m of stripped.matchAll(re)) {
    const arg = m[1];
    const line = stripped.slice(0, m.index).split('\n').length;
    if ((arg.startsWith('`') && arg.includes('${')) || m[2] === '+' || (!/^[`'"]/.test(arg))) out.push(`${rel}:${line}: [sql] a built SQL string: use a literal and bound parameters (S10)`);
  }
  return out;
}

export function lintProject(root) {
  const out = [];
  for (const rel of walk(root, 'src')) {
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    out.push(...lintFile(rel, text), ...lintSql(rel, text));
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const problems = lintProject(root);
  for (const p of problems) console.error(p);
  console.log(problems.length === 0 ? 'lint: ok' : `lint: ${problems.length} problem(s)`);
  process.exit(problems.length === 0 ? 0 : 1);
}
