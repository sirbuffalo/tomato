// GitHub (architecture 10.2): OAuth 2.0 only, no OpenID Connect, so its own small adapter on the same interface. Read from GitHub's documentation
// on 2026-11-30: the user id is the numeric `id` of `GET /user`; the address is the PRIMARY, VERIFIED entry of `GET /user/emails` (scope
// `user:email`); PKCE (S256) is supported since July 2025; there is no ID token and so no nonce, and `state` plus PKCE carry the protection.
// The access token is used for those two calls ONLY, then dropped, and revoked at GitHub (`DELETE /applications/{client_id}/token`, 204); a
// failed revoke is logged without data and is not an error.
import { base64 } from './basic';
import type { Svc } from '../svc';
import { formBody, parseJsonObject, providerCall } from './http';
import { pkceChallenge, readQueryCallback } from './oidc';
import { ProviderError, type IdentityProvider } from './types';

const API = 'https://api.github.com';
const API_VERSION = '2022-11-28';

function apiHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': 'tomato-seed-registry' };
}

export function githubProvider(svc: Svc, clientId: string, clientSecret: string): IdentityProvider {
  return {
    id: 'github',
    crossSiteCallback: false,
    async authorizationUrl(start) {
      const u = new URL('https://github.com/login/oauth/authorize');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', start.redirectUri);
      u.searchParams.set('scope', 'read:user user:email');
      u.searchParams.set('state', start.state);
      u.searchParams.set('code_challenge', await pkceChallenge(start.verifier));
      u.searchParams.set('code_challenge_method', 'S256');
      return u.toString();
    },
    readCallback: readQueryCallback,
    async complete(params, start) {
      if (params.error !== null) throw new ProviderError('provider_error', /^[a-z_]{1,64}$/.test(params.error) ? params.error : 'error');
      if (params.code === null) throw new ProviderError('provider_error', 'no_code');
      const tokenRes = await providerCall(svc, 'https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': 'tomato-seed-registry' },
        body: formBody({ client_id: clientId, client_secret: clientSecret, code: params.code, redirect_uri: start.redirectUri, code_verifier: start.verifier }),
      });
      if (tokenRes.status >= 500) throw new ProviderError('provider_unavailable', 'token_status');
      if (tokenRes.status !== 200) throw new ProviderError('code_rejected', 'token_refused');
      const tokenBody = parseJsonObject(tokenRes.text);
      // GitHub answers 200 with an `error` for a bad or replayed code
      if (typeof tokenBody.error === 'string') throw new ProviderError('code_rejected', 'token_refused');
      const accessToken = tokenBody.access_token;
      if (typeof accessToken !== 'string' || accessToken.length === 0 || accessToken.length > 512) throw new ProviderError('provider_unavailable', 'no_access_token');
      try {
        const userRes = await providerCall(svc, `${API}/user`, { method: 'GET', headers: apiHeaders(accessToken) });
        if (userRes.status !== 200) throw new ProviderError('provider_unavailable', 'user_status');
        const id = parseJsonObject(userRes.text).id;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new ProviderError('provider_unavailable', 'bad_user_id');
        let email: string | undefined;
        const emailsRes = await providerCall(svc, `${API}/user/emails`, { method: 'GET', headers: apiHeaders(accessToken) });
        if (emailsRes.status === 200) {
          let list: unknown;
          try {
            list = JSON.parse(emailsRes.text);
          } catch {
            throw new ProviderError('provider_unavailable', 'not_json');
          }
          if (Array.isArray(list)) {
            for (const e of list.slice(0, 50)) {
              const o = e as { email?: unknown; primary?: unknown; verified?: unknown };
              if (o !== null && typeof o === 'object' && o.primary === true && o.verified === true && typeof o.email === 'string' && o.email.length <= 254) {
                email = o.email;
                break;
              }
            }
          }
        } else if (emailsRes.status >= 500) {
          throw new ProviderError('provider_unavailable', 'emails_status');
        }
        return { provider: 'github' as const, subject: String(id), ...(email === undefined ? {} : { email }), emailVerified: email !== undefined, emailIsRelay: false };
      } finally {
        await revoke(svc, clientId, clientSecret, accessToken);
      }
    },
  };
}

async function revoke(svc: Svc, clientId: string, clientSecret: string, accessToken: string): Promise<void> {
  try {
    const res = await providerCall(svc, `${API}/applications/${encodeURIComponent(clientId)}/token`, {
      method: 'DELETE',
      headers: { authorization: `Basic ${base64(`${clientId}:${clientSecret}`)}`, accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': 'tomato-seed-registry', 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: accessToken }),
    });
    if (res.status !== 204) svc.deps.log.log('warn', 'github.revoke_failed', { status: res.status });
  } catch {
    svc.deps.log.log('warn', 'github.revoke_failed', { status: 0 });
  }
}
