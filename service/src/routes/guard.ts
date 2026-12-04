// The route table and the guard every account route passes through (architecture 25.2 rules 8 and 10, S7).
//
// A route is DECLARED, not written: its method, path, who may call it (`auth`), how a state-changing request proves it is not forged (`csrf`),
// and which limits it counts against (`rate`). The guard enforces what the declaration says BEFORE the handler runs, in this order:
//   the limits per IP -> the body (size-capped) -> who is calling -> the CSRF value -> a recent sign-in if the route needs one -> the limits per account.
// So a handler cannot forget one, and test/unit/route-table.test.ts walks the table: every state-changing route must refuse a request with no CSRF
// value, a wrong one, or no `__Host-` cookie, and must declare a rate limit (or a reason why not), and a test fails if it does not.
import { claimWrite, type WriteClaim } from '../abuse/idempotency';
import { clientIp, ipHmac, limitOrThrow } from '../abuse/rate';
import { authenticateBearer, type Principal } from '../auth/tokens';
import { checkCsrf, csrfForPage, readSession, renewedCookies, type SessionInfo } from '../auth/session';
import { makeSvc, unavailable, type Svc } from '../auth/svc';
import { guardFailure } from '../db/guard';
import { apiError, limitCodeFromError } from '../error-codes';
import type { Env } from '../env';
import { ApiError, json } from '../errors';
import type { Method, RouteContext, Router } from '../router';
import type { NumericSettingKey, Settings } from '../settings';
import { base64url } from '../crypto/bytes';
import { esc, page } from '../web/html';
import type { AppContext } from '../app';

export type AuthMode = 'none' | 'session' | 'token' | 'session-or-token' | 'public' | 'optional' | 'sealed';
export type CsrfMode = 'session' | 'anon' | 'none';

export interface RateRule {
  /** The setting that holds the limit. */
  setting: NumericSettingKey;
  per: 'ip' | 'account';
  windowS: number;
  /** Routes that share a bucket share one counter (the sign-up by email and by a provider count together). Default: this route alone. */
  bucket?: string;
}

export interface Req {
  svc: Svc;
  request: Request;
  url: URL;
  params: Record<string, string>;
  ipKey: string | null;
  /** The signed-in session, when the route read one. */
  session: SessionInfo | null;
  principal: Principal | null;
  body: Record<string, unknown>;
  /** The same request with its body in place again (the guard read it): for code that reads a form itself (a callback, the human check). */
  replay(): Request;
  /** A fresh nonce for the page's CSP. */
  nonce: string;
  /** Sets the CSRF cookie of a visitor with none and returns the value to put in a form. */
  csrf(): { value: string; cookie: string | null };
  executionContext: ExecutionContext;
  claim: WriteClaim | null;
}

export interface RouteSpec {
  method: Method;
  pattern: string;
  /** `page` routes answer HTML (errors included); `api` routes answer JSON. */
  kind: 'page' | 'api';
  auth: AuthMode;
  /** True when the route changes state (a GET that does is declared so). */
  stateChanging: boolean;
  /** How a state-changing request proves it is not forged. `none` needs `csrfWhyNot`. */
  csrf: CsrfMode;
  csrfWhyNot?: string;
  rate: readonly RateRule[];
  /** A route with no limit says why (a read that costs one indexed lookup, say). */
  rateWhyNot?: string;
  /** The setting that bounds the request body. */
  bodyMax?: NumericSettingKey;
  /** A sign-in within `signin.stepup_s` is needed. */
  fresh?: boolean;
  idempotent?: boolean;
  handler(r: Req): Promise<Response>;
}

const unauthorized = (): ApiError => new ApiError(401, 'unauthorized', 'A valid token or sign-in is needed.', {}, { 'www-authenticate': 'Bearer' });

/** The body of a request as text, at most `max` bytes (counted while reading; a larger one is `413 body_too_large`). */
export async function readBodyText(request: Request, max: number): Promise<string> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > max) throw new ApiError(413, 'body_too_large', 'The request body is too large.');
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw new ApiError(413, 'body_too_large', 'The request body is too large.');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(all);
  } catch {
    throw new ApiError(400, 'bad_request', 'The body is not text.');
  }
}

