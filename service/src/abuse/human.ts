// Narrow web sign-in check. Other purposes and schemes stay closed until their implementation exists.
import type { Env } from '../env';
import type { Human } from '../seams/human';
import type { TurnstileApi } from '../seams/turnstile';
import type { Settings } from '../settings';

export function turnstileHuman(env: Env, settings: () => Promise<Settings>, api: () => TurnstileApi): Human {
  return {
    async requireHuman(request, purpose, who) {
      if (purpose !== 'signup' && purpose !== 'login_link') return { ok: false, reason: 'unavailable' };
      const config = await settings();
      if (config.get('human_check.web') !== 'turnstile' || !env.TURNSTILE_SECRET || !config.get('turnstile.site_key')) return { ok: false, reason: 'unavailable' };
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
      const result = await api().verify({ secret: env.TURNSTILE_SECRET, token, remoteIp: who.ip });
      if (!result.ok) return { ok: false, reason: result.reason };
      if (result.hostname !== hostname || result.action !== purpose) return { ok: false, reason: 'invalid' };
      return { ok: true };
    },
  };
}
