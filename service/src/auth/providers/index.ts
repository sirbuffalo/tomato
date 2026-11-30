// Which providers exist right now (architecture 10.1, 10.8). A provider is OFF until its setting `signin.PROVIDER.enabled` switches it on, and
// is usable only while its client id and its secret exist: a provider that is switched on without them is `misconfigured` (the reviewers' page
// shows it, and its button is not drawn). A provider that is off or misconfigured has NO ROUTE: `providerFor` returns null and the router answers 404.
import type { Env } from '../../env';
import type { Settings } from '../../settings';
import type { Svc } from '../svc';
import { appleProvider } from './apple';
import { githubProvider } from './github';
import { gitlabProvider, googleProvider, microsoftProvider } from './configs';
import { PROVIDER_IDS, type IdentityProvider, type ProviderId } from './types';

export type ProviderStatus = 'off' | 'misconfigured' | 'on';

type SecretName = 'OAUTH_GITHUB_CLIENT_SECRET' | 'OAUTH_GITLAB_CLIENT_SECRET' | 'OAUTH_GOOGLE_CLIENT_SECRET' | 'OAUTH_MICROSOFT_CLIENT_SECRET';
const SECRET: Record<Exclude<ProviderId, 'apple'>, SecretName> = {
  github: 'OAUTH_GITHUB_CLIENT_SECRET',
  gitlab: 'OAUTH_GITLAB_CLIENT_SECRET',
  google: 'OAUTH_GOOGLE_CLIENT_SECRET',
  microsoft: 'OAUTH_MICROSOFT_CLIENT_SECRET',
};

/** A secret that is present (an OAuth client secret is not always long, so only "not empty and not tiny"). */
function present(v: string | undefined, min = 8): v is string {
  return typeof v === 'string' && v.length >= min;
}

function enabled(s: Settings, id: ProviderId): boolean {
  switch (id) {
    case 'github':
      return s.get('signin.github.enabled');
    case 'gitlab':
      return s.get('signin.gitlab.enabled');
    case 'google':
      return s.get('signin.google.enabled');
    case 'apple':
      return s.get('signin.apple.enabled');
    case 'microsoft':
      return s.get('signin.microsoft.enabled');
  }
}

function clientId(s: Settings, id: Exclude<ProviderId, 'apple'>): string {
  switch (id) {
    case 'github':
      return s.get('signin.github.client_id');
    case 'gitlab':
      return s.get('signin.gitlab.client_id');
    case 'google':
      return s.get('signin.google.client_id');
    case 'microsoft':
      return s.get('signin.microsoft.client_id');
  }
}

function gitlabIssuerOk(issuer: string): boolean {
  try {
    const u = new URL(issuer);
    return u.protocol === 'https:' && u.username === '' && u.password === '' && u.search === '' && u.hash === '';
  } catch {
    return false;
  }
}

export function providerStatus(env: Pick<Env, 'APPLE_PRIVATE_KEY' | 'OAUTH_GITHUB_CLIENT_SECRET' | 'OAUTH_GITLAB_CLIENT_SECRET' | 'OAUTH_GOOGLE_CLIENT_SECRET' | 'OAUTH_MICROSOFT_CLIENT_SECRET'>, s: Settings, id: ProviderId): ProviderStatus {
  if (!enabled(s, id)) return 'off';
  if (id === 'apple') {
    const ok = present(env.APPLE_PRIVATE_KEY, 32) && s.get('signin.apple.team_id') !== '' && s.get('signin.apple.key_id') !== '' && s.get('signin.apple.services_id') !== '';
    return ok ? 'on' : 'misconfigured';
  }
  if (clientId(s, id) === '' || !present(env[SECRET[id]])) return 'misconfigured';
  if (id === 'gitlab' && !gitlabIssuerOk(s.get('signin.gitlab.issuer'))) return 'misconfigured';
  return 'on';
}

export function allProviderStatuses(env: Parameters<typeof providerStatus>[0], s: Settings): Record<ProviderId, ProviderStatus> {
  return Object.fromEntries(PROVIDER_IDS.map((id) => [id, providerStatus(env, s, id)])) as Record<ProviderId, ProviderStatus>;
}

/** The adapter of a provider that is on; null for one that is off or misconfigured (no route). */
export function providerFor(svc: Svc, id: ProviderId): IdentityProvider | null {
  const s = svc.settings;
  if (providerStatus(svc.env, s, id) !== 'on') return null;
  if (id === 'apple') {
    return appleProvider(svc, {
      teamId: s.get('signin.apple.team_id'),
      keyId: s.get('signin.apple.key_id'),
      servicesId: s.get('signin.apple.services_id'),
      secretTtlS: s.get('signin.apple.secret_ttl_s'),
      privateKeyPem: svc.env.APPLE_PRIVATE_KEY as string,
    });
  }
  const secret = svc.env[SECRET[id]] as string;
  const cid = clientId(s, id);
  switch (id) {
    case 'github':
      return githubProvider(svc, cid, secret);
    case 'gitlab':
      return gitlabProvider(svc, s.get('signin.gitlab.issuer'), cid, secret);
    case 'google':
      return googleProvider(svc, cid, secret);
    case 'microsoft':
      return microsoftProvider(svc, cid, secret);
  }
}

export function redirectUri(s: Settings, id: ProviderId): string {
  return `${s.get('site_origin')}/auth/${id}/callback`;
}
