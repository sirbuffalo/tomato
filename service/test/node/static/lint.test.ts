import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript module without types
import { lintFile, lintProject, lintSql } from '../../../tools/lint.mjs';

const lint = lintFile as (rel: string, text: string) => string[];
const ROOT = path.resolve(import.meta.dirname, '../../..');

describe('lint (the rules the type checker cannot see)', () => {
  it('passes on src/', () => {
    expect((lintProject as (r: string) => string[])(ROOT)).toEqual([]);
  });

  it.each([
    ['clock', 'const t = Date.now();'],
    ['clock', 'const d = new Date();'],
    ['random', 'const r = Math.random();'],
    ['random', 'crypto.getRandomValues(buf);'],
    ['fetch', 'const r = await fetch("x");'],
    ['fetch', 'const f = globalThis.fetch;'],
    ['console', 'console.log("x");'],
    ['eval', 'eval("1")'],
    ['eval', 'const m = await import("./x");'],
    ['any', 'const x: any = 1;'],
    ['ts-ignore', '// @ts-ignore\nconst x = 1;'],
    ['process', 'const a = process.env.X;'],
  ])('flags [%s] in %s', (rule, code) => {
    const found = lint('src/routes/x.ts', code);
    expect(found.some((l) => l.includes(`[${rule}]`)), code).toBe(true);
  });

  it('allows each thing only in its own file', () => {
    expect(lint('src/adapters/system-clock.ts', 'Date.now()')).toEqual([]);
    expect(lint('src/adapters/system-random.ts', 'crypto.getRandomValues(b)')).toEqual([]);
    expect(lint('src/adapters/cloudflare-turnstile.ts', 'await fetch(x)')).toEqual([]);
    expect(lint('src/deps.ts', 'fetch(i, n)')).toEqual([]);
    expect(lint('src/log.ts', 'console.log(l)')).toEqual([]);
    expect(lint('src/routes/x.ts', 'Date.now()')).not.toEqual([]);
  });

  it('ignores comments, method names that end in fetch, and member calls', () => {
    expect(lint('src/x.ts', '// Date.now() is not allowed\n/* console.log */ const a = 1;')).toEqual([]);
    expect(lint('src/index.ts', '  fetch(request, env, ctx) {\n    return 1;\n  },')).toEqual([]);
    expect(lint('src/x.ts', 'const r = deps.fetch(1); const g = gitFetcher.fetchTree(a); const p = prefetch(1);')).toEqual([]);
  });
});

describe('lint: bound parameters only (S10)', () => {
  const sql = lintSql as (rel: string, text: string) => string[];
  it.each([
    'db.prepare(`SELECT * FROM t WHERE a = ${x}`)',
    "db.prepare('SELECT * FROM t WHERE a = ' + x)",
    'db.prepare(query)',
    "db.prepare(\n  `SELECT ${cols} FROM t`,\n)",
  ])('flags %s', (code) => {
    expect(sql('src/x.ts', code).length).toBeGreaterThan(0);
  });
  it.each([
    "db.prepare('SELECT * FROM t WHERE a = ?').bind(x)",
    'db.prepare(`SELECT * FROM t\n WHERE a = ?1`).bind(x)',
    'db.prepare("INSERT INTO t (a) VALUES (?)")',
  ])('passes %s', (code) => {
    expect(sql('src/x.ts', code)).toEqual([]);
  });
});
