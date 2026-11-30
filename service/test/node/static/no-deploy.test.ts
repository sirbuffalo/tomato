// Section 19: "A guard against doing the wrong thing". This test passes on the project as it is, and each case below
// shows that it FAILS when something forbidden is added (acceptance 4 of the stage 0 brief).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript module without types
import { checkNoDeploy } from '../../../tools/no-deploy.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const check = checkNoDeploy as (root: string) => string[];

let work: string;
beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'no-deploy-'));
});
afterAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

/** A copy of the project's guarded files (not node_modules), for a case to change one thing in. */
function copyProject(name: string): string {
  const dir = path.join(work, name);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (const f of ['package.json', 'wrangler.toml', '.gitignore', 'src/index.ts']) fs.copyFileSync(path.join(ROOT, f), path.join(dir, f));
  return dir;
}
function editJson(dir: string, f: (p: { scripts: Record<string, string> } & Record<string, unknown>) => void) {
  const p = path.join(dir, 'package.json');
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  f(j);
  fs.writeFileSync(p, JSON.stringify(j, null, 2));
}
function appendTo(dir: string, file: string, text: string) {
  fs.appendFileSync(path.join(dir, file), '\n' + text + '\n');
}

describe('no-deploy guard', () => {
  it('passes on the project as it is', () => {
    expect(check(ROOT)).toEqual([]);
  });

  it('has no deploy, publish or --remote script in package.json today', () => {
    const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts as Record<string, string>;
    expect(Object.keys(scripts).filter((k) => /deploy|publish|release/i.test(k))).toEqual([]);
    expect(Object.values(scripts).join('\n')).not.toMatch(/--remote|wrangler deploy|wrangler publish/);
  });

  it('passes on a copy (so the cases below fail only for what they add)', () => {
    expect(check(copyProject('clean'))).toEqual([]);
  });

  it.each([
    ['a script named deploy', (j: { scripts: Record<string, string> }) => (j.scripts.deploy = 'echo hi'), /named|forbidden/],
    ['wrangler deploy', (j: { scripts: Record<string, string> }) => (j.scripts.ship_it = 'wrangler deploy'), /wrangler deploy/],
    ['--remote', (j: { scripts: Record<string, string> }) => (j.scripts.dev = 'wrangler dev --remote'), /--remote/],
    ['wrangler dev without --local', (j: { scripts: Record<string, string> }) => (j.scripts.dev = 'wrangler dev'), /--local/],
    ['wrangler login', (j: { scripts: Record<string, string> }) => (j.scripts.setup = 'wrangler login'), /wrangler login/],
    ['wrangler secret put', (j: { scripts: Record<string, string> }) => (j.scripts.setup = 'wrangler secret put X'), /wrangler secret/],
    ['wrangler d1 without --local', (j: { scripts: Record<string, string> }) => (j.scripts.mig = 'wrangler d1 migrations apply DB'), /wrangler d1/],
    ['npm publish', (j: { scripts: Record<string, string> }) => (j.scripts.pub = 'npm publish'), /npm publish/],
  ])('fails when package.json gets %s', (_name, change, expected) => {
    const dir = copyProject('script-' + Math.random().toString(36).slice(2));
    editJson(dir, change);
    const v = check(dir);
    expect(v.length).toBeGreaterThan(0);
    expect(v.join('\n')).toMatch(expected);
  });

  it('allows `wrangler deploy --dry-run` (stage 11) and `wrangler d1 ... --local`', () => {
    const dir = copyProject('dry');
    editJson(dir, (j) => {
      j.scripts.bundle = 'wrangler deploy --dry-run --outdir dist';
      j.scripts.migrate = 'wrangler d1 migrations apply DB --local';
    });
    expect(check(dir)).toEqual([]);
  });

  it.each([
    ['an account_id', 'account_id = "0123456789abcdef0123456789abcdef"', /account_id/],
    ['a zone id', 'zone_id = "x"', /zone_id/],
    ['a route', 'route = "seeds.example.test/*"', /route/],
    ['workers_dev = true', 'workers_dev = true', /workers_dev/],
    ['a real database id', '[[d1_databases]]\nbinding = "X"\ndatabase_id = "5f3e1c2a-9b7d-4e8a-8c1d-2a3b4c5d6e7f"', /database_id/],
    ['a real bucket name', '[[r2_buckets]]\nbinding = "Y"\nbucket_name = "tomato-seeds-index"', /bucket_name/],
  ])('fails when wrangler.toml gets %s', (_name, text, expected) => {
    const dir = copyProject('wr-' + Math.random().toString(36).slice(2));
    appendTo(dir, 'wrangler.toml', text);
    expect(check(dir).join('\n')).toMatch(expected);
  });

  it.each([
    ['a workers.dev address', 'const u = "https://tomato-seeds.example.workers.dev/x";', /workers\.dev/],
    ['the Cloudflare API', 'const u = "https://api.cloudflare.com/client/v4/accounts";', /cloudflare\.com URL/],
    ['the Cloudflare dashboard', 'const u = "https://dash.cloudflare.com/";', /cloudflare\.com URL/],
    ['a private key block', 'const k = `-----BEGIN ' + 'PRIVATE KEY-----`;', /private key/],
    ['an API token assignment', 'const t = "CLOUDFLARE_API_TOKEN=abc";', /credential/],
  ])('fails when a source file gets %s', (_name, line, expected) => {
    const dir = copyProject('src-' + Math.random().toString(36).slice(2));
    appendTo(dir, 'src/index.ts', line);
    expect(check(dir).join('\n')).toMatch(expected);
  });

  it('allows the documented Cloudflare URLs: Turnstile siteverify and the docs', () => {
    const dir = copyProject('ok-urls');
    appendTo(dir, 'src/index.ts', '// https://developers.cloudflare.com/turnstile/\nconst u = "https://challenges.cloudflare.com/turnstile/v0/siteverify";');
    expect(check(dir)).toEqual([]);
  });

  it('fails when a .dev.vars or .env file exists, or .gitignore stops ignoring .dev.vars', () => {
    const a = copyProject('devvars');
    fs.writeFileSync(path.join(a, '.dev.vars'), 'X=1\n');
    expect(check(a).join('\n')).toMatch(/\.dev\.vars/);
    const b = copyProject('env');
    fs.writeFileSync(path.join(b, '.env'), 'X=1\n');
    expect(check(b).join('\n')).toMatch(/env file/);
    const c = copyProject('gitignore');
    fs.writeFileSync(path.join(c, '.gitignore'), 'node_modules/\n');
    expect(check(c).join('\n')).toMatch(/\.gitignore/);
  });
});
