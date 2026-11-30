// Sign in with Apple (architecture 10.6). Read from Apple's documentation on 2026-11-30 (see NOTES.md for the pages):
//  - the client secret is a short-lived signed JWT made for each token request: ES256, header `kid` = the key id; claims `iss` = the Team ID,
//    `sub` = the Services ID, `aud` = https://appleid.apple.com, `iat`, and `exp` = `signin.apple.secret_ttl_s` later. Nothing is stored;
//    no long-lived secret string exists. The private key (the `.p8`) is the Worker secret APPLE_PRIVATE_KEY.
//  - the callback is a cross-site `form_post` (the state cookie is SameSite=None); the `user` field (name, email) arrives on the FIRST authorisation only.
//  - `email_verified` and `is_private_email` are booleans or the strings "true"/"false".
//  - the address may be a private relay: it is not verified for our purposes, not used to link, and not kept anywhere.
//  - Apple's documentation does not describe PKCE, so none is sent; `state` and `nonce` are.
import { importEs256PrivateKey, signEs256, JwtError } from '../../crypto/jwt';
import type { Svc } from '../svc';
import { oidcProvider, readFormCallback, truthy, type Claims, type OidcConfig } from './oidc';
import { ProviderError, type IdentityProvider } from './types';

export const APPLE_ISSUER = 'https://appleid.apple.com';
const RELAY_SUFFIX = '@privaterelay.appleid.com';

export interface AppleSettings {
  teamId: string;
  keyId: string;
  servicesId: string;
  secretTtlS: number;
  privateKeyPem: string;
}

/** The signed JWT that is Apple's client secret for ONE token request. */
export async function appleClientSecret(svc: Svc, a: AppleSettings): Promise<string> {
  let key: CryptoKey;
  try {
    key = await importEs256PrivateKey(a.privateKeyPem);
  } catch (e) {
    throw new ProviderError('provider_unavailable', e instanceof JwtError ? e.code : 'bad_key');
  }
  const iat = svc.now();
  return signEs256(key, { kid: a.keyId, typ: 'JWT' }, { iss: a.teamId, iat, exp: iat + a.secretTtlS, aud: APPLE_ISSUER, sub: a.servicesId });
}

export function appleIdentity(claims: Claims, userEmail: string | null): { subject: string; email?: string; emailVerified: boolean; emailIsRelay: boolean } {
  const subject = claims.sub as string;
  const fromToken = typeof claims.email === 'string' && claims.email.length > 0 && claims.email.length <= 254 ? claims.email : null;
  const address = fromToken ?? userEmail;
  const relay = truthy(claims.is_private_email) || (address !== null && address.toLowerCase().endsWith(RELAY_SUFFIX));
  if (address === null || relay) return { subject, emailVerified: false, emailIsRelay: relay };
  // the address of the signed ID token counts as verified only when Apple says so; the `user` field is unsigned (a person can edit it),
  // so an address that came only from it is never verified
  return { subject, email: address, emailVerified: fromToken !== null && truthy(claims.email_verified), emailIsRelay: false };
}

export function appleProvider(svc: Svc, a: AppleSettings): IdentityProvider {
  const cfg: OidcConfig = {
    id: 'apple',
    authorizationEndpoint: `${APPLE_ISSUER}/auth/authorize`,
    tokenEndpoint: `${APPLE_ISSUER}/auth/token`,
    jwksUri: `${APPLE_ISSUER}/auth/keys`,
    scopes: ['name', 'email'],
    algorithms: ['RS256'],
    clientId: a.servicesId,
    clientSecret: () => appleClientSecret(svc, a),
    issuerOk: (iss) => iss === APPLE_ISSUER,
    pkce: false,
    responseMode: 'form_post',
    crossSiteCallback: true,
    readCallback: readFormCallback,
    identity: (claims, params) => appleIdentity(claims, params.userEmail),
  };
  return oidcProvider(svc, cfg);
}
