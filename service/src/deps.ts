// The dependencies of one invocation: every outside call of the service is one of these (architecture
// section 19). Production wires the real ones (`productionDeps`); tests wire the fakes (test/fakes).

import { cloudflareTurnstile } from './adapters/cloudflare-turnstile';
import { systemClock } from './adapters/system-clock';
import { systemRandom } from './adapters/system-random';
import type { Env } from './env';
import { consoleLogger, type Logger } from './log';
import type { Clock } from './seams/clock';
import type { GitFetcher } from './seams/git-fetcher';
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
  log: Logger;
  /** Loads the settings for this invocation (defaults overlaid with the `settings` table). */
  loadSettings(): Promise<Settings>;
}

/**
 * Stage 0 has no real mail, git or human-check adapter yet: each later stage replaces its `unavailable`
 * default below. They FAIL CLOSED: a request that needs one gets a refusal, never a silent success.
 */
export function productionDeps(env: Env): Deps {
  const unavailable = (what: string) => async (): Promise<never> => {
    throw new Error(`not_implemented:${what}`);
  };
  return {
    clock: systemClock,
    random: systemRandom,
    log: consoleLogger(() => systemClock.nowMs()),
    mailer: { send: async () => ({ ok: false, retryable: false, reason: 'mailer_not_configured' }) },
    human: { requireHuman: async () => ({ ok: false, reason: 'unavailable' }) },
    tagSource: { listTags: unavailable('tag_source') },
    gitFetcher: { fetchTree: unavailable('git_fetcher') },
    turnstile: cloudflareTurnstile((input, init) => fetch(input, init)),
    loadSettings: () => Settings.load(d1Settings(env.DB)),
  };
}
