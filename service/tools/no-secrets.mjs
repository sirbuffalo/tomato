// The guard against a secret in the repository (common rule S5, architecture 25.2 rule 5): `checkNoSecrets(root)` returns a list of violations.
// It looks for a private-key block, a `.p8` or other key file, a token-shaped string and a secret-looking assignment, in every text file of the
// project, EXCEPT the committed TEST keys (public, and they say so in their names: `test/keys/*test-key*`). test/node/static/no-secrets.test.ts
// runs it on the project and on copies with each thing added, to show it fails when it should. (The history of the branch is checked once by
// `git log -p` at hand-back and stated in NOTES.md; a working-tree scan cannot see a secret that was added and removed.)

import fs from 'node:fs';
import path from 'node:path';

const SKIP_DIRS = new Set(['node_modules', '.wrangler', '.git']);
const SKIP_FILES = new Set(['package-lock.json']);
const KEY_FILE = /\.(p8|pem|key|p12|pfx|jks|keystore)$/i;
const TEXT_EXT = new Set(['.ts', '.mts', '.mjs', '.js', '.json', '.toml', '.sql', '.md', '.sh', '.txt', '.tom', '.env', '']);

/** The committed TEST keys: public, and the name says so. */
export function isTestKey(rel) {
  return /^test\/keys\/[^/]*test-key[^/]*$/i.test(rel);
}

/** Files that quote the patterns on purpose: this guard and its test. */
export const SELF_EXEMPT = new Set(['tools/no-secrets.mjs', 'test/node/static/no-secrets.test.ts']);

const RULES = [
  { id: 'private-key-block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, why: 'a private-key block' },
  { id: 'token-shaped', re: /\btsd_[A-Za-z0-9_-]{16,}/, why: 'a token-shaped string (tsd_ and a random body)' },
  { id: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}/, why: 'a bearer credential' },
  { id: 'aws-key', re: /\bAKIA[0-9A-Z]{16}\b/, why: 'an access key id' },
  { id: 'assignment', re: /[A-Za-z0-9_]*(secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?token)['"]?\s*[:=]\s*['"][^'"\s]{12,}['"]/i, why: 'a secret-looking assignment' },
  { id: 'long-opaque', re: /(?<![A-Za-z0-9+/_=-])(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[0-9])[A-Za-z0-9+/_-]{43,}={0,2}(?![A-Za-z0-9+/_=-])/, why: 'a long opaque string with letters of both cases and digits (a key or a token)' },
];

function walk(root, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (r === 'dist' && entry.isDirectory()) continue; // Generated local origin bundle. Its source is scanned.
    if (entry.isDirectory()) out.push(...walk(root, r));
    else if (entry.isFile()) out.push(r);
  }
  return out;
}

export function checkNoSecrets(root) {
  const problems = [];
  for (const rel of walk(root)) {
    if (SELF_EXEMPT.has(rel) || SKIP_FILES.has(path.basename(rel)) || isTestKey(rel)) continue;
    if (KEY_FILE.test(rel)) {
      problems.push(`${rel}: a key file (${path.extname(rel)}): keys are Worker secrets, never in the repository; a TEST key goes in test/keys/NAME-test-key.EXT`);
      continue;
    }
    if (!TEXT_EXT.has(path.extname(rel).toLowerCase()) && path.basename(rel) !== '.gitignore') continue;
    const text = fs.readFileSync(path.join(root, rel), 'utf8');
    text.split('\n').forEach((line, i) => {
      if (/public test value|test-key/i.test(line)) return;
      for (const rule of RULES) if (rule.re.test(line)) problems.push(`${rel}:${i + 1}: [${rule.id}] ${rule.why}`);
    });
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const problems = checkNoSecrets(path.resolve(path.dirname(new URL(import.meta.url).pathname), '..'));
  for (const p of problems) console.error(p);
  console.log(problems.length === 0 ? 'no-secrets: ok' : `no-secrets: ${problems.length} problem(s)`);
  process.exit(problems.length === 0 ? 0 : 1);
}
