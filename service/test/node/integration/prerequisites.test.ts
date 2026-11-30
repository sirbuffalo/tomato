// `npm run test:integration` (architecture section 19): real git servers on 127.0.0.1, from stage 2 onwards.
// Stage 0 only proves the prerequisites: `git` with its CGI `git http-backend`, `node`, and a loopback server
// that needs no network (it works with the network blocked).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('integration prerequisites', () => {
  it('has git with http-backend (the CGI that service/test/tools/githttp.mjs will wrap)', () => {
    const version = execFileSync('git', ['--version'], { encoding: 'utf8' });
    expect(version).toMatch(/^git version 2\./);
    const execPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    expect(fs.existsSync(path.join(execPath, 'git-http-backend'))).toBe(true);
  });

  it('can run a server on 127.0.0.1 and talk to it, with no network', async () => {
    const server = http.createServer((_req, res) => res.end('loopback ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(await res.text()).toBe('loopback ok');
    } finally {
      server.close();
    }
  });
});
