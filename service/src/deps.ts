// The dependencies of one invocation: every outside call of the service is one of these (architecture
// section 19). Production wires the real ones (`productionDeps`); tests wire the fakes (test/fakes).

import { cloudflareEmailMailer } from './adapters/cloudflare-email';
import { cloudflareTurnstile } from './adapters/cloudflare-turnstile';
import { fetchHttp } from './adapters/fetch-http';
import { systemClock } from './adapters/system-clock';
import { systemRandom } from './adapters/system-random';
import { type Env, environmentName } from './env';
import type { GitHttpConfig } from './git/discover';
import { httpGitFetcher } from './git/fetch';
import { httpTagSource } from './git/lsrefs';
import { urlPolicyFor } from './git/url';
import type { JobMessage } from './jobs/messages';
import { consoleLogger, type Logger } from './log';
import type { Clock } from './seams/clock';
import type { GitFetcher } from './seams/git-fetcher';
import type { HttpFetch } from './seams/provider-http';
import type { Human } from './seams/human';
import type { Mailer } from './seams/mailer';
import type { Random } from './seams/random';
import type { TagSource } from './seams/tag-source';
import type { TurnstileApi } from './seams/turnstile';
import { d1Settings, Settings } from './settings';

export interface Deps {
  clock: Clock;
  random: Random;
  mailer: Mailer;
  human: Human;
  tagSource: TagSource;
  gitFetcher: GitFetcher;
  turnstile: TurnstileApi;
  /** Every call to a sign-in provider (token endpoints, key sets, GitHub's API) goes through this one function (10.2). */
  providerHttp: HttpFetch;
  /** Sends a job to the Queue (a failure is logged by the caller and never fails a request: the cron sweeps). */
  jobs: { send(message: JobMessage): Promise<void> };
  log: Logger;
  /** Loads the settings for this invocation (defaults overlaid with the `settings` table). */
  loadSettings(): Promise<Settings>;
}

/**
 * The mail and human-check seams have no real adapter yet (stages 5 and 7); until then they FAIL CLOSED: a request that needs
 * one gets a refusal, never a silent success. The git reader (stage 2) is real: it speaks smart HTTP through `fetch`.
 */
export function productionDeps(env: Env): Deps {
  // the git reader's configuration is read from the settings of the invocation (read URL rules, redirects, the User-Agent); the build's
  // environment name alone decides whether the local test server `http://127.0.0.1` may be read (it is refused in production)
  const gitConfig = async (): Promise<GitHttpConfig> => {
    const settings = await Settings.load(d1Settings(env.DB));
    return {
      policy: urlPolicyFor(environmentName(env), settings.get('git_url_max_chars')),
      maxRedirects: settings.get('fetch_max_redirects'),
      userAgent: settings.get('git_user_agent'),
    };
  };
  const http = fetchHttp((input, init) => fetch(input, init));
  return {
    clock: systemClock,
    random: systemRandom,
    log: consoleLogger(() => systemClock.nowMs()),
    mailer: cloudflareEmailMailer(env.EMAIL),
    human: { requireHuman: async () => ({ ok: false, reason: 'unavailable' }) },
    tagSource: httpTagSource(http, gitConfig),
    gitFetcher: httpGitFetcher(http, gitConfig),
    turnstile: cloudflareTurnstile((input, init) => fetch(input, init)),
    providerHttp: (input, init) => fetch(input, init),
    jobs: {
      send: async (m) => {
        await env.JOBS.send(m);
      },
    },
    loadSettings: () => Settings.load(d1Settings(env.DB)),
  };
}
