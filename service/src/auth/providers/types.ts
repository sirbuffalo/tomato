// The only thing the account code knows about a sign-in provider (architecture 10.2). Written from the document's interface; the
// signatures below differ from the document's sketch in one way: the flow (cookies, `state`, `oauth_used`, the four outcomes) is ONE piece of code
// in src/auth/provider-flow.ts, so an adapter only builds the redirect, reads its own kind of callback, and exchanges and validates.
// The document's section 10.2 is corrected to match (common rule 10).
export type ProviderId = 'github' | 'gitlab' | 'google' | 'apple' | 'microsoft';
export const PROVIDER_IDS: readonly ProviderId[] = ['github', 'gitlab', 'google', 'apple', 'microsoft'];

export function isProviderId(s: string): s is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(s);
}

export interface ProviderIdentity {
  provider: ProviderId;
  /** The provider's stable user id: the only identifier kept. */
  subject: string;
  /** Present only when the provider gave one. */
  email?: string;
  /** True only when the provider vouches for the address (each adapter's own rule). */
  emailVerified: boolean;
  /** A private-relay address (Apple's): never used to link and never used to sign up, never stored. */
  emailIsRelay: boolean;
}

/** What the flow keeps for one start of a sign-in: all random, all sealed in the `__Host-oauth` cookie, nothing in D1. */
export interface OAuthStart {
  state: string;
  nonce: string;
  /** The PKCE verifier (43 base64url characters). */
  verifier: string;
  redirectUri: string;
}

/** What a callback carried, in the shape every provider reduces to. */
export interface CallbackParams {
  /** The `state` the provider sent back. */
  state: string | null;
  code: string | null;
  /** The provider's own error word (`access_denied`, `user_cancelled_authorize`), if it sent one. */
  error: string | null;
  /** Apple's `user` form field, on the first authorisation only: only its email is looked at. */
  userEmail: string | null;
}

export type ProviderFailure =
  | 'provider_error' // the provider said no (access denied, cancelled)
  | 'code_rejected' // the token endpoint refused the code (replayed, expired, wrong redirect)
  | 'provider_unavailable' // the provider could not be reached or answered something unusable
  | 'token_invalid'; // the ID token failed a check; `detail` says which

export class ProviderError extends Error {
  constructor(
    readonly failure: ProviderFailure,
    /** A code word for logs and tests (`bad_signature`, `wrong_aud`, `nonce_mismatch`, `alg_not_allowed`, ...). Never provider text. */
    readonly detail: string,
  ) {
    super(`${failure}:${detail}`);
    this.name = 'ProviderError';
  }
}

export interface IdentityProvider {
  readonly id: ProviderId;
  /** True for Apple: its callback is a cross-site POST, so the state cookie is SameSite=None (10.3). */
  readonly crossSiteCallback: boolean;
  /** The provider's authorisation URL for this start. */
  authorizationUrl(start: OAuthStart): Promise<string>;
  /** Reads the provider's callback (a GET's query, or Apple's POSTed form). Never throws on a missing field: it returns nulls. */
  readCallback(request: Request): Promise<CallbackParams>;
  /** Exchanges the code and validates what comes back; every token is dropped before this returns. Throws ProviderError. */
  complete(params: CallbackParams, start: OAuthStart): Promise<ProviderIdentity>;
}
