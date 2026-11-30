// The account's part of the API (architecture 7, API.md): tokens (a SESSION only: a token cannot make a token) and device login.
import { pollDevice, startDevice } from '../auth/device';
import { listTokens, newTokenStatements, revokeToken, validateNewToken } from '../auth/tokens';
import { guardFailure, sessionStillThere } from '../db/guard';
import { ApiError, json } from '../errors';
import { kickMail } from '../mail/outbox';
import type { RateRule, Req, RouteSpec } from './guard';

const HOUR = 3_600;
const ACCOUNT_CHANGE: RateRule = { setting: 'rate.account_change_per_account_per_hour', per: 'account', windowS: HOUR, bucket: 'account_change' };

const tokensGet: RouteSpec = {
  method: 'GET', pattern: '/api/v1/tokens', kind: 'api', auth: 'session', stateChanging: false, csrf: 'none', rate: [], rateWhyNot: 'one indexed read of the signed-in account',
  handler: async (r) => json({ tokens: await listTokens(r.svc, (r.session as NonNullable<Req['session']>).accountId) }),
};

const tokensPost: RouteSpec = {
  method: 'POST', pattern: '/api/v1/tokens', kind: 'api', auth: 'session', stateChanging: true, csrf: 'session', fresh: true, rate: [ACCOUNT_CHANGE], bodyMax: 'body_max.tokens',
  handler: async (r) => {
    const session = r.session as NonNullable<Req['session']>;
    const spec = validateNewToken(r.svc, session.username, r.body);
    const created = await newTokenStatements(r.svc, session.accountId, spec, 'session');
    try {
      // the token is written only if the session that asked still exists (a recovery may have revoked it at this moment)
      await r.svc.db.batch([sessionStillThere(r.svc.db, session), ...created.statements]);
    } catch (e) {
      if (guardFailure(e) === 'session') throw new ApiError(401, 'unauthorized', 'A valid token or sign-in is needed.');
      throw e;
    }
    r.executionContext.waitUntil(kickMail(r.svc));
    // the one and only time the token is shown
    return json({ ...created.info, token: created.raw }, 201);
  },
};

const tokensDelete: RouteSpec = {
  method: 'DELETE', pattern: '/api/v1/tokens', kind: 'api', auth: 'session', stateChanging: true, csrf: 'session', rate: [ACCOUNT_CHANGE],
  handler: async (r) => {
    const id = r.url.searchParams.get('id') ?? '';
    if (!(await revokeToken(r.svc, (r.session as NonNullable<Req['session']>).accountId, id))) throw new ApiError(404, 'not_found', 'No such token.');
    return json({ id, revoked: true });
  },
};

const deviceStart: RouteSpec = {
  method: 'POST', pattern: '/api/v1/device', kind: 'api', auth: 'none', stateChanging: true, csrf: 'none',
  csrfWhyNot: 'no cookie and no session: the call grants nothing until a signed-in person approves the code in a browser', bodyMax: 'body_max.device',
  rate: [{ setting: 'rate.device_per_ip_per_hour', per: 'ip', windowS: HOUR }],
  handler: async (r) => json(await startDevice(r.svc, r.body, r.ipKey)),
};

const deviceToken: RouteSpec = {
  method: 'POST', pattern: '/api/v1/device/token', kind: 'api', auth: 'none', stateChanging: true, csrf: 'none',
  csrfWhyNot: 'no cookie and no session: the 256-bit device code is the credential, and the poll honours the interval', bodyMax: 'body_max.device',
  rate: [{ setting: 'rate.device_token_per_ip_per_hour', per: 'ip', windowS: HOUR }],
  handler: async (r) => {
    const code = typeof r.body.device_code === 'string' ? r.body.device_code : '';
    const res = await pollDevice(r.svc, code);
    r.executionContext.waitUntil(kickMail(r.svc));
    if (res.ok) return json({ token: res.token, prefix: res.prefix, scopes: res.scopes, expires_at: res.expires_at });
    const messages = {
      authorization_pending: 'The person has not approved yet. Keep polling at the interval.',
      slow_down: 'You are polling too fast. Use the new interval.',
      expired_token: 'The code expired, was used, or never existed.',
      access_denied: 'The person denied the request.',
    } as const;
    return json({ error: res.error, message: messages[res.error], ...(res.interval === undefined ? {} : { interval: res.interval }) }, 400);
  },
};

export const API_ROUTES: readonly RouteSpec[] = [tokensGet, tokensPost, tokensDelete, deviceStart, deviceToken];
