// The repository holds no shell file (docs/shell-to-tomato-plan.md, stage 6: `dev/checks.tom` `no_shell_files`). The vectors script is Node.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SERVICE = path.resolve(import.meta.dirname, '../../..');
const REPO = path.resolve(SERVICE, '..');
const SHEBANG = /^#!\s*(\/bin\/sh|\/bin\/bash|\/usr\/bin\/env\s+(sh|bash))\b/;

describe('no shell in the repository', () => {
  it('tools/make-vectors.mjs exists, tools/make-vectors.sh does not, and the script starts no shell', () => {
    const script = fs.readFileSync(path.join(SERVICE, 'tools', 'make-vectors.mjs'), 'utf8');
    expect(fs.existsSync(path.join(SERVICE, 'tools', 'make-vectors.sh'))).toBe(false);
    expect(script).not.toMatch(/\bshell\s*:\s*true\b|\bexecSync\b|\bspawnSync\(\s*['"`](sh|bash)\b|['"`](sh|bash)['"`]\s*,\s*\[\s*['"`]-c/);
    expect(script).toMatch(/execFileSync\(tomato, \['run', 'make_vectors\.tom'\]/);
    expect(JSON.parse(fs.readFileSync(path.join(SERVICE, 'package.json'), 'utf8')).scripts.vectors).toBe('node tools/make-vectors.mjs');
  });

  it('git ls-files lists no .sh file and no file that starts with a shell #! line', () => {
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: REPO, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter((f) => f !== '');
    expect(files.length).toBeGreaterThan(100);
    const bad: string[] = [];
    for (const f of files) {
      const full = path.join(REPO, f);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue; // a tracked file that is deleted in this working tree
      }
      if (!stat.isFile()) continue;
      if (f.endsWith('.sh')) {
        bad.push(f);
        continue;
      }
      const fd = fs.openSync(full, 'r');
      const head = Buffer.alloc(40);
      const n = fs.readSync(fd, head, 0, 40, 0);
      fs.closeSync(fd);
      if (SHEBANG.test(head.subarray(0, n).toString('latin1').split('\n')[0] ?? '')) bad.push(f);
    }
    expect(bad).toEqual([]);
  });
});
