// "Tell a person from a script" (architecture section 11.1): ONE function, and no other code knows
// which scheme (Turnstile, proof of work) is in use. Stage 7 writes the real one in `src/abuse/human.ts`;
// stage 0 has the types, a fake, and a production default that FAILS CLOSED.

export type HumanPurpose = 'signup' | 'login_link' | 'list_seed' | 'verify_request' | 'report';

export interface ChallengeOffer {
  scheme: string;
  /** Scheme-specific; stage 7 defines it. */
  data: Record<string, unknown>;
}

export type HumanFailure = 'missing' | 'invalid' | 'expired' | 'replayed' | 'unavailable';

export type HumanResult =
  | { ok: true }
  | { ok: false; reason: HumanFailure; challenge?: ChallengeOffer };

export interface HumanWho {
  /** The client address. Used for rate limits and siteverify's remoteip; never stored in clear. */
  ip: string;
  accountId?: number;
}

export interface Human {
  requireHuman(request: Request, purpose: HumanPurpose, who: HumanWho): Promise<HumanResult>;
}
