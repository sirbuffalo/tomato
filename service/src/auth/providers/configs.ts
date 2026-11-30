// The OpenID Connect providers that are CONFIGURATION of the base adapter (architecture 10.2): GitLab and Google, and Microsoft with its one
// small issuer rule. Every endpoint is written here, from each provider's own documentation read on 2026-11-30 (NOTES.md lists the pages).
import { oidcProvider, truthy, type Claims } from './oidc';
import type { Svc } from '../svc';
import type { IdentityProvider } from './types';

function str(v: unknown, max = 254): string | null {
  return typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
}

/** The identity of a provider that sends `email` and `email_verified` (GitLab, Google). */
function standardIdentity(claims: Claims): { subject: string; email?: string; emailVerified: boolean; emailIsRelay: boolean } {
  const email = str(claims.email);
  return { subject: claims.sub as string, ...(email === null ? {} : { email }), emailVerified: email !== null && truthy(claims.email_verified), emailIsRelay: false };
}

export function gitlabProvider(svc: Svc, issuer: string, clientId: string, secret: string): IdentityProvider {
  const base = issuer.replace(/\/+$/, '');
  return oidcProvider(svc, {
    id: 'gitlab',
    authorizationEndpoint: `${base}/oauth/authorize`,
    tokenEndpoint: `${base}/oauth/token`,
    jwksUri: `${base}/oauth/discovery/keys`,
    scopes: ['openid', 'email'],
    algorithms: ['RS256'],
    clientId,
    clientSecret: () => Promise.resolve(secret),
    issuerOk: (iss) => iss.replace(/\/+$/, '') === base,
    pkce: true,
    identity: standardIdentity,
  });
}

export function googleProvider(svc: Svc, clientId: string, secret: string): IdentityProvider {
  return oidcProvider(svc, {
    id: 'google',
    authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    jwksUri: 'https://www.googleapis.com/oauth2/v3/certs',
    scopes: ['openid', 'email'],
    algorithms: ['RS256'],
    clientId,
    clientSecret: () => Promise.resolve(secret),
    // Google documents two values for `iss`
    issuerOk: (iss) => iss === 'https://accounts.google.com' || iss === 'accounts.google.com',
    pkce: true,
    identity: standardIdentity,
  });
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Microsoft (v2.0, the `common` endpoint). The issuer of a multi-tenant token is a TEMPLATE: `https://login.microsoftonline.com/{tenantid}/v2.0`,
 * checked per token with the token's own `tid` (which must be a GUID). The `email` claim is NOT proof of a mailbox ("not guaranteed to be correct,
 * and mutable"), so an address counts as verified only when the token carries `xms_edov` (the email's domain owner is verified), an optional claim
 * Davis must add in the app registration; without it `emailVerified` is false and nothing links by email.
 */
export function microsoftProvider(svc: Svc, clientId: string, secret: string): IdentityProvider {
  return oidcProvider(svc, {
    id: 'microsoft',
    authorizationEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenEndpoint: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    jwksUri: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
    scopes: ['openid', 'email'],
    algorithms: ['RS256'],
    clientId,
    clientSecret: () => Promise.resolve(secret),
    issuerOk: (iss, claims) => typeof claims.tid === 'string' && GUID.test(claims.tid) && iss === `https://login.microsoftonline.com/${claims.tid}/v2.0`,
    pkce: true,
    identity: (claims) => {
      const email = str(claims.email);
      return { subject: claims.sub as string, ...(email === null ? {} : { email }), emailVerified: email !== null && truthy(claims.xms_edov), emailIsRelay: false };
    },
  });
}
