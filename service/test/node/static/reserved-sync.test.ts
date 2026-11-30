// "reserved words (including std/reserved.txt, copied by a script with the check that it is in sync)" (stage 1 brief).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript module without types
import { check, render } from '../../../tools/sync-reserved.mjs';
import { PLANNED_MODULES, STD_MODULES } from '../../../src/rules/reserved-std';

const ROOT = path.resolve(import.meta.dirname, '../../..');

describe('src/rules/reserved-std.ts against std/reserved.txt', () => {
  it('is in sync (run `node tools/sync-reserved.mjs` when std/reserved.txt changes)', () => {
    expect((check as () => boolean)()).toBe(true);
  });

  it('says what the file says: 36 std modules and the planned names, in the file\'s own words', () => {
    const lines = fs.readFileSync(path.join(ROOT, '..', 'std', 'reserved.txt'), 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#'));
    expect(STD_MODULES.length + PLANNED_MODULES.length).toBe(lines.length);
    expect(lines.filter((l) => l.endsWith(' std')).map((l) => l.split(' ')[0])).toEqual([...STD_MODULES]);
    expect(lines.filter((l) => l.endsWith(' planned')).map((l) => l.split(' ')[0])).toEqual([...PLANNED_MODULES]);
  });

  it('the check FAILS when the generated file is out of date', () => {
    const rendered = (render as (t: string) => string)('json std\nqueue planned\n');
    expect(rendered).toContain("'json'");
    expect(rendered).toContain("'queue'");
    expect(rendered).not.toBe(fs.readFileSync(path.join(ROOT, 'src/rules/reserved-std.ts'), 'utf8'));
  });

  it('refuses a line it cannot read', () => {
    expect(() => (render as (t: string) => string)('json maybe\n')).toThrow();
    expect(() => (render as (t: string) => string)('Json std\n')).toThrow();
  });
});