/** A JSON object or a form into an object (a form keeps the first value of a name). A body of any other type is refused unless it is empty. */
export function parseBody(text: string, contentType: string | null): Record<string, unknown> {
  if (text === '') return {};
  const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (type === 'application/json') {
    try {
      const v: unknown = JSON.parse(text);
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('shape');
      return v as Record<string, unknown>;
    } catch {
      throw new ApiError(400, 'bad_request', 'The body is not a JSON object.');
    }
  }
  if (type === 'application/x-www-form-urlencoded') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of new URLSearchParams(text)) if (k.length <= 128 && !(k in out)) out[k] = v;
    return out;
  }
  throw new ApiError(400, 'bad_request', 'Send the body as JSON or as a form.');
}

export function errorPage(r: Req, e: ApiError): Response {
  const res = page(r.nonce, e.status === 404 ? 'Not found' : 'Something stopped this', `<p class="err">${esc(e.message)}</p><p><a href="/signin">Back to sign-in</a></p>`, {
    url: r.url, siteOrigin: r.svc.settings.get('site_origin'), status: e.status,
  });
  for (const [k, v] of Object.entries(e.headers)) res.headers.set(k, v);
  return res;
}

function submittedCsrf(request: Request, body: Record<string, unknown>): string | null {
  const h = request.headers.get('x-csrf-token');
  if (h !== null) return h;
  return typeof body.csrf === 'string' ? body.csrf : null;
}

export function requestIpKey(env: Pick<Env, 'IP_HMAC_KEY'>, request: Request, now: number, settings: Pick<Settings, 'get'>): Promise<string | null> {
  return ipHmac(env.IP_HMAC_KEY, clientIp(request), now, settings);
}

