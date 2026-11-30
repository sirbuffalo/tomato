// `npm run test:interop` (architecture section 19): the repository's own client against the service, from stage 4
// onwards. Stage 0 only proves the three tools it will need are on the machine (and runs none of them over a network).
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

function which(tool: string): string {
  return execFileSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
}

describe('interop prerequisites', () => {
  it.each(['tomato', 'git', 'ssh-keygen'])('%s is on the PATH', (tool) => {
    expect(which(tool)).not.toBe('');
  });
});
