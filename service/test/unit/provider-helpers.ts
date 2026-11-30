// The five providers, switched on with TEST client ids and TEST secrets, each played by a fake server behind the FakeHttp seam.
import { resetJwksCache } from '../../src/auth/providers/jwks';
import { ORIGIN, Browser, harness, type Harness } from './auth-helpers';
import { FakeGitHub, FakeOidcProvider, appleTestKey, type FakeUser } from '../fakes/fake-providers';

// PUBLIC TEST VALUES (named TEST): client ids and secrets of no real application
export const TEST_CLIENT = { github: 'test-github-client', gitlab: 'test-gitlab-client', google: 'test-google-client.apps.example', microsoft: '11111111-2222-3333-4444-555555555555' };
export const TEST_CLIENT_SECRET = 'TEST-client-secret-public-test-value'; // public test value
export const APPLE = { team: 'TEAMTEST01', key: 'KEYTEST001', services: 'com.example.test.signin' };
export const TENANT = '9188040d-6c67-4c5b-b112-36a304b66dad';

export interface ProviderHarness extends Harness {
  google: FakeOidcProvider;
  gitlab: FakeOidcProvider;
  microsoft: FakeOidcProvider;
  apple: FakeOidcProvider;
  github: FakeGitHub;
}

export async function providerHarness(settings: Record<string, unknown> = {}, secrets: Record<string, unknown> = {}): Promise<ProviderHarness> {
  resetJwksCache();
  const apple = await appleTestKey();
  const h = harness({
    settings: {
      'signin.github.enabled': true,
      'signin.gitlab.enabled': true,
      'signin.google.enabled': true,
      'signin.apple.enabled': true,
      'signin.microsoft.enabled': true,
      'signin.github.client_id': TEST_CLIENT.github,
      'signin.gitlab.client_id': TEST_CLIENT.gitlab,
      'signin.google.client_id': TEST_CLIENT.google,
      'signin.microsoft.client_id': TEST_CLIENT.microsoft,
      'signin.apple.team_id': APPLE.team,
      'signin.apple.key_id': APPLE.key,
      'signin.apple.services_id': APPLE.services,
      ...settings,
    },
    secrets: {
      OAUTH_GITHUB_CLIENT_SECRET: TEST_CLIENT_SECRET,
      OAUTH_GITLAB_CLIENT_SECRET: TEST_CLIENT_SECRET,
      OAUTH_GOOGLE_CLIENT_SECRET: TEST_CLIENT_SECRET,
      OAUTH_MICROSOFT_CLIENT_SECRET: TEST_CLIENT_SECRET,
      APPLE_PRIVATE_KEY: apple.pem,
      ...secrets,
    },
  });
  const now = () => h.f.clock.nowSeconds();
  const plain = { kind: 'plain' as const, value: TEST_CLIENT_SECRET };
  const ph = h as ProviderHarness;
  ph.google = await new FakeOidcProvider(
    { issuer: 'https://accounts.google.com', authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token', jwks: 'https://www.googleapis.com/oauth2/v3/certs', clientId: TEST_CLIENT.google, secret: plain },
    now,
  ).install(h.f.http);
  ph.gitlab = await new FakeOidcProvider(
    { issuer: 'https://gitlab.com', authorize: 'https://gitlab.com/oauth/authorize', token: 'https://gitlab.com/oauth/token', jwks: 'https://gitlab.com/oauth/discovery/keys', clientId: TEST_CLIENT.gitlab, secret: plain },
    now,
  ).install(h.f.http);
  ph.microsoft = await new FakeOidcProvider(
    {
      issuer: 'https://login.microsoftonline.com',
      authorize: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      token: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      jwks: 'https://login.microsoftonline.com/common/discovery/v2.0/keys',
      clientId: TEST_CLIENT.microsoft,
      secret: plain,
      tenantIssuer: true,
    },
    now,
  ).install(h.f.http);
  ph.apple = await new FakeOidcProvider(
    {
      issuer: 'https://appleid.apple.com',
      authorize: 'https://appleid.apple.com/auth/authorize',
      token: 'https://appleid.apple.com/auth/token',
      jwks: 'https://appleid.apple.com/auth/keys',
      clientId: APPLE.services,
      secret: { kind: 'apple_jwt', publicKey: apple.publicKey, teamId: APPLE.team, keyId: APPLE.key, servicesId: APPLE.services },
      formPost: true,
    },
    now,
  ).install(h.f.http);
  ph.github = new FakeGitHub(TEST_CLIENT.github, TEST_CLIENT_SECRET).install(h.f.http);
  return ph;
}

/** Starts a flow. A link start is a POST that answers a page with the way on (see the route); this turns it into the redirect a browser would follow. */
async function startOf(b: Browser, path: string, purpose?: 'signin' | 'link'): Promise<Response> {
  if (purpose !== 'link') return b.get(path);
  const res = await b.postForm(path, { csrf: b.cookie('__Host-csrf')!, purpose: 'link' });
  if (res.status !== 200) return res;
  const html = await res.text();
  const m = /<a href="([^"]+)">Continue to/.exec(html);
  if (m === null) return new Response(html, { status: 500 });
  return new Response(null, { status: 303, headers: { location: m[1]!.replaceAll('&amp;', '&') } });
}

export type OidcName = 'google' | 'gitlab' | 'microsoft' | 'apple';

/**
 * One whole round of a provider sign-in in a browser: start, the person's consent at the fake provider, the callback (a GET, or Apple's POST and
 * its same-site continuation). Returns the final response (a redirect to /account or to the sign-up form, or a refusal page).
 */
export async function oidcRound(h: ProviderHarness, b: Browser, name: OidcName, user: FakeUser, opts: { purpose?: 'signin' | 'link'; mutateCallback?: (url: URL, form: Record<string, string>) => void } = {}): Promise<Response> {
  const start = await startOf(b, `/auth/${name}/start`, opts.purpose);
  if (start.status !== 303) return start;
  const fake = h[name];
  const { url, form } = await fake.consent(start.headers.get('location')!, user);
  const cb = new URL(url);
  opts.mutateCallback?.(cb, form);
  if (name === 'apple') {
    const res = await b.postForm(cb.pathname, form);
    if (res.status !== 303 || !res.headers.get('location')!.endsWith('/continue')) return res;
    return b.get(res.headers.get('location')!);
  }
  return b.get(`${cb.pathname}${cb.search}`);
}

export async function githubRound(h: ProviderHarness, b: Browser, user: { id: number; emails: Array<{ email: string; primary: boolean; verified: boolean }> }, opts: { purpose?: 'signin' | 'link'; mutateCallback?: (url: URL) => void } = {}): Promise<Response> {
  const start = await startOf(b, '/auth/github/start', opts.purpose);
  if (start.status !== 303) return start;
  const cb = new URL(h.github.consent(start.headers.get('location')!, user));
  opts.mutateCallback?.(cb);
  return b.get(`${cb.pathname}${cb.search}`);
}

/** Finishes a provider sign-up form (the username, and the address when asked). */
export async function finishSignupForm(b: Browser, username: string, email?: string): Promise<Response> {
  const form = await b.get('/auth/signup/provider');
  const html = await form.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  if (csrf === undefined) throw new Error(`no sign-up form (${form.status}): ${html.slice(0, 200)}`);
  return b.postForm('/auth/signup/provider', { csrf, username, ...(email === undefined ? {} : { email }) });
}

export { ORIGIN };