async function run(spec: RouteSpec, rc: RouteContext<AppContext>): Promise<Response> {
  const { env, deps, executionContext } = rc.ctx;
  const svc = await makeSvc(env, deps);
  const nonce = base64url(deps.random.bytes(16));
  const req: Req = {
    svc,
    request: rc.request,
    url: rc.url,
    params: rc.params,
    ipKey: null,
    session: null,
    principal: null,
    body: {},
    replay: () => rc.request,
    nonce,
    csrf: () => {
      const c = csrfForPage(svc, rc.request);
      return { value: c.value, cookie: c.setCookie };
    },
    executionContext,
    claim: null,
  };
  try {
    // a HEAD request would run a GET handler: a route that changes state is never run by one
    if (spec.stateChanging && rc.request.method === 'HEAD') throw new ApiError(405, 'method_not_allowed', 'This method is not allowed here.', {}, { allow: spec.method });
    const s = svc.settings;
    const now = svc.now();
    const ipRules = spec.rate.filter((r) => r.per === 'ip');
    if (ipRules.length > 0 || spec.stateChanging) {
      req.ipKey = await requestIpKey(env, rc.request, now, s);
      if (req.ipKey === null && ipRules.length > 0) throw unavailable();
    }
    for (const r of ipRules) await limitOrThrow(svc.db, `ip:${req.ipKey}:${r.bucket ?? `${spec.method}:${spec.pattern}`}:${r.windowS}`, r.windowS, s.get(r.setting), now);
    let text = '';
    if (spec.stateChanging && spec.method !== 'GET' && (spec.method !== 'DELETE' || spec.idempotent)) {
      text = await readBodyText(rc.request, spec.bodyMax === undefined ? s.get('api_max_body_bytes') : Math.min(s.get(spec.bodyMax), s.get('api_max_body_bytes')));
      req.body = parseBody(text, rc.request.headers.get('content-type'));
      req.replay = () => new Request(rc.request.url, { method: rc.request.method, headers: rc.request.headers, body: text === '' ? null : text });
    }
    // who is calling
    if (spec.auth === 'token' || ((spec.auth === 'session-or-token' || spec.auth === 'optional') && rc.request.headers.has('authorization'))) {
      req.principal = await authenticateBearer(svc, rc.request);
      if (req.principal === null) throw unauthorized();
    } else if (spec.auth === 'session' || spec.auth === 'session-or-token') {
      // a bearer token can never stand in for a session on these routes (a token cannot make a token)
      if (rc.request.headers.has('authorization') && spec.kind === 'api') throw new ApiError(403, 'session_required', 'This needs a signed-in session, not a token.');
      req.session = await readSession(svc, rc.request);
      if (req.session === null) {
        if (spec.kind === 'page') {
          return new Response(null, { status: 303, headers: { location: '/signin', 'cache-control': 'no-store' } });
        }
        throw unauthorized();
      }
      req.principal = { kind: 'session', accountId: req.session.accountId, username: req.session.username, session: req.session };
    } else if (spec.auth !== 'public') {
      // routes that may be used signed in or out (the provider start) look at the session but do not need one
      req.session = await readSession(svc, rc.request);
    }
    // the CSRF value
    if (spec.stateChanging && spec.csrf !== 'none' && req.principal?.kind !== 'token') {
      const verdict = await checkCsrf(rc.request, submittedCsrf(rc.request, req.body), spec.csrf === 'session' ? req.session : null);
      if (verdict !== 'ok') throw new ApiError(403, 'csrf_failed', 'The form is out of date or was not made here. Go back and try again.', { reason: verdict });
    }
    if (spec.fresh === true && (req.session === null || !req.session.fresh)) {
      throw new ApiError(403, 'step_up_required', 'Sign in again to do this: it needs a recent sign-in.');
    }
    if (req.principal?.kind === 'token') {
      await limitOrThrow(svc.db, `token:${req.principal.tokenHash.slice(0, 16)}:minute`, 60, s.get('rate.token_per_minute'), now);
      await limitOrThrow(svc.db, `token:${req.principal.tokenHash.slice(0, 16)}:burst`, 1, s.get('rate.token_burst'), now);
    }
    const idempotencyKey = spec.idempotent ? rc.request.headers.get('idempotency-key') : null;
    if (idempotencyKey !== null) {
      const principal = req.principal;
      const caller = principal?.kind === 'token' ? `token:${principal.tokenHash}` :
        principal?.kind === 'session' ? `account:${principal.accountId}` : `ip:${req.ipKey}`;
      const result = await claimWrite(svc, idempotencyKey, caller, rc.request, rc.url, text);
      if (result instanceof Response) return result;
      req.claim = result;
    }
    for (const r of spec.rate.filter((x) => x.per === 'account')) {
      if (req.principal === null) throw unauthorized();
      await limitOrThrow(svc.db, `acct:${req.principal.accountId}:${r.bucket ?? `${spec.method}:${spec.pattern}`}:${r.windowS}`, r.windowS, s.get(r.setting), now);
    }
    const res = await spec.handler(req);
    if (req.claim !== null) {
      await svc.db.batch(req.claim.commit(await res.clone().text(), res.status, res.headers.get('retry-after')));
      req.claim = null;
    }
    if (spec.kind === 'api' && !res.headers.has('cache-control')) res.headers.set('cache-control', 'no-store');
    // a session this request slid forward keeps its cookies alive as long: unless the handler already set them (a sign-in, a sign-out)
    if (req.session?.slid === true) {
      const already = new Set(res.headers.getSetCookie().map((c) => c.split('=')[0]));
      const renew = renewedCookies(svc, rc.request).filter((c) => !already.has(c.split('=')[0]));
      if (renew.length > 0) {
        const out = new Response(res.body, res);
        for (const c of renew) out.headers.append('set-cookie', c);
        return out;
      }
    }
    return res;
  } catch (e) {
    if (req.claim !== null) {
      await req.claim.release().catch((error: unknown) => deps.log.log('warn', 'registry.write_claim_release', { error }));
    }
    let err: unknown = guardFailure(e) === 'write_claim' ? apiError('write_in_progress') : e;
    const code = limitCodeFromError(e);
    if (code !== null) err = apiError(code);
    if (err instanceof ApiError) {
      if (spec.kind === 'page') return errorPage(req, err);
      return json({ error: err.code, message: err.message, ...err.extra }, err.status, { 'cache-control': 'no-store', ...err.headers });
    }
    throw err;
  }
}

/** Registers the table on a router. */
export function mountRoutes<C extends AppContext>(router: Router<C>, specs: readonly RouteSpec[]): void {
  for (const spec of specs) router.add(spec.method, spec.pattern, (rc) => run(spec, rc as unknown as RouteContext<AppContext>));
}

/** The problems of a table (a state-changing route with no CSRF mode, or no limit, and no reason): what the S7 and S8 tests report. */
export function tableProblems(specs: readonly RouteSpec[]): string[] {
  const out: string[] = [];
  for (const s of specs) {
    const id = `${s.method} ${s.pattern}`;
    if (!s.stateChanging) continue;
    if (s.csrf === 'none' && (s.csrfWhyNot === undefined || s.csrfWhyNot === '')) out.push(`${id}: changes state, has no CSRF protection and gives no reason`);
    if (s.rate.length === 0 && (s.rateWhyNot === undefined || s.rateWhyNot === '')) out.push(`${id}: changes state and declares no rate limit`);
  }
  return out;
}
