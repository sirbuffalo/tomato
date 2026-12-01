import { ApiError } from '../errors';
import type { AppContext } from '../app';
import { allProviderStatuses } from '../auth/providers';
import { PROVIDER_IDS } from '../auth/providers/types';
import { providerLabel } from '../auth/provider-flow';
import { fullNameProblem } from '../rules/names';
import type { Router } from '../router';
import {
  seedApiPath, seedsApi, withQuery,
  type ApiDispatch, type Catalog, type Dependents, type MySeeds, type SeedDetail, type Version,
} from '../web/seeds/api';
import { catalogPage, mySeedsPage } from '../web/seeds/catalog';
import { dependentsPage, detailPage } from '../web/seeds/detail';
import { seedPage, statusPath } from '../web/seeds/layout';
import { POLICY_PAGE, privacyPage } from '../web/seeds/policy';
import { authorStatusPage, submitPage } from '../web/seeds/submit';
import { mountRoutes, type Req, type RouteSpec } from './guard';
import { seedFormRoutes } from './seed-forms';
import { redirect } from './respond';

function get(pattern: string, handler: RouteSpec['handler'], auth: 'none' | 'session' = 'none'): RouteSpec {
  return { method: 'GET', pattern, kind: 'page', auth, stateChanging: false, csrf: 'none', rate: [], handler };
}

function seedName(r: Req): string {
  const seed = `${r.params.owner}/${r.params.name}`;
  if (fullNameProblem(seed) !== '') throw notFound();
  return seed;
}

function notFound(): ApiError {
  return new ApiError(404, 'not_found', 'That seed or version could not be found.');
}

function seedSiteRoutes(dispatch: ApiDispatch): RouteSpec[] {
  const api = seedsApi(dispatch);
  const catalog = async (r: Req) => {
    const q = (r.url.searchParams.get('q') ?? '').trim();
    const result = await api<Catalog>(r, withQuery('/api/v1/seeds', { q, after: r.url.searchParams.get('after') }));
    return seedPage(r, 'Browse seeds', catalogPage(result, q));
  };
  const detail = async (r: Req) => {
    const seed = seedName(r);
    const ver = r.params.version;
    const path = seedApiPath(seed);
    const accountOwner = r.session?.username === r.params.owner;
    const data = await api<SeedDetail>(r, withQuery(path, { versions_after: r.url.searchParams.get('versions_after') }));
    const version = ver === undefined || data.status === 'taken_down' ? undefined : await api<Version>(r, path + '/versions/' + encodeURIComponent(ver));
    return seedPage(r, version === undefined ? seed : `${seed} v${version.version}`, detailPage(data, accountOwner, version));
  };
  return [
    get('/', catalog),
    get('/seeds', catalog),
    get('/seeds/:owner/:name', detail),
    get('/seeds/:owner/:name/versions/:version', detail),
    get('/seeds/:owner/:name/dependents', async (r) => {
      const seed = seedName(r);
      const result = await api<Dependents>(r, withQuery(seedApiPath(seed) + '/dependents', { after: r.url.searchParams.get('after') }));
      return seedPage(r, `Used by · ${seed}`, dependentsPage(result));
    }),
    get('/submit', async (r) => {
      const result = submitPage(r);
      return seedPage(r, 'Submit a seed', result.body, {
        ...(result.script === undefined ? {} : { script: result.script }),
        ...(result.status === undefined ? {} : { status: result.status }),
        ...(result.cookie === undefined ? {} : { cookies: [result.cookie] }),
      });
    }),
    get('/account/seeds', async (r) => {
      const result = await api<MySeeds>(r, withQuery('/api/v1/me', { after: r.url.searchParams.get('after') }));
      return seedPage(r, 'Your seeds', mySeedsPage(result));
    }, 'session'),
    get('/account/seeds/:owner/:name', async (r) => {
      const seed = seedName(r);
      if (r.session?.username !== r.params.owner) throw notFound();
      const data = await api<SeedDetail>(r, seedApiPath(seed));
      const c = r.csrf();
      const status = authorStatusPage(data, r.svc.settings.get('site_status_poll_s') * 1000, r.svc.settings.get('site_status_poll_for_s') * 1000, c.value);
      return seedPage(r, `${seed} · Submission status`, status.body, {
        ...(status.script === undefined ? {} : { script: status.script }),
        cookies: c.cookie === null ? [] : [c.cookie],
      });
    }, 'session'),
    {
      method: 'POST', pattern: '/account/seeds/:owner/:name/refresh', kind: 'page',
      auth: 'session', csrf: 'session', stateChanging: true, bodyMax: 'body_max.seeds',
      rate: [], rateWhyNot: 'the in-process API enforces the owner refresh limits',
      async handler(r) {
        const seed = seedName(r);
        if (r.session?.username !== r.params.owner) throw notFound();
        await api(r, seedApiPath(seed) + '/refresh', { method: 'POST' });
        return redirect(statusPath(seed));
      },
    },
    get('/privacy', async (r) => {
      const providers = allProviderStatuses(r.svc.env, r.svc.settings);
      const enabled = PROVIDER_IDS.filter((id) => providers[id] === 'on').map(providerLabel);
      return seedPage(r, 'Privacy', privacyPage(r.svc.settings.get('site_privacy_effective_date'), enabled, r.svc.settings.get('mail.provider')));
    }),
    get('/policy', async (r) => seedPage(r, 'Listing policy', POLICY_PAGE)),
    ...seedFormRoutes(api),
  ];
}

export function mountSeedSite(router: Router<AppContext>): void {
  mountRoutes(router, seedSiteRoutes((request, r) => router.dispatch(request, {
    env: r.svc.env,
    deps: r.svc.deps,
    executionContext: r.executionContext,
  })));
}
