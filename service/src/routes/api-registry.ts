import type { RateRule, RouteSpec } from './guard';
import { challenge, me, names, releaseName, report, requestName, verification } from './registry-people';
import { catalog, seedDependents, seedDetail, seedVersion } from './registry-read';
import { askVersion, listSeed, moveSource, refreshSeed, withdrawSeed, yankVersion } from './registry-seeds';

const HOUR = 3_600;
const DAY = 86_400;
const SEED = '/api/v1/seeds/:owner/:name';
const VERSION = `${SEED}/versions/:version`;
const PUBLIC: Pick<RouteSpec, 'kind' | 'auth' | 'stateChanging' | 'csrf' | 'rate'> = {
  kind: 'api', auth: 'public', stateChanging: false, csrf: 'none', rate: [],
};
const OWNER = { kind: 'api', auth: 'session-or-token', stateChanging: true, csrf: 'session', idempotent: true } as const;
const ANON = {
  kind: 'api', auth: 'public', stateChanging: true, csrf: 'none', idempotent: true,
  csrfWhyNot: 'the caller gains no authority from a session cookie; this route has the same anonymous behavior with or without one',
} as const;
const IP = (setting: RateRule['setting'], windowS: number): RateRule => ({ setting, per: 'ip', windowS });
const ACCOUNT = (setting: RateRule['setting'], windowS: number, bucket?: string): RateRule =>
  ({ setting, per: 'account', windowS, ...(bucket === undefined ? {} : { bucket }) });
export const REGISTRY_CHANGE = ACCOUNT('rate.registry_change_per_account_per_hour', HOUR, 'registry_change');
const YANK = ACCOUNT('rate.yank_per_account_per_day', DAY, 'owner_yank');

export const REGISTRY_ROUTES: readonly RouteSpec[] = [
  { ...PUBLIC, method: 'GET', pattern: '/api/v1/seeds', handler: catalog },
  { ...OWNER, method: 'POST', pattern: '/api/v1/seeds', handler: listSeed, bodyMax: 'body_max.seeds',
    rate: [IP('rate.list_seed_per_ip_per_day', DAY), ACCOUNT('rate.list_seed_per_account_per_day', DAY)] },
  { ...PUBLIC, method: 'GET', pattern: SEED, auth: 'optional', handler: seedDetail },
  { ...PUBLIC, method: 'GET', pattern: VERSION, auth: 'optional', handler: seedVersion },
  { ...PUBLIC, method: 'GET', pattern: `${SEED}/dependents`, handler: seedDependents },
  { ...OWNER, method: 'POST', pattern: `${SEED}/refresh`, handler: refreshSeed, rate: [ACCOUNT('rate.refresh_per_account_per_hour', HOUR)] },
  { ...OWNER, method: 'PUT', pattern: `${SEED}/source`, handler: moveSource, bodyMax: 'body_max.source', rate: [REGISTRY_CHANGE] },
  { ...OWNER, method: 'DELETE', pattern: SEED, handler: withdrawSeed, rate: [REGISTRY_CHANGE] },
  { ...OWNER, method: 'POST', pattern: `${VERSION}/yank`, handler: yankVersion, bodyMax: 'body_max.yank', rate: [YANK] },
  { ...OWNER, method: 'DELETE', pattern: `${VERSION}/yank`, handler: yankVersion, rate: [YANK] },
  { ...ANON, method: 'POST', pattern: '/api/v1/ask', handler: askVersion, bodyMax: 'body_max.ask', rate: [IP('rate.ask_per_ip_per_hour', HOUR)] },
  { ...PUBLIC, method: 'GET', pattern: '/api/v1/names', auth: 'session-or-token', handler: names },
  { ...OWNER, method: 'POST', pattern: '/api/v1/names', handler: requestName, bodyMax: 'body_max.names', rate: [REGISTRY_CHANGE] },
  { ...OWNER, method: 'DELETE', pattern: '/api/v1/names', handler: releaseName, rate: [REGISTRY_CHANGE] },
  { ...OWNER, method: 'POST', pattern: '/api/v1/verification', handler: verification, bodyMax: 'body_max.verification', rate: [REGISTRY_CHANGE] },
  { ...ANON, method: 'POST', pattern: '/api/v1/reports', handler: report, bodyMax: 'body_max.reports', rate: [IP('rate.report_per_ip_per_day', DAY)] },
  { ...PUBLIC, method: 'GET', pattern: '/api/v1/challenge', handler: challenge, rate: [IP('rate.challenge_per_ip_per_hour', HOUR)] },
  { ...PUBLIC, method: 'GET', pattern: '/api/v1/me', auth: 'session-or-token', handler: me },
];
