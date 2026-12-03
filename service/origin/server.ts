import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { handleFetch } from '../src/app';
import { productionDeps } from '../src/deps';
import type { ReviewModel } from '../src/review/evidence';
import type { Env } from '../src/env';
import type { HttpClient } from '../src/seams/http';
import type { HttpFetch } from '../src/seams/provider-http';
import { relational } from './database';
import { publicGitHttp } from './git-http';
import { LocalJobs, startJobs } from './jobs';
import { budgetedMail } from './mail';
import { emptyBucket, LocalObjects } from './objects';

const MAX_BODY = 65_536;
const MAX_REQUESTS = 48;

type Bindings = Omit<Env, 'DB' | 'INDEX' | 'BACKUPS' | 'JOBS' | 'DEAD_JOBS'>;

interface Options {
  origin: URL;
  socket: string;
  bindings: Bindings;
  gitHttp?: HttpClient;
  providerHttp?: HttpFetch;
  jobs?: boolean;
  reviewModel?: ReviewModel;
}

function removeStaleSocket(socket: string) {
  const file = lstatSync(socket, { throwIfNoEntry: false });
  if (!file) return;
  if (!file.isSocket() || file.uid !== process.getuid?.()) throw new Error('Existing file is not an owned origin socket.');
  unlinkSync(socket);
}

class BadRequest extends Error {
  constructor(readonly status: number) { super('Invalid origin request.'); }
}

async function requestBody(message: IncomingMessage): Promise<Uint8Array | undefined> {
  if (Number(message.headers['content-length'] ?? 0) > MAX_BODY) throw new BadRequest(413);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of message.iterator({ destroyOnReturn: false })) {
    const data = chunk as Buffer;
    bytes += data.byteLength;
    if (bytes > MAX_BODY) throw new BadRequest(413);
    chunks.push(data);
  }
  return bytes ? Buffer.concat(chunks, bytes) : undefined;
}

async function toRequest(message: IncomingMessage, origin: URL, signal: AbortSignal): Promise<Request> {
  const path = message.url ?? '';
  if (message.headersDistinct.host?.length !== 1 || message.headers.host !== origin.host ||
      !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) throw new BadRequest(400);
  const url = new URL(path, origin);
  if (url.origin !== origin.origin) throw new BadRequest(400);

  const ip = message.headersDistinct['cf-connecting-ip'];
  if (path !== '/healthz' && (ip?.length !== 1 || !isIP(ip[0]!) || ip[0]!.includes('%'))) throw new BadRequest(400);
  const headers = new Headers();
  for (const [name, values] of Object.entries(message.headersDistinct)) {
    if (!values || ['connection', 'transfer-encoding', 'expect', 'upgrade', 'proxy-connection'].includes(name)) continue;
    headers.set(name, values.join(name === 'cookie' ? '; ' : ', '));
  }
  const method = message.method ?? '';
  if (method === 'CONNECT' || method === 'TRACE' || method === 'TRACK') throw new BadRequest(405);
  const input: RequestInit = { method, headers, signal };
  const body = await requestBody(message);
  if (body) {
    if (method === 'GET' || method === 'HEAD') throw new BadRequest(400);
    input.body = body;
  }
  return new Request(url, input);
}

function writeSimple(response: ServerResponse, status: number) {
  response.writeHead(status, { 'cache-control': 'no-store', connection: 'close', 'content-type': 'text/plain; charset=utf-8' });
  response.end(status === 413 ? 'Request too large.\n' : 'Origin request refused.\n');
}

async function writeResponse(output: ServerResponse, result: Response) {
  for (const [name, value] of result.headers.entries()) {
    if (name !== 'set-cookie') output.setHeader(name, value);
  }
  const cookies = result.headers.getSetCookie();
  if (cookies.length) output.setHeader('set-cookie', cookies);
  output.statusCode = result.status;
  if (!result.body) { output.end(); return; }
  await pipeline(Readable.fromWeb(result.body as unknown as import('node:stream/web').ReadableStream), output);
}

/** The CLI calls this under the exclusive origin flock in a 0700 socket directory. */
export async function startOrigin(db: DatabaseSync, options: Options) {
  const jobs = new LocalJobs(db, () => deps.clock.nowSeconds());
  const env: Env = {
    ...options.bindings, DB: relational(db), INDEX: new LocalObjects(db).asBucket(), BACKUPS: emptyBucket,
    JOBS: {} as Env['JOBS'],
    DEAD_JOBS: {} as Env['DEAD_JOBS'],
  };
  const deps = productionDeps(env, {
    jobs,
    gitHttp: options.gitHttp ?? publicGitHttp(),
    ...(options.providerHttp === undefined ? {} : { providerHttp: options.providerHttp }),
    // The edge can cache signed objects using their response headers. The origin always reads the current SQLite publication.
    indexCache: { async match() { return undefined; }, async put(_key, response) { await response.body?.cancel(); } },
  });
  if (options.reviewModel) deps.reviewModel = options.reviewModel;
  deps.verificationFollowups = true;
  deps.mailer = budgetedMail(db, deps.mailer, () => deps.clock.nowMs());

  const pending = new Set<Promise<unknown>>();
  const executionContext = {
    waitUntil(work: Promise<unknown>) {
      pending.add(work);
      void work.catch(error => deps.log.log('error', 'origin.background_failed', { error })).finally(() => pending.delete(work));
    },
  } as ExecutionContext;
  let active = 0;
  let closing = false;
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 4_000, maxHeaderSize: 16_384 },
    (message, output) => {
      if (closing || active >= MAX_REQUESTS) { writeSimple(output, 503); return; }
      active++;
      const controller = new AbortController();
      output.once('close', () => controller.abort());
      void (async () => {
        try {
          const request = await toRequest(message, options.origin, controller.signal);
          const result = await handleFetch(request, env, deps, executionContext);
          await writeResponse(output, result);
        } catch (error) {
          if (error instanceof BadRequest) {
            if (!output.headersSent && !output.destroyed) writeSimple(output, error.status);
          } else if (!controller.signal.aborted) {
            deps.log.log('error', 'origin.request_failed', { error });
            if (!output.headersSent) writeSimple(output, 500);
            else output.destroy();
          }
        } finally {
          active--;
        }
      })();
    });
  server.maxConnections = 96;
  server.maxRequestsPerSocket = 100;
  server.setTimeout(25_000, socket => socket.destroy());
  server.on('checkContinue', (_message, output) => writeSimple(output, 417));

  removeStaleSocket(options.socket);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.socket, () => {
      server.off('error', reject);
      resolve();
    });
  });
  chmodSync(options.socket, 0o600);
  const stopJobs = options.jobs === false ? async () => {} : startJobs(jobs, env, deps);
  return {
    env, deps, jobs,
    async close() {
      closing = true;
      const drained = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      await Promise.all([drained, stopJobs()]);
      while (pending.size) await Promise.allSettled([...pending]);
    },
  };
}
