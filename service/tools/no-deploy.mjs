// The guard against doing the wrong thing (docs/seed-registry-architecture.md section 19, rule 1 of the common rules).
// `checkNoDeploy(root)` returns a list of violations; the test test/node/static/no-deploy.test.ts runs it on this
// project, and on copies with a deploy script, an account id, a real resource id and a Cloudflare URL added, to show
// that it fails when it should. There is NO deploy script in this project until Davis adds one himself; when he does,
// this guard fails and he changes it in the same commit.

import fs from 'node:fs';
import path from 'node:path';

/** URLs on cloudflare.com that the code may name: Turnstile's siteverify and Cloudflare's documentation. */
export const ALLOWED_CLOUDFLARE_URL_PREFIXES = [
  'https://challenges.cloudflare.com',  // Turnstile: its siteverify and the widget's origin in the CSP
  'https://developers.cloudflare.com/',
];

/** Files that quote the forbidden patterns on purpose (this guard, its test, the lint rules and their test). */
export const SELF_EXEMPT = new Set([
  'tools/no-deploy.mjs',
  'tools/lint.mjs',
  'test/node/static/no-deploy.test.ts',
  'test/node/static/lint.test.ts',
]);

const SKIP_DIRS = new Set(['node_modules', '.wrangler', '.git']);
const TEXT_EXT = new Set(['.ts', '.mts', '.mjs', '.js', '.json', '.toml', '.sql', '.md', '.sh', '.txt', '']);
const PLACEHOLDER_UUID = '00000000-0000-0000-0000-000000000000';

// wrangler subcommands that act on Cloudflare. `dev` and `types` are the only ones a script may run bare.
const REMOTE_SUBCOMMANDS = ['publish', 'login', 'logout', 'secret', 'delete', 'rollback', 'versions', 'triggers', 'pages', 'tail', 'whoami', 'deployments', 'init', 'generate', 'containers'];
const RESOURCE_SUBCOMMANDS = ['d1', 'r2', 'kv', 'queues', 'vectorize', 'hyperdrive', 'workflows', 'dispatch-namespace'];

function walk(root, rel = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walk(root, r));
    else if (entry.isFile()) out.push(r);
  }
  return out;
}

export function checkScripts(pkg) {
  const v = [];
  if (pkg.private !== true) v.push('package.json: must be "private": true (nothing here is ever published to npm)');
  if (pkg.publishConfig) v.push('package.json: publishConfig is forbidden');
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    const where = `package.json script "${name}"`;
    if (/^(deploy|publish|release|push|login|promote|ship|prepublish|postpublish)/i.test(name)) v.push(`${where}: a script with this name is forbidden (no deploy script until Davis adds one himself)`);
    if (/--remote\b/.test(cmd)) v.push(`${where}: --remote is forbidden`);
    if (/\bnpm\s+(publish|login|adduser|token)\b/.test(cmd)) v.push(`${where}: npm publish and login are forbidden`);
    // every wrangler invocation in the command line
    for (const m of cmd.matchAll(/\bwrangler\s+([a-z0-9-]+)([^&;|]*)/g)) {
      const sub = m[1];
      const rest = m[2] ?? '';
      if (sub === 'deploy') {
        if (!/--dry-run\b/.test(rest)) v.push(`${where}: "wrangler deploy" is forbidden except with --dry-run`);
      } else if (REMOTE_SUBCOMMANDS.includes(sub)) {
        v.push(`${where}: "wrangler ${sub}" is forbidden`);
      } else if (RESOURCE_SUBCOMMANDS.includes(sub)) {
        if (!/--local\b/.test(rest)) v.push(`${where}: "wrangler ${sub}" needs --local`);
      } else if (sub !== 'dev' && sub !== 'types') {
        v.push(`${where}: "wrangler ${sub}" is not on the list of allowed commands (dev, types)`);
      }
      if (sub === 'dev' && !/--local\b/.test(rest)) v.push(`${where}: "wrangler dev" must run with --local`);
    }
  }
  return v;
}

