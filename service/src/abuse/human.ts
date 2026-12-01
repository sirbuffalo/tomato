import { environmentName, type Env } from '../env';
import { secretBytes } from '../crypto/hash';
import type { Clock } from '../seams/clock';
import type { Random } from '../seams/random';
import { checkWork, offerWork, type WorkChallenge } from './pow';
import type { Human, HumanPurpose } from '../seams/human';
import type { TurnstileApi } from '../seams/turnstile';
import type { Settings } from '../settings';

type Runtime = { clock: Clock; random: Random };

export function workChallenge(env: Env, config: Settings, runtime: Runtime, purpose: HumanPurpose): Promise<WorkChallenge> | null {
  const key = secretBytes(env.POW_HMAC_SECRET);
  return key === null ? null : offerWork(key, runtime.random, purpose, runtime.clock.nowSeconds() + config.get('pow.ttl_s'), config.get('pow.maxnumber'));
}

function verificationId(random: Random): string {
  const bytes = random.bytes(16);
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function turnstileHuman(env: Env, settings: () => Promise<Settings>, api: () => TurnstileApi, runtime?: Runtime): Human {
  return {
    async requireHuman(request, purpose, who) {
      const signin = purpose === 'signup' || purpose === 'login_link';
      if (runtime === undefined && !signin) return { ok: false, reason: 'unavailable' };
      const config = await settings();
      if (purpose !== 'signup' && purpose !== 'list_seed' && !config.get('human_check.required_for').includes(purpose)) return { ok: true };
      const proof = request.headers.get('pow-solution');
      const scheme = config.get(!signin && (proof !== null || request.headers.has('authorization')) ? 'human_check.cli' : 'human_check.web');
      const local = ['development', 'test'].includes(environmentName(env));
      if (scheme === 'off' && local) return { ok: true };
      if (scheme === 'off' || (signin && scheme !== 'turnstile')) return { ok: false, reason: 'unavailable' };
      if (scheme === 'pow' || scheme === 'both') {
        const key = secretBytes(env.POW_HMAC_SECRET);
        if (runtime === undefined || key === null) return { ok: false, reason: 'unavailable' };
        const result = await checkWork(env.DB, key, proof, purpose, runtime.clock.nowSeconds());
        if (!result.ok || scheme === 'pow') return result;
      }
      if (!env.TURNSTILE_SECRET || !config.get('turnstile.site_key')) return { ok: false, reason: 'unavailable' };
      let hostname: string;
      try {
        const origin = new URL(config.get('site_origin'));
        if (origin.protocol !== 'https:' || origin.origin !== config.get('site_origin')) return { ok: false, reason: 'unavailable' };
        hostname = origin.hostname;
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      let token: unknown;
      try {
        const type = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
        if (type === 'application/x-www-form-urlencoded') token = new URLSearchParams(await request.text()).get('cf-turnstile-response');
        else if (type === 'application/json') token = ((await request.json()) as Record<string, unknown>)['cf-turnstile-response'];
      } catch {
        return { ok: false, reason: 'invalid' };
      }
      if (typeof token !== 'string' || token.length === 0) return { ok: false, reason: 'missing' };
      if (token.length > 2048) return { ok: false, reason: 'invalid' };
      const result = await api().verify({
        secret: env.TURNSTILE_SECRET, token, remoteIp: who.ip,
        ...(runtime === undefined || signin ? {} : { idempotencyKey: verificationId(runtime.random) }),
      });
      if (!result.ok) return { ok: false, reason: result.reason };
      if (result.hostname !== hostname || result.action !== purpose) return { ok: false, reason: 'invalid' };
      return { ok: true };
    },
  };
}
