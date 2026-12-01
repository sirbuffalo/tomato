// Cloudflare Turnstile's server side (architecture section 11.2). Only `src/abuse/human.ts` (stage 7)
// may use it. `siteverify` is the one network call; the adapter takes an injected `fetch` so tests can
// replace it with a fake that follows Cloudflare's published test secrets.

export type TurnstileResult =
  | { ok: true; hostname?: string; action?: string }
  | { ok: false; reason: 'invalid' | 'replayed' | 'unavailable'; errorCodes: string[] };

export interface TurnstileApi {
  verify(args: { secret: string; token: string; remoteIp?: string; idempotencyKey?: string }): Promise<TurnstileResult>;
}
