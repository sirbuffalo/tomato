import { cloudflareTurnstile } from '../../src/adapters/cloudflare-turnstile';
import type { Deps } from '../../src/deps';
import { memoryLogger } from '../../src/log';
import { Settings, memorySettings, type SettingsSource } from '../../src/settings';
import { FakeClock } from './fake-clock';
import { FakeGitFetcher } from './fake-git-fetcher';
import { FakeHuman } from './fake-human';
import { FakeDeadLetters, FakeJobs } from './fake-jobs';
import { FakeMailer } from './fake-mailer';
import { FakeNotifier } from './fake-notifier';
import { FakeRandom } from './fake-random';
import { FakeTagSource } from './fake-tag-source';
import { FakeHttp } from './fake-http';
import { fakeSiteverify } from './fake-turnstile';

/** Every seam as its fake, in one object the test keeps to inspect them afterwards. */
export function fakeDeps(settingsSource: SettingsSource = memorySettings()) {
  const clock = new FakeClock();
  const log = memoryLogger(() => clock.nowMs());
  const siteverify = fakeSiteverify();
  const fakes = {
    clock,
    random: new FakeRandom(),
    mailer: new FakeMailer(),
    human: new FakeHuman(),
    tagSource: new FakeTagSource(),
    gitFetcher: new FakeGitFetcher(),
    siteverify,
    http: new FakeHttp(),
    jobs: new FakeJobs(),
    log,
    notifier: new FakeNotifier(() => Settings.load(settingsSource)),
    deadLetters: new FakeDeadLetters(),
  };
  const responses = new Map<string, Response>();
  const deps: Deps = {
    indexCache: {
      match: async (request) => responses.get(String(request instanceof Request ? request.url : request))?.clone(),
      put: async (request, response) => {
        responses.set(String(request instanceof Request ? request.url : request), response);
      },
    },
    clock,
    random: fakes.random,
    mailer: fakes.mailer,
    human: fakes.human,
    tagSource: fakes.tagSource,
    gitFetcher: fakes.gitFetcher,
    turnstile: cloudflareTurnstile(siteverify),
    providerHttp: (url, init) => fakes.http.fetch(url, init),
    notifier: fakes.notifier,
    jobs: fakes.jobs,
    deadLetters: fakes.deadLetters,
    log,
    loadSettings: () => Settings.load(settingsSource),
  };
  return { deps, ...fakes };
}
