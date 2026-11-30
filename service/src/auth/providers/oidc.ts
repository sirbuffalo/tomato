// The OpenID Connect base adapter (architecture 10.2): the authorization-code flow with PKCE, `state` and `nonce`. The endpoints are
// CONFIGURATION (issuer, authorisation, token, JWKS), never fetched by discovery at run time. The ID token is checked: its signature against the
// provider's keys, against an ALGORITHM ALLOW-LIST per provider (never `none`, never an HMAC algorithm), `iss`, `aud` (our client id, and `azp`
// where several audiences are present), `exp` and `iat` with a small skew, and that its `nonce` equals the sealed one. Every token is dropped
// before `complete` returns: only `sub`, the address and whether the provider vouches for it leave.
import { base64url, utf8 } from '../../crypto/bytes';
import { constantTimeEqual, sha256 } from '../../crypto/hash';
import { SUPPORTED_ALGS, JwtError, parseJws, verifySignature, type JwsAlg } from '../../crypto/jwt';
import type { Svc } from '../svc';
import { formBody, parseJsonObject, providerCall } from './http';
import { jwkFor } from './jwks';
import { ProviderError, type CallbackParams, type IdentityProvider, type OAuthStart, type ProviderId, type ProviderIdentity } from './types';

export type Claims = Record<string, unknown>;

export interface OidcConfig {
  id: ProviderId;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  scopes: readonly string[];
  /** The only algorithms this provider's ID tokens may use. */
  algorithms: readonly JwsAlg[];
  clientId: string;
  /** The client secret for one token request (Apple makes a short-lived signed JWT; the others read a Worker secret). */
  clientSecret(): Promise<string>;
  /** Does `iss` name this provider (Microsoft's depends on the token's tenant)? */
  issuerOk(iss: string, claims: Claims): boolean;
  /** True when the provider supports PKCE (Apple's documentation does not mention it, so its adapter does not send it). */
  pkce: boolean;
  /** `form_post` for Apple. */
  responseMode?: 'form_post';
  /** True for Apple: the callback is a cross-site POST. */
  crossSiteCallback?: boolean;
  /** How the callback arrives; the default reads the query of a GET. */
  readCallback?(request: Request): Promise<CallbackParams>;
  /** The claims that the registry keeps: the subject, the address and whether it is vouched for. */
  identity(claims: Claims, params: CallbackParams): Omit<ProviderIdentity, 'provider'>;
}

export function readQueryCallback(request: Request): Promise<CallbackParams> {
  const q = new URL(request.url).searchParams;
  const pick = (k: string): string | null => {
    const v = q.get(k);
    return v !== null && v.length <= 2048 ? v : null;
  };
  return Promise.resolve({ state: pick('state'), code: pick('code'), error: pick('error'), userEmail: null });
}

/** Reads a form POST (Apple's `form_post`) into the same shape. The body is read with a small cap (the route already bounded it). */
export async function readFormCallback(request: Request): Promise<CallbackParams> {
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await request.text());
  } catch {
    return { state: null, code: null, error: null, userEmail: null };
  }
  const pick = (k: string): string | null => {
    const v = form.get(k);
    return v !== null && v.length <= 4096 ? v : null;
  };
  let userEmail: string | null = null;
  const user = pick('user');
  if (user !== null) {
    try {
      const u: unknown = JSON.parse(user);
      const e = typeof u === 'object' && u !== null ? (u as { email?: unknown }).email : undefined;
      if (typeof e === 'string' && e.length <= 254) userEmail = e;
    } catch {
      userEmail = null;
    }
  }
  return { state: pick('state'), code: pick('code'), error: pick('error'), userEmail };
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return base64url(await sha256(utf8(verifier)));
}

const SKEW_FIELDS = ['exp', 'iat'] as const;

