// The typed Env of the Worker: the bindings of wrangler.toml and the names of the secrets.
// Secrets are declared here as optional strings and are NEVER given a value in this repository
// (docs/seed-registry-architecture.md rule 6): an operator sets them with Cloudflare's tooling at launch (stage 13).

import type { JobMessage } from './jobs/messages';

export type EnvironmentName = 'development' | 'test' | 'staging' | 'production';

export interface Env {
  // bindings (placeholders in wrangler.toml)
  DB: D1Database;
  INDEX: R2Bucket;
  BACKUPS: R2Bucket;
  JOBS: Queue<JobMessage>;
  // plain variable
  ENVIRONMENT: string;
  // secrets (declared, never valued here). Each is read by exactly one module of a later stage.
  INDEX_SIGNING_KEY?: string; // stage 4: signHead only
  TURNSTILE_SECRET?: string; // stage 7: abuse/human.ts only
  POW_SECRET?: string; // stage 7
  IP_HMAC_SECRET?: string; // stage 7
  MAIL_API_KEY?: string; // stage 5: the mail adapter only
  BACKUP_ENCRYPTION_KEY?: string; // stage 11
}

const ENVIRONMENTS: readonly string[] = ['development', 'test', 'staging', 'production'];

/** The environment name, or 'production' when the variable is missing or unknown (the safe side). */
export function environmentName(env: Pick<Env, 'ENVIRONMENT'>): EnvironmentName {
  return ENVIRONMENTS.includes(env.ENVIRONMENT) ? (env.ENVIRONMENT as EnvironmentName) : 'production';
}
