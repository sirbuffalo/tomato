// Fake sign-in providers (architecture 10.8): each one plays a real provider's DOCUMENTED endpoints (written from its documentation read on
// 2026-11-30, not recorded from the real service: NOTES.md says so) behind the FakeHttp seam, so the REAL adapters run against them.
// Keys are made with WebCrypto when a test starts: no private key is committed. An ID token can be made wrong on purpose (`tamper`).
import { base64url, utf8 } from '../../src/crypto/bytes';
import { sha256 } from '../../src/crypto/hash';
import type { FakeHttp } from './fake-http';

export type Tamper = 'none' | 'wrong_aud' | 'wrong_iss' | 'expired' | 'alg_none' | 'alg_hs256' | 'unknown_kid' | 'wrong_nonce' | 'bad_signature' | 'multi_aud_no_azp' | 'wrong_tenant';

export interface FakeUser {
  sub: string;
  email?: string;
  emailVerified?: boolean | 'true' | 'false';
  /** Apple: is_private_email. */
  privateEmail?: boolean | 'true' | 'false';
  /** Microsoft: the tenant and xms_edov. */
  tid?: string;
  xmsEdov?: boolean;
  /** Apple: the address arrives in the ID token and the `user` field on the FIRST authorisation only. */
  firstTime?: boolean;
}

export interface OidcFakeConfig {
  issuer: string;
  authorize: string;
  token: string;
  jwks: string;
  clientId: string;
  /** How the token endpoint checks the client secret: a plain string, or Apple's signed JWT (checked with this public key). */
  secret: { kind: 'plain'; value: string } | { kind: 'apple_jwt'; publicKey: CryptoKey; teamId: string; keyId: string; servicesId: string };
  /** Apple: the callback is a POSTed form. */
  formPost?: boolean;
  /** Microsoft: iss depends on the tenant. */
  tenantIssuer?: boolean;
}

interface IssuedCode {
  user: FakeUser;
  nonce: string;
  challenge: string | null;
  redirectUri: string;
  used: boolean;
}