/** Validates an ID token against the configuration and the sealed start. Throws ProviderError('token_invalid', DETAIL). */
export async function validateIdToken(svc: Svc, cfg: OidcConfig, idToken: string, start: Pick<OAuthStart, 'nonce'>): Promise<Claims> {
  let parsed;
  try {
    parsed = parseJws(idToken);
  } catch (e) {
    throw new ProviderError('token_invalid', e instanceof JwtError ? e.code : 'malformed');
  }
  const alg = parsed.header.alg;
  // the allow-list: `none` and every HMAC algorithm are never in it, and the header cannot widen it
  if (typeof alg !== 'string' || !cfg.algorithms.includes(alg as JwsAlg) || !SUPPORTED_ALGS.includes(alg as JwsAlg)) throw new ProviderError('token_invalid', 'alg_not_allowed');
  const kid = parsed.header.kid;
  if (typeof kid !== 'string' || kid.length === 0 || kid.length > 128) throw new ProviderError('token_invalid', 'no_kid');
  const jwk = await jwkFor(svc, cfg.jwksUri, kid);
  if (jwk === null) throw new ProviderError('token_invalid', 'unknown_kid');
  if (!(await verifySignature(alg as JwsAlg, jwk, parsed.signingInput, parsed.signature))) throw new ProviderError('token_invalid', 'bad_signature');

  const c = parsed.payload;
  const now = svc.now();
  const skew = svc.settings.get('jwt_skew_s');
  if (typeof c.iss !== 'string' || !cfg.issuerOk(c.iss, c)) throw new ProviderError('token_invalid', 'wrong_iss');
  const aud = c.aud;
  const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
  if (!audiences.includes(cfg.clientId)) throw new ProviderError('token_invalid', 'wrong_aud');
  if (audiences.length > 1 && c.azp !== cfg.clientId) throw new ProviderError('token_invalid', 'wrong_azp');
  for (const f of SKEW_FIELDS) if (typeof c[f] !== 'number' || !Number.isFinite(c[f] as number)) throw new ProviderError('token_invalid', `no_${f}`);
  if ((c.exp as number) + skew <= now) throw new ProviderError('token_invalid', 'expired');
  if ((c.iat as number) - skew > now) throw new ProviderError('token_invalid', 'iat_in_future');
  if (typeof c.nbf === 'number' && c.nbf - skew > now) throw new ProviderError('token_invalid', 'not_yet_valid');
  if (typeof c.nonce !== 'string' || !constantTimeEqual(c.nonce, start.nonce)) throw new ProviderError('token_invalid', 'nonce_mismatch');
  if (typeof c.sub !== 'string' || c.sub.length === 0 || c.sub.length > 255) throw new ProviderError('token_invalid', 'bad_sub');
  return c;
}

export function oidcProvider(svc: Svc, cfg: OidcConfig): IdentityProvider {
  return {
    id: cfg.id,
    crossSiteCallback: cfg.crossSiteCallback === true,
    async authorizationUrl(start) {
      const u = new URL(cfg.authorizationEndpoint);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', cfg.clientId);
      u.searchParams.set('redirect_uri', start.redirectUri);
      u.searchParams.set('scope', cfg.scopes.join(' '));
      u.searchParams.set('state', start.state);
      u.searchParams.set('nonce', start.nonce);
      if (cfg.pkce) {
        u.searchParams.set('code_challenge', await pkceChallenge(start.verifier));
        u.searchParams.set('code_challenge_method', 'S256');
      }
      if (cfg.responseMode !== undefined) u.searchParams.set('response_mode', cfg.responseMode);
      return u.toString();
    },
    readCallback: cfg.readCallback ?? readQueryCallback,
    async complete(params, start) {
      if (params.error !== null) throw new ProviderError('provider_error', /^[a-z_]{1,64}$/.test(params.error) ? params.error : 'error');
      if (params.code === null) throw new ProviderError('provider_error', 'no_code');
      const fields: Record<string, string> = {
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: start.redirectUri,
        client_id: cfg.clientId,
        client_secret: await cfg.clientSecret(),
      };
      if (cfg.pkce) fields.code_verifier = start.verifier;
      const res = await providerCall(svc, cfg.tokenEndpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: formBody(fields),
      });
      if (res.status >= 500) throw new ProviderError('provider_unavailable', 'token_status');
      if (res.status !== 200) throw new ProviderError('code_rejected', 'token_refused');
      const body = parseJsonObject(res.text);
      const idToken = body.id_token;
      // every other field of the answer (access token, refresh token, expiry) is dropped here, unread
      if (typeof idToken !== 'string') throw new ProviderError('token_invalid', 'no_id_token');
      const claims = await validateIdToken(svc, cfg, idToken, start);
      return { provider: cfg.id, ...cfg.identity(claims, params) };
    },
  };
}

/** `email_verified` as providers send it: a boolean, or the strings "true" and "false" (Google's and Apple's documentation show both). */
export function truthy(v: unknown): boolean {
  return v === true || v === 'true';
}
