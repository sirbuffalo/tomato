import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PRIVACY_ROWS } from '../../../src/web/seeds/policy';

describe('Seeds privacy notice', () => {
  it('covers every data category listed in architecture section 16', () => {
    const architecture = readFileSync(new URL('../../../../docs/seed-registry-architecture.md', import.meta.url), 'utf8');
    const section = architecture.split('## 16. Privacy:')[1]?.split('## 17.')[0] ?? '';
    const rows = [...section.matchAll(/^\| \*\*([^*]+)\*\*/gm)].map((match) => match[1]);
    expect(rows).toHaveLength(17);
    expect(PRIVACY_ROWS.map(([category]) => category)).toEqual(rows);
  });
});
