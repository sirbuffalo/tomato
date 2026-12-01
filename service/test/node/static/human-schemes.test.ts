import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('only the human check dispatches its proof-of-work scheme', () => {
  const src = join(import.meta.dirname, '../../../src');
  const imports = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .filter((file) => /from ['"][^'"]*\/pow['"]/.test(readFileSync(join(src, file), 'utf8')));
  expect(imports).toEqual(['abuse/human.ts']);
});
