// The code and docs/seed-registry-architecture.md must agree (common rule 10). These tests read the document.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CRON_BACKUP, CRON_HOUSEKEEPING, CRON_TICK } from '../../../src/cron';
import { TABLE_BOUNDS } from '../../../src/db/limits';
import { isErrorCode } from '../../../src/error-codes';
import { SETTING_DEFS, SETTING_KEYS } from '../../../src/settings';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const DOC = fs.readFileSync(path.join(ROOT, '..', 'docs', 'seed-registry-architecture.md'), 'utf8');

function section(heading: string): string {
  const start = DOC.indexOf(heading);
  expect(start, heading).toBeGreaterThan(-1);
  const next = DOC.indexOf('\n## ', start + heading.length);
  return DOC.slice(start, next === -1 ? undefined : next);
}

const PROVIDERS = ['github', 'gitlab', 'google', 'apple', 'microsoft'];

/** The setting names of a table cell as the code spells them: PROVIDER is each of the five, `.HOST` is the plain key, `.x` continues the name before it. */
function expandNames(names: string[]): string[] {
  const out: string[] = [];
  let last = '';
  for (const raw of names) {
    let n = raw;
    if (n.startsWith('.')) n = last.slice(0, last.lastIndexOf('.')) + n;
    else last = n;
    if (n.endsWith('.HOST')) n = n.slice(0, -5);
    // Apple can never link by a verified email (10.4), so it has no such setting
    // Apple's client id is its Services ID (`signin.apple.services_id`), so it has no `client_id` setting either
    if (n.includes('PROVIDER')) out.push(...PROVIDERS.filter((p) => !(p === 'apple' && (n.includes('link_by_verified_email') || n.endsWith('.client_id')))).map((p) => n.replace('PROVIDER', p)));
    else out.push(n);
  }
  return out;
}

function settingRows(heading: string): Array<{ names: string[]; dflt: string }> {
  return section(heading)
    .split('\n')
    .filter((l) => /^\| `/.test(l))
    .map((l) => l.split('|').map((c) => c.trim()))
    .map((cells) => ({ names: expandNames([...(cells[1] ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1] as string)), dflt: cells[2] ?? '' }));
}

// section 17 is the table of settings, section 29 the table of limits (Davis, 2026-11-29): both name settings that must exist with a default in code
describe.each([
  ['## 17. Settings', 20],
  ['## 29. Limits and storage budget', 40],
])('settings table of %s', (heading, atLeast) => {
  const rows = settingRows(heading);

  it('finds the rows of the table', () => {
    expect(rows.flatMap((r) => r.names).length).toBeGreaterThan(atLeast);
  });

  it('every setting named in the section exists in code with a default (a `.*` name is a prefix)', () => {
    const missing: string[] = [];
    for (const { names } of rows)
      for (const n of names) {
        if (n.endsWith('.*')) {
          if (!SETTING_KEYS.some((k) => k.startsWith(n.slice(0, -1)))) missing.push(n);
        } else if (!(n in SETTING_DEFS)) missing.push(n);
      }
    expect(missing).toEqual([]);
  });

  it('where the table gives plain numbers for the names of a row, the code default is the same number', () => {
    let compared = 0;
    const wrong: string[] = [];
    for (const { names, dflt } of rows) {
      const noParens = dflt.replace(/\([^)]*\)/g, '');
      if (/[A-Za-z]/.test(noParens) || names.some((n) => n.endsWith('.*'))) continue;
      const nums = [...noParens.matchAll(/\d{1,3}(?:,\d{3})+|\d+/g)].map((m) => Number(m[0].replace(/,/g, '')));
      if (nums.length !== names.length) continue;
      names.forEach((n, i) => {
        const d = (SETTING_DEFS as Record<string, { default: unknown }>)[n]?.default;
        if (d !== nums[i]) wrong.push(`${n}: code ${String(d)}, document ${String(nums[i])}`);
        compared++;
      });
    }
    expect(wrong).toEqual([]);
    expect(compared).toBeGreaterThan(atLeast / 2);
  });
});

describe('the limits of section 29 against src/db/limits.ts', () => {
  const doc29 = section('## 29. Limits and storage budget');
  const doc17 = section('## 17. Settings');

  it('every setting a table\'s bound names appears in section 17 or section 29', () => {
    const missing: string[] = [];
    for (const [table, b] of Object.entries(TABLE_BOUNDS)) for (const k of b.settings ?? []) if (![doc29, doc17].some((d) => d.includes('`' + k + '`') || (k.startsWith('rate.') && d.includes('`rate.*`')))) missing.push(`${table}: ${k}`);
    expect(missing).toEqual([]);
  });

  it('every error code section 29 names is in the code table', () => {
    const codes = [...doc29.matchAll(/\|\s*`([a-z_]+)`(?:, `([a-z_]+)`)*\s*\|[^\n]*$/gm)];
    void codes;
    const named = new Set<string>();
    for (const line of doc29.split('\n').filter((l) => l.startsWith('|'))) {
      const cells = line.split('|').map((c) => c.trim());
      // the error-code column is the 4th of the count table (29.2); a code is a snake_case word in backticks that is not a setting or a table
      if (cells.length > 6 && cells[4] && /^`/.test(cells[4])) for (const m of cells[4].matchAll(/`([a-z_]+)`/g)) named.add(m[1] as string);
    }
    expect(named.size).toBeGreaterThan(15);
    const missing = [...named].filter((c) => !isErrorCode(c));
    expect(missing).toEqual([]);
  });

  it('names every group and says seed code is not limited', () => {
    expect(doc29).toContain('Group A');
    expect(doc29).toContain('Group B');
    expect(doc29).toContain('no limit');
    expect(DOC).toContain('(12) **Limits on everything');
  });
});

