import { stringify } from 'smol-toml';
import { limitOrThrow } from '../abuse/rate';
import type { AppContext } from '../app';
import { hex } from '../crypto/bytes';
import { constantTimeEqual, sha256Hex } from '../crypto/hash';
import { ApiError } from '../errors';
import { consistencyProof, inclusionProof } from '../log/merkle';
import { tiledTree } from '../log/tiles';
import { requestIpKey } from '../routes/guard';
import { currentHead } from './publication';

export type IndexCache = Pick<Cache, 'match' | 'put'>;

const textType = 'text/plain; charset=utf-8';
const indexFile = /^(?:head\.toml(?:\.sig)?|heads\/[1-9][0-9]{0,15}(?:\.toml(?:\.sig)?|\.checkpoint)|pieces\/[0-9a-f]{64}\.tar|log\/checkpoint|log\/tile\/(?:[0-6]|entries)\/(?:x[0-9]{3}\/)*[0-9]{3}(?:\.p\/[1-9][0-9]{0,2})?)$/;
const proofPath = /^log\/proof\/(inclusion|consistency)\/(0|[1-9][0-9]{0,15})\/(0|[1-9][0-9]{0,15})$/;

function missing(code = 'not_found'): never {
  throw new ApiError(404, code, 'No such index object or proof.', {}, { 'cache-control': 'no-store' });
}

function conditional(request: Request, response: Response): Response {
  const tag = response.headers.get('etag');
  const tags = request.headers.get('if-none-match')?.split(',') ?? [];
  if (tag && tags.some((listed) => listed.trim() === '*' || constantTimeEqual(listed.trim().replace(/^W\//, ''), tag))) {
    void response.body?.cancel();
    return new Response(null, { status: 304, headers: response.headers });
  }
  if (request.method === 'HEAD') {
    void response.body?.cancel();
    return new Response(null, response);
  }
  return response;
}

function successful(body: BodyInit, etag: string, contentType: string, cache: string): Response {
  return new Response(body, { headers: {
    'cache-control': cache,
    'content-type': contentType,
    etag,
  } });
}

async function proof(ctx: AppContext, request: Request, kind: string, first: number, second: number): Promise<Response> {
  const { env, deps } = ctx;
  const head = await env.INDEX.head(currentHead);
  const published = Number(head?.customMetadata?.logSize);
  if (!head || !Number.isSafeInteger(published) || !Number.isSafeInteger(first) || !Number.isSafeInteger(second) ||
      (kind === 'inclusion' ? second >= first || first > published : first > second || second > published)) missing('log_proof_not_found');

  const settings = await deps.loadSettings();
  const now = deps.clock.nowSeconds();
  const hashedIp = await requestIpKey(env, request, now, settings);
  if (!hashedIp) throw new ApiError(503, 'service_unavailable', 'Proof rate limiting is unavailable.');
  await limitOrThrow(env.DB, `ip:${hashedIp}:log-proof`, settings.get('log_proof_window_s'), settings.get('rate.log_proof_per_ip_per_hour'), now);

  let reads = 0;
  const tree = tiledTree(async (path) => {
    if (++reads > settings.get('log_proof_max_tiles')) throw new ApiError(503, 'log_proof_limit', 'Proof exceeds the tile read budget.');
    const tile = await env.INDEX.get(path);
    return tile ? new Uint8Array(await tile.arrayBuffer()) : null;
  }, published);
  const path = kind === 'inclusion' ? await inclusionProof(tree, first, second) : await consistencyProof(tree, first, second);
  const bounds = kind === 'inclusion' ? { size: first, index: second } : { old: first, new: second };
  const body = stringify({ format: 1, kind, ...bounds, path: path.map(hex) });
  return successful(body, `"${await sha256Hex(body)}"`, 'application/toml; charset=utf-8', head.customMetadata!.immutableCache!);
}

async function object(ctx: AppContext, path: string): Promise<Response> {
  const storage = ctx.env.INDEX;
  const archived = /^heads\/([0-9]+)/.exec(path);
  if (archived) {
    const head = await storage.head(currentHead);
    if (!head || Number(archived[1]) > Number(head.customMetadata?.serial)) missing();
  }
  const signature = path.endsWith('.sig');
  const checkpoint = path.endsWith('.checkpoint');
  const value = await storage.get(signature ? path.slice(0, -4) : checkpoint ? path.replace(/\.checkpoint$/, '.toml') : path);
  if (!value) missing();
  const metadata = value.customMetadata ?? {};
  const contentType = path.endsWith('.toml') ? 'application/toml; charset=utf-8'
    : path.endsWith('.tar') ? 'application/x-tar'
    : path.startsWith('log/tile/') ? 'application/octet-stream' : textType;
  const cache = path === currentHead || path === currentHead + '.sig'
    ? metadata.mutableCache : metadata.immutableCache ?? value.httpMetadata?.cacheControl;
  if (!cache) throw new Error('Index cache metadata is missing.');
  if (!signature && !checkpoint) return successful(value.body, value.httpEtag, contentType, cache);
  const body = checkpoint ? metadata.checkpoint : metadata.signature;
  if (!body) throw new Error('Index signature is missing.');
  await value.body.cancel();
  return successful(body, `"${await sha256Hex(body)}"`, contentType, cache);
}

export async function serveIndex(request: Request, url: URL, ctx: AppContext): Promise<Response> {
  const path = url.pathname.slice('/index/'.length);
  const requestedProof = proofPath.exec(path);
  if (!requestedProof && !indexFile.test(path)) missing(path.startsWith('log/proof/') ? 'log_proof_not_found' : 'not_found');
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    throw new ApiError(405, 'method_not_allowed', 'This method is not allowed here.', {}, { allow: 'GET, HEAD' });
  }
  // Canonical keys omit user headers, query strings and conditional state.
  const key = new Request(url.origin + url.pathname);
  const cache = ctx.deps.indexCache;
  const hit = await cache.match(key);
  if (hit) return conditional(request, hit);
  const response = requestedProof
    ? await proof(ctx, request, requestedProof[1]!, Number(requestedProof[2]), Number(requestedProof[3]))
    : await object(ctx, path);
  ctx.executionContext.waitUntil(cache.put(key, response.clone()).catch(() => undefined));
  return conditional(request, response);
}
