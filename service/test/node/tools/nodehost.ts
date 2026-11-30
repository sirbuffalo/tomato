// The in-memory host of test/fakes/fake-git-host.ts, served over a REAL socket on 127.0.0.1, for the hostile-host tests of the integration project:
// a body that never ends, a body one byte at a time, a redirect, a pack that lies. It counts the bytes it managed to write before the client hung up.
import http from 'node:http';
import { FakeGitHost } from '../../fakes/fake-git-host';
import type { HttpRequest } from '../../../src/seams/http';

export interface NodeHost {
  fake: FakeGitHost;
  base: string;
  /** Bytes written to clients, over all requests. */
  written(): number;
  /** Connections that were closed by the client before the body ended. */
  hungUp(): number;
  close(): Promise<void>;
}

export interface Behaviour {
  /** Replaces the answer to a request: return `undefined` to let the fake host answer. A body of `{ endless: true }` never ends. */
  custom?: (req: { method: string; url: string }) => { status: number; headers?: Record<string, string>; body?: Uint8Array | { endless: true; chunk: Uint8Array; delayMs?: number } } | undefined;
}

export async function startNodeHost(b: Behaviour = {}): Promise<NodeHost> {
  const fake = new FakeGitHost();
  let written = 0;
  let hungUp = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const custom = b.custom?.({ method: req.method ?? 'GET', url: req.url ?? '/' });
    let finished = false;
    res.on('close', () => {
      if (!finished) hungUp++;
    });
    if (custom !== undefined) {
      res.writeHead(custom.status, custom.headers ?? {});
      const cb = custom.body;
      if (cb === undefined) {
        finished = true;
        return res.end();
      }
      if (cb instanceof Uint8Array) {
        // streamed in 64 KB pieces, and abandoned when the client hangs up: `written` is what was really handed to the socket
        for (let at = 0; at < cb.length && !res.destroyed; at += 65_536) {
          const piece = cb.subarray(at, at + 65_536);
          written += piece.length;
          if (!res.write(piece)) await new Promise((r) => (res.once('drain', r), res.once('close', r)));
        }
        finished = !res.destroyed;
        return res.end();
      }
      const tick = (): void => {
        if (res.destroyed) return;
        const ok = res.write(cb.chunk);
        written += cb.chunk.length;
        if (cb.delayMs !== undefined) setTimeout(tick, cb.delayMs);
        else if (ok) setImmediate(tick);
        else res.once('drain', tick);
      };
      return tick();
    }
    const host = `http://${req.headers.host ?? '127.0.0.1'}`;
    const r: HttpRequest = { method: (req.method ?? 'GET') as 'GET' | 'POST', url: `${host}${req.url}`, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])), body: new Uint8Array(body), signal: new AbortController().signal };
    const out = await fake.request(r);
    res.writeHead(out.status, { 'content-type': out.header('content-type') ?? 'application/octet-stream' });
    if (out.body !== null) {
      const reader = out.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        written += value.length;
        res.write(value);
      }
    }
    finished = true;
    res.end();
  });
  server.keepAliveTimeout = 120_000; // a test that builds a big repository between two requests must not find its socket closed (a client that reuses one)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return { fake, base: `http://127.0.0.1:${port}`, written: () => written, hungUp: () => hungUp, close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
}
