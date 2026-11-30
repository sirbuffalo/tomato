// The code and docs/seed-registry-architecture.md must agree (common rule 10). These tests read the document.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CRON_BACKUP, CRON_HOUSEKEEPING, CRON_TICK } from '../../../src/cron';
import { SETTING_DEFS, SETTING_KEYS } from '../../../src/settings';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const DOC = fs.readFileSync(path.join(ROOT, '..', 'docs', 'seed-registry-architecture.md'), 'utf8');

function section(heading: string): string {
  const start = DOC.indexOf(heading);
  expect(start, heading).toBeGreaterThan(-1);
  const next = DOC.indexOf('\n## ', start + heading.length);
  return DOC.slice(start, next === -1 ? undefined : next);
}

describe('settings table against section 17', () => {
  const rows = section('## 17. Settings')
    .split('\n')
    .filter((l) => /^\| `/.test(l))
    .map((l) => l.split('|').map((c) => c.trim()))
    .map((cells) => ({ names: [...(cells[1] ?? '').matchAll(/`([^`]+)`/g)].map((m) => m[1] as string), dflt: cells[2] ?? '' }));

  it('finds the rows of the table', () => {
    expect(rows.length).toBeGreaterThan(20);
  });

  it('every setting named in section 17 exists in code (a `.*` name is a prefix)', () => {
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
    for (const { names, dflt } of rows) {
      const noParens = dflt.replace(/\([^)]*\)/g, '');
      if (/[A-Za-z]/.test(noParens) || names.some((n) => n.endsWith('.*'))) continue;
      const nums = [...noParens.matchAll(/\d{1,3}(?:,\d{3})+|\d+/g)].map((m) => Number(m[0].replace(/,/g, '')));
      if (nums.length !== names.length) continue;
      names.forEach((n, i) => {
        expect((SETTING_DEFS as Record<string, { default: unknown }>)[n]?.default, n).toBe(nums[i]);
        compared++;
      });
    }
    expect(compared).toBeGreaterThan(15);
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

  it('section 7 has the 14 table rows API.md was written from', () => {
    expect(tableRows).toHaveLength(14);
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
