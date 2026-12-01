// The typed Env of the Worker: the bindings of wrangler.toml and the names of the secrets.
// Secrets are declared here as optional strings and are NEVER given a value in this repository
// (docs/seed-registry-architecture.md rule 6): an operator sets them with Cloudflare's tooling at launch (stage 13).

import type { EmailBinding } from './adapters/cloudflare-email';
import type { JobMessage } from './jobs/messages';

export type EnvironmentName = 'development' | 'test' | 'staging' | 'production';

export interface Env {
  // bindings (placeholders in wrangler.toml)
  DB: D1Database;
  INDEX: R2Bucket;
  BACKUPS: R2Bucket;
  JOBS: Queue<JobMessage>;
  /** The dead-letter queue: a job that failed `queue_max_retries` times is put here by the consumer (and by the Queue itself past `max_retries`). Nothing consumes it; a reviewer reads it. */
  DEAD_JOBS: Queue<{ message: JobMessage; why: string }>;
  // the Cloudflare Email Service binding `[[send_email]] name = "EMAIL"` (10.5): added to the production configuration at launch (26.2); absent here
  EMAIL?: EmailBinding;
  // plain variable
  ENVIRONMENT: string;
  /** Used only by the restricted private sign-in rehearsal. */
  STAGING_SIGNIN_ONLY?: string;
  /** Set by the dedicated account-only entrypoint, not by deployment configuration. */
  ACCOUNT_ONLY?: string;
  STAGING_MAIL_RECIPIENT?: string;
  STAGING_MAIL_DIAGNOSTICS?: string;
  // secrets (declared, never valued here; the names of architecture 26.4, the code's Env is the truth). Each is read by exactly one module of a later stage.
  INDEX_SIGNING_KEY?: string; // stage 4: signHead and signCheckpoint only
  INDEX_SIGNING_KEY_NEXT?: string; // stage 4: during a key rotation only
  SEAL_KEY?: string; // stage 5: the sealed outbox
  EMAIL_HMAC_KEY?: string; // stage 5: email_hash
  IP_HMAC_KEY?: string; // stage 7: ip_hmac
  POW_HMAC_SECRET?: string; // stage 7: proof-of-work challenges
  TURNSTILE_SECRET?: string; // abuse/human.ts only
  OAUTH_GITHUB_CLIENT_SECRET?: string; // stage 5
  OAUTH_GITLAB_CLIENT_SECRET?: string; // stage 5
  OAUTH_GOOGLE_CLIENT_SECRET?: string; // stage 5
  OAUTH_MICROSOFT_CLIENT_SECRET?: string; // stage 5
  APPLE_PRIVATE_KEY?: string; // stage 5: the Apple .p8
  MAIL_API_KEY?: string; // stage 5: the mail adapter only
  // configuration that is not secret but is set at launch (26.4)
  BACKUP_PUBLIC_KEY?: string; // stage 11: the key backups are encrypted TO (the private half stays with Davis)
  ACCESS_TEAM_DOMAIN?: string; // stage 8
  ACCESS_AUDIENCE?: string; // stage 8
}

const ENVIRONMENTS: readonly string[] = ['development', 'test', 'staging', 'production'];

/** The environment name, or 'production' when the variable is missing or unknown (the safe side). */
export function environmentName(env: Pick<Env, 'ENVIRONMENT'>): EnvironmentName {
  return ENVIRONMENTS.includes(env.ENVIRONMENT) ? (env.ENVIRONMENT as EnvironmentName) : 'production';
}