export function checkWrangler(text) {
  const v = [];
  const lines = text.split('\n');
  lines.forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (line === '' || line.startsWith('#')) return;
    const at = `wrangler.toml:${i + 1}`;
    const m = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (!m) return;
    const [, key, value] = m;
    if (['account_id', 'zone_id', 'zone_name', 'route', 'routes', 'custom_domain', 'pattern'].includes(key)) v.push(`${at}: "${key}" is forbidden (no account, no zone, no route)`);
    if (key === 'workers_dev' && /true/.test(value)) v.push(`${at}: workers_dev must be false`);
    if (key === 'preview_urls' && /true/.test(value)) v.push(`${at}: preview_urls must be false`);
    if (['database_id', 'preview_database_id', 'id', 'preview_id', 'namespace_id'].includes(key) && !value.includes(PLACEHOLDER_UUID) && !/PLACEHOLDER/i.test(value)) {
      v.push(`${at}: "${key}" is not a placeholder (${PLACEHOLDER_UUID} or a name with PLACEHOLDER)`);
    }
    if (['database_name', 'bucket_name', 'queue', 'dead_letter_queue'].includes(key) && !/placeholder/i.test(value)) {
      v.push(`${at}: "${key}" must contain placeholder (any case) (it would name a real resource)`);
    }
  });
  return v;
}

export function checkFileText(rel, text) {
  const v = [];
  if (SELF_EXEMPT.has(rel)) return v;
  for (const m of text.matchAll(/https?:\/\/[^\s"'`)<>\]]+/g)) {
    let host;
    try {
      host = new URL(m[0]).host.toLowerCase();
    } catch {
      continue;
    }
    if (host.endsWith('.workers.dev') || host === 'workers.dev') v.push(`${rel}: a workers.dev address (${host}) is forbidden`);
    else if (host === 'cloudflare.com' || host.endsWith('.cloudflare.com')) {
      if (!ALLOWED_CLOUDFLARE_URL_PREFIXES.some((p) => m[0].startsWith(p))) v.push(`${rel}: a cloudflare.com URL outside the documented list (${m[0]})`);
    }
  }
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) v.push(`${rel}: a private key block (only a test key whose file name says TEST_ONLY may be committed)`);
  if (/\bCLOUDFLARE_API_TOKEN\s*[=:]\s*\S/.test(text) || /\bCLOUDFLARE_ACCOUNT_ID\s*[=:]\s*\S/.test(text)) v.push(`${rel}: a Cloudflare credential variable is set`);
  return v;
}

export function checkNoDeploy(root) {
  const v = [];
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) return ['package.json: missing'];
  v.push(...checkScripts(JSON.parse(fs.readFileSync(pkgPath, 'utf8'))));

  const wr = path.join(root, 'wrangler.toml');
  if (fs.existsSync(wr)) v.push(...checkWrangler(fs.readFileSync(wr, 'utf8')));
  else v.push('wrangler.toml: missing');

  const files = walk(root);
  for (const rel of files) {
    const base = path.basename(rel);
    if (base === '.dev.vars' || base.startsWith('.dev.vars.')) v.push(`${rel}: a .dev.vars file holds secrets and must not exist here`);
    if (base === '.env' || base.startsWith('.env.')) v.push(`${rel}: an env file must not exist here`);
    if (!TEXT_EXT.has(path.extname(base)) && base !== '.npmrc' && base !== '.gitignore') continue;
    if (base === 'package-lock.json') continue;
    v.push(...checkFileText(rel, fs.readFileSync(path.join(root, rel), 'utf8')));
  }
  const gi = path.join(root, '.gitignore');
  if (!fs.existsSync(gi) || !/^\.dev\.vars/m.test(fs.readFileSync(gi, 'utf8'))) v.push('.gitignore: must ignore .dev.vars');
  return v;
}