describe('wrangler.toml against the code and the document', () => {
  const toml = fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8');

  it('has the three Cron Triggers that src/cron.ts tells apart, and section 3 says three entry points', () => {
    const crons = [...(/crons\s*=\s*\[([\s\S]*?)\]/.exec(toml)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(crons).toEqual([CRON_TICK, CRON_HOUSEKEEPING, CRON_BACKUP]);
  });

  it('declares the bindings of the brief: D1 DB, R2 INDEX and BACKUPS, Queue JOBS, ENVIRONMENT', () => {
    expect(toml).toMatch(/\[\[d1_databases\]\][\s\S]*binding = "DB"/);
    expect(toml).toMatch(/\[\[r2_buckets\]\]\s*\nbinding = "INDEX"/);
    expect(toml).toMatch(/\[\[r2_buckets\]\]\s*\nbinding = "BACKUPS"/);
    expect(toml).toMatch(/\[\[queues\.producers\]\]\s*\nbinding = "JOBS"/);
    expect(toml).toMatch(/\[vars\][\s\S]*ENVIRONMENT = "development"/);
    expect(toml).not.toMatch(/^\s*account_id/m);
  });
});

describe('API.md against section 7', () => {
  const api = fs.readFileSync(path.join(ROOT, 'API.md'), 'utf8');
  const sec7 = section('## 7. The write endpoints');
  const tableRows = sec7.split('\n').filter((l) => /^\| `(GET|POST|PUT|DELETE)/.test(l));

  // The endpoints of section 7, one entry per method and path. A new row in the document fails the next test.
  const ENDPOINTS = [
    'POST /api/v1/seeds',
    'POST /api/v1/seeds/OWNER/NAME/refresh',
    'POST /api/v1/ask',
    'GET /api/v1/seeds/OWNER/NAME',
    'GET /api/v1/seeds/OWNER/NAME/versions/V',
    'GET /api/v1/seeds/OWNER/NAME/dependents',
    'PUT /api/v1/seeds/OWNER/NAME/source',
    'DELETE /api/v1/seeds/OWNER/NAME',
    'POST /api/v1/seeds/OWNER/NAME/versions/V/yank',
    'DELETE /api/v1/seeds/OWNER/NAME/versions/V/yank',
    'POST /api/v1/names',
    'GET /api/v1/names',
    'DELETE /api/v1/names',
    'POST /api/v1/verification',
    'POST /api/v1/reports',
    'GET /api/v1/challenge',
    'POST /api/v1/device',
    'POST /api/v1/device/token',
    'GET /api/v1/tokens',
    'POST /api/v1/tokens',
    'DELETE /api/v1/tokens',
    'GET /api/v1/me',
  ];

  it('section 7 has the 15 table rows API.md was written from', () => {
    expect(tableRows).toHaveLength(15);
  });

  it.each(ENDPOINTS)('API.md describes %s', (endpoint) => {
    expect(api).toContain('`' + endpoint + '`');
  });

  it('API.md names the idempotency header, the error shape and the 25-seed refusal', () => {
    expect(api).toContain('Idempotency-Key');
    expect(api).toContain('"error"');
    expect(api).toContain('package_cap_reached');
  });
});

describe('error codes against API.md', () => {
  const api = fs.readFileSync(path.join(ROOT, 'API.md'), 'utf8');
  it('every code in the error table of API.md is in src/error-codes.ts', () => {
    const rows = api.split('\n').filter((l) => /^\| \d{3} \| `/.test(l));
    expect(rows.length).toBeGreaterThan(15);
    const missing: string[] = [];
    for (const row of rows) for (const m of (row.split('|')[2] ?? '').matchAll(/`([a-z_]+)`/g)) if (!isErrorCode(m[1] as string)) missing.push(m[1] as string);
    expect(missing).toEqual([]);
  });
  it('every reason code API.md lists is in the table', () => {
    const para = /reason codes\*\* that[\s\S]*?\n\n/.exec(api)?.[0] ?? '';
    const codes = [...para.matchAll(/`([a-z_]+)`/g)].map((m) => m[1] as string);
    expect(codes.length).toBeGreaterThan(8);
    expect(codes.filter((c) => !isErrorCode(c))).toEqual([]);
  });
});
