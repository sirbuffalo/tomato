import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { turnstileHuman } from '../../src/abuse/human';
import type { Env } from '../../src/env';
import type { TurnstileResult } from '../../src/seams/turnstile';
import { Settings, memorySettings } from '../../src/settings';

const request = (token = 'token') => new Request('https://seeds.tomatolang.com/signup', {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ 'cf-turnstile-response': token }),
});
const who = { ip: '192.0.2.1' };

describe('web sign-in human check', () => {
  it('requires a configured challenge with the expected hostname and purpose', async () => {
    const settings = () => Settings.load(memorySettings({ 'turnstile.site_key': 'site' }));
    let result: TurnstileResult = { ok: true, hostname: 'seeds.tomatolang.com', action: 'signup' };
    let calls = 0;
    const human = turnstileHuman({ ...env, TURNSTILE_SECRET: 'secret' } as Env, settings, () => ({ verify: async () => { calls++; return result; } }));
    expect(await human.requireHuman(request(), 'signup', who)).toEqual({ ok: true });
    expect(await human.requireHuman(request(), 'login_link', who)).toEqual({ ok: false, reason: 'invalid' });
    result = { ok: true, hostname: 'other.example', action: 'signup' };
    expect(await human.requireHuman(request(), 'signup', who)).toEqual({ ok: false, reason: 'invalid' });
    result = { ok: false, reason: 'replayed', errorCodes: ['timeout-or-duplicate'] };
    expect(await human.requireHuman(request(), 'signup', who)).toEqual({ ok: false, reason: 'replayed' });
    expect(await human.requireHuman(request(''), 'signup', who)).toEqual({ ok: false, reason: 'missing' });
    expect(await human.requireHuman(request('x'.repeat(2049)), 'signup', who)).toEqual({ ok: false, reason: 'invalid' });
    expect(await human.requireHuman(request(), 'report', who)).toEqual({ ok: false, reason: 'unavailable' });
    expect(calls).toBe(4);
  });
  it('fails closed without configuration', async () => {
    const human = turnstileHuman(env as Env, async () => Settings.defaults(), () => ({ verify: async () => ({ ok: true }) }));
    expect(await human.requireHuman(request(), 'signup', who)).toEqual({ ok: false, reason: 'unavailable' });
  });
});
