// "Tell a person from a script" (architecture section 11.1): ONE function, and no other code knows
// which scheme (Turnstile, proof of work) is in use. The narrow web implementation lives in `src/abuse/human.ts`;
// unsupported purposes and schemes fail closed.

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