async function rsaKey(): Promise<{ priv: CryptoKey; jwk: JsonWebKey }> {
  const pair = (await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  return { priv: pair.privateKey, jwk: (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey };
}

const b64json = (v: unknown): string => base64url(utf8(JSON.stringify(v)));

/** A fake OpenID Connect provider: the authorisation step (the person's consent), the token endpoint, the JWKS. */
export class FakeOidcProvider {
  private key!: { priv: CryptoKey; jwk: JsonWebKey };
  private readonly codes = new Map<string, IssuedCode>();
  private n = 0;
  tamper: Tamper = 'none';
  down = false;
  /** Every client secret the token endpoint received (Apple's is a JWT the test inspects). */
  readonly secretsSeen: string[] = [];
  readonly tokenRequests: Array<Record<string, string>> = [];
  readonly jwksFetches: number[] = [];
  /** Access tokens handed out: a test checks that none is stored anywhere. */
  readonly accessTokens: string[] = [];
  readonly idTokens: string[] = [];

  constructor(
    readonly cfg: OidcFakeConfig,
    private readonly now: () => number,
  ) {}

  async install(http: FakeHttp): Promise<this> {
    this.key = await rsaKey();
    http.on(this.cfg.jwks, () => {
      this.jwksFetches.push(this.now());
      if (this.down) return new Response('down', { status: 503 });
      return Response.json({ keys: [{ ...this.key.jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] });
    });
    http.on(this.cfg.token, (req) => this.tokenEndpoint(req));
    return this;
  }

  /**
   * The person signs in at the provider and consents: from the authorisation URL the Worker redirected to, returns what the provider sends back
   * (the callback URL for a GET, or the form fields for Apple's form_post).
   */
  async consent(authorizationUrl: string, user: FakeUser): Promise<{ url: string; form: Record<string, string> }> {
    const u = new URL(authorizationUrl);
    if (`${u.origin}${u.pathname}` !== this.cfg.authorize) throw new Error(`fake ${this.cfg.issuer}: unexpected authorisation URL`);
    if (u.searchParams.get('client_id') !== this.cfg.clientId) throw new Error('fake provider: wrong client_id');
    const code = `code-${++this.n}-${Math.floor(Math.random() * 1e9)}`;
    this.codes.set(code, {
      user,
      nonce: u.searchParams.get('nonce') ?? '',
      challenge: u.searchParams.get('code_challenge'),
      redirectUri: u.searchParams.get('redirect_uri') ?? '',
      used: false,
    });
    const state = u.searchParams.get('state') ?? '';
    const redirect = u.searchParams.get('redirect_uri') ?? '';
    const form: Record<string, string> = { code, state };
    if (this.cfg.formPost && user.firstTime === true && user.email !== undefined) form.user = JSON.stringify({ name: { firstName: 'Ada', lastName: 'L' }, email: user.email });
    return { url: `${redirect}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`, form };
  }

  private async tokenEndpoint(req: Request): Promise<Response> {
    if (this.down) return new Response('down', { status: 503 });
    const f = Object.fromEntries(new URLSearchParams(await req.text()));
    this.tokenRequests.push(f);
    const bad = (error: string) => Response.json({ error }, { status: 400 });
    if (f.grant_type !== 'authorization_code') return bad('unsupported_grant_type');
    if (f.client_id !== this.cfg.clientId) return bad('invalid_client');
    this.secretsSeen.push(f.client_secret ?? '');
    if (!(await this.secretOk(f.client_secret ?? ''))) return Response.json({ error: 'invalid_client' }, { status: 401 });
    const c = this.codes.get(f.code ?? '');
    if (c === undefined || c.used) return bad('invalid_grant'); // a replayed or unknown code
    c.used = true;
    if (f.redirect_uri !== c.redirectUri) return bad('invalid_grant');
    if (c.challenge !== null) {
      // PKCE: the verifier must hash to the challenge of THIS code
      const expect = base64url(await sha256(utf8(f.code_verifier ?? '')));
      if (expect !== c.challenge) return bad('invalid_grant');
    }
    const access = `at-${this.cfg.issuer.length}-${++this.n}-secretaccess`;
    const idToken = await this.idToken(c);
    this.accessTokens.push(access);
    this.idTokens.push(idToken);
    return Response.json({ access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: `rt-${this.n}-secretrefresh`, id_token: idToken });
  }

  private async secretOk(secret: string): Promise<boolean> {
    if (this.cfg.secret.kind === 'plain') return secret === this.cfg.secret.value;
    // Apple: a JWT signed with the team's key; this fake checks it as Apple documents
    const parts = secret.split('.');
    if (parts.length !== 3) return false;
    const header = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(parts[0]!.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0))));
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(parts[1]!.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0))));
    const sig = Uint8Array.from(atob(parts[2]!.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice(0, (4 - (parts[2]!.length % 4)) % 4)), (ch) => ch.charCodeAt(0));
    const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, this.cfg.secret.publicKey, sig, utf8(`${parts[0]}.${parts[1]}`));
    const s = this.cfg.secret;
    return ok && header.alg === 'ES256' && header.kid === s.keyId && claims.iss === s.teamId && claims.sub === s.servicesId && claims.aud === 'https://appleid.apple.com' && claims.exp > this.now() && claims.exp - claims.iat <= 15_777_000;
  }

  private async idToken(c: IssuedCode): Promise<string> {
    const now = this.now();
    const u = c.user;
    const iss = this.cfg.tenantIssuer ? `https://login.microsoftonline.com/${u.tid ?? '00000000-0000-0000-0000-000000000000'}/v2.0` : this.cfg.issuer;
    const claims: Record<string, unknown> = { iss, aud: this.cfg.clientId, sub: u.sub, iat: now, exp: now + 600, nonce: c.nonce };
    const appleNoEmail = this.cfg.formPost === true && u.firstTime === false;
    if (u.email !== undefined && !appleNoEmail) claims.email = u.email;
    if (u.emailVerified !== undefined && !appleNoEmail) claims.email_verified = u.emailVerified;
    if (u.privateEmail !== undefined && !appleNoEmail) claims.is_private_email = u.privateEmail;
    if (u.tid !== undefined) claims.tid = u.tid;
    if (u.xmsEdov !== undefined) claims.xms_edov = u.xmsEdov;
    let header: Record<string, unknown> = { alg: 'RS256', kid: 'k1', typ: 'JWT' };
    switch (this.tamper) {
      case 'wrong_aud':
        claims.aud = 'someone-elses-client';
        break;
      case 'multi_aud_no_azp':
        claims.aud = [this.cfg.clientId, 'another-client'];
        break;
      case 'wrong_iss':
        claims.iss = 'https://evil.example';
        break;
      case 'wrong_tenant':
        // the issuer names one tenant and the token's own `tid` another (a multi-tenant issuer is checked per token)
        claims.tid = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
        break;
      case 'expired':
        claims.iat = now - 7200;
        claims.exp = now - 3600;
        break;
      case 'wrong_nonce':
        claims.nonce = 'not-the-sealed-nonce';
        break;
      case 'unknown_kid':
        header = { ...header, kid: 'k-unknown' };
        break;
      case 'alg_none':
        return `${b64json({ alg: 'none', typ: 'JWT' })}.${b64json(claims)}.`;
      case 'alg_hs256': {
        // an attacker signs with HMAC using the PUBLIC key's modulus as the "secret" (the classic confusion)
        const h = `${b64json({ alg: 'HS256', kid: 'k1' })}.${b64json(claims)}`;
        const k = await crypto.subtle.importKey('raw', utf8(String(this.key.jwk.n)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
        return `${h}.${base64url(new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8(h))))}`;
      }
      default:
        break;
    }
    const signingInput = `${b64json(header)}.${b64json(claims)}`;
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', this.key.priv, utf8(signingInput)));
    if (this.tamper === 'bad_signature') sig[0] = (sig[0] as number) ^ 0xff;
    return `${signingInput}.${base64url(sig)}`;
  }
}

/** A fake GitHub: the OAuth token endpoint, `GET /user`, `GET /user/emails`, and the token revocation of the OAuth Apps API. */
export class FakeGitHub {
  private readonly codes = new Map<string, { user: { id: number; emails: Array<{ email: string; primary: boolean; verified: boolean; visibility: string | null }> }; challenge: string | null; redirect: string; used: boolean }>();
  private readonly live = new Map<string, { id: number; emails: Array<{ email: string; primary: boolean; verified: boolean; visibility: string | null }> }>();
  private n = 0;
  /** Every use of an access token, by endpoint: the adapter must use it for /user and /user/emails only, then revoke it. */
  readonly tokenUses: Array<{ endpoint: string; token: string }> = [];
  readonly revoked: string[] = [];
  readonly accessTokens: string[] = [];
  down = false;

  constructor(
    readonly clientId: string,
    readonly clientSecret: string,
  ) {}

  install(http: FakeHttp): this {
    http.on('https://github.com/login/oauth/access_token', async (req) => {
      if (this.down) return new Response('down', { status: 503 });
      const f = Object.fromEntries(new URLSearchParams(await req.text()));
      const c = this.codes.get(f.code ?? '');
      // GitHub answers 200 with an `error` field for a bad code (its documented behaviour)
      if (f.client_id !== this.clientId || f.client_secret !== this.clientSecret) return Response.json({ error: 'incorrect_client_credentials' });
      if (c === undefined || c.used) return Response.json({ error: 'bad_verification_code' });
      c.used = true;
      if (f.redirect_uri !== c.redirect) return Response.json({ error: 'redirect_uri_mismatch' });
      if (c.challenge !== null && base64url(await sha256(utf8(f.code_verifier ?? ''))) !== c.challenge) return Response.json({ error: 'bad_verification_code' });
      const token = `gho_fake${++this.n}secretaccesstoken`;
      this.live.set(token, c.user);
      this.accessTokens.push(token);
      return Response.json({ access_token: token, scope: 'read:user,user:email', token_type: 'bearer' });
    });
    const authed = (endpoint: string, f: (u: { id: number; emails: Array<{ email: string; primary: boolean; verified: boolean; visibility: string | null }> }) => Response) => (req: Request) => {
      const token = (req.headers.get('authorization') ?? '').replace(/^Bearer /, '');
      this.tokenUses.push({ endpoint, token });
      if (req.headers.get('user-agent') === null) return new Response('UA required', { status: 403 });
      const u = this.live.get(token);
      return u === undefined ? new Response('{"message":"Bad credentials"}', { status: 401 }) : f(u);
    };
    http.on('https://api.github.com/user', authed('user', (u) => Response.json({ login: 'octo', id: u.id, name: 'A Name', avatar_url: 'https://x/y.png', email: null })));
    http.on('https://api.github.com/user/emails', authed('emails', (u) => Response.json(u.emails)));
    http.on(`https://api.github.com/applications/${this.clientId}/token`, async (req) => {
      const basic = req.headers.get('authorization') ?? '';
      if (basic !== `Basic ${btoa(`${this.clientId}:${this.clientSecret}`)}` || req.method !== 'DELETE') return new Response(null, { status: 404 });
      const body = (await req.json()) as { access_token: string };
      this.revoked.push(body.access_token);
      this.live.delete(body.access_token);
      return new Response(null, { status: 204 });
    });
    return this;
  }

  consent(authorizationUrl: string, user: { id: number; emails: Array<{ email: string; primary: boolean; verified: boolean; visibility?: string | null }> }): string {
    const u = new URL(authorizationUrl);
    if (`${u.origin}${u.pathname}` !== 'https://github.com/login/oauth/authorize') throw new Error('fake GitHub: unexpected URL');
    const code = `ghcode${++this.n}`;
    this.codes.set(code, { user: { id: user.id, emails: user.emails.map((e) => ({ visibility: null, ...e })) }, challenge: u.searchParams.get('code_challenge'), redirect: u.searchParams.get('redirect_uri') ?? '', used: false });
    return `${u.searchParams.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state') ?? '')}`;
  }
}

/** An Apple `.p8`-like key made for the test: the PKCS#8 PEM text (the Worker secret APPLE_PRIVATE_KEY of a test) and its public half. */
export async function appleTestKey(): Promise<{ pem: string; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
  let bin = '';
  for (const x of der) bin += String.fromCharCode(x);
  const body = btoa(bin).replace(/(.{64})/g, '$1\n');
  const label = 'PRIVATE KEY';
  return { pem: `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`, publicKey: pair.publicKey };
}
