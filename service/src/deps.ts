// The dependencies of one invocation: every outside call of the service is one of these (architecture
// section 19). Production wires the real ones (`productionDeps`); tests wire the fakes (test/fakes).

import { cloudflareDeadLetters, cloudflareJobQueue } from './adapters/cloudflare-queue';
import { configuredMailer } from './adapters/configured-mailer';
import { cloudflareTurnstile } from './adapters/cloudflare-turnstile';
import { turnstileHuman } from './abuse/human';
import { fetchHttp } from './adapters/fetch-http';
import { systemClock } from './adapters/system-clock';
import { systemRandom } from './adapters/system-random';
import { type Env, environmentName } from './env';
import type { GitHttpConfig } from './git/discover';
import { httpGitFetcher } from './git/fetch';
import { httpTagSource } from './git/lsrefs';
import { urlPolicyFor } from './git/url';
import { consoleLogger, type Logger } from './log';
import { outboxNotifier } from './poll/notifier';
import type { IndexCache } from './registry/serve';
import type { Clock } from './seams/clock';
import type { GitFetcher } from './seams/git-fetcher';
import type { HttpFetch } from './seams/provider-http';
import type { Human } from './seams/human';
import type { HttpClient } from './seams/http';
import type { DeadLetters, JobQueue } from './seams/jobs';
import type { Mailer } from './seams/mailer';
import type { Notifier } from './seams/notifier';
import type { Random } from './seams/random';
import type { TagSource } from './seams/tag-source';
import type { TurnstileApi } from './seams/turnstile';
import type { ReviewModel } from './review/evidence';
import { d1Settings, Settings } from './settings';

export interface Deps {
  clock: Clock;
  indexCache: IndexCache;
  random: Random;
  mailer: Mailer;
  human: Human;
  tagSource: TagSource;
  gitFetcher: GitFetcher;
  turnstile: TurnstileApi;
  /** Every call to a sign-in provider (token endpoints, key sets, GitHub's API) goes through this one function (10.2). */
  providerHttp: HttpFetch;
  /** Owner notices (27): the poller says what happened; the Notifier decides and writes the outbox (src/poll/notifier.ts over stage 5's noticeStatements). */
  notifier: Notifier;
  /** The JOBS queue, producer side (8.1). A failure is logged by a request's caller and never fails it: the cron sweeps. */
  jobs: JobQueue;
  /** Where a job that keeps failing goes (8.1: retries with backoff, then the dead-letter queue). */
  deadLetters: DeadLetters;
  log: Logger;
  /** Loads the settings for this invocation (defaults overlaid with the `settings` table). */
  loadSettings(): Promise<Settings>;
  reviewModel?: ReviewModel;
  verificationFollowups?: true;
}

/**
 * The human check supports Turnstile for web sign-up and email-link requests; other purposes and schemes fail closed.
 * The git reader (stage 2) speaks smart HTTP through `fetch`; mail and notices are stage 5's (the outbox and Cloudflare Email Service).
 */
export function productionDeps(env: Env, adapters: {
  indexCache?: IndexCache;
  gitHttp?: HttpClient;
  providerHttp?: HttpFetch;
  jobs?: JobQueue;
} = {}): Deps {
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
  const providerHttp = adapters.providerHttp ?? ((input, init) => fetch(input, init));
  const http = adapters.gitHttp ?? fetchHttp((input, init) => fetch(input, init));
  const log = consoleLogger(() => systemClock.nowMs());
  const deps: Deps = {
    clock: systemClock,
    indexCache: adapters.indexCache ?? caches.default,
    random: systemRandom,
    log,
    mailer: configuredMailer(env, () => deps.loadSettings(), providerHttp),
    human: turnstileHuman(env, () => deps.loadSettings(), () => deps.turnstile, { clock: systemClock, random: systemRandom }),
    tagSource: httpTagSource(http, gitConfig),
    gitFetcher: httpGitFetcher(http, gitConfig),
    turnstile: cloudflareTurnstile(providerHttp),
    providerHttp,
    jobs: adapters.jobs ?? cloudflareJobQueue(env.JOBS),
    deadLetters: cloudflareDeadLetters(env.DEAD_JOBS),
    // the owner notices of the poller go to stage 5's Notifier (the `notices` rows and the sealed outbox); it reads the deps of this invocation
    notifier: outboxNotifier(env, () => deps),
    loadSettings: () => Settings.load(d1Settings(env.DB)),
  };
  return deps;
}
