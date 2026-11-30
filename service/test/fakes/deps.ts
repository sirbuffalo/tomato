import { cloudflareTurnstile } from '../../src/adapters/cloudflare-turnstile';
import type { Deps } from '../../src/deps';
import { memoryLogger } from '../../src/log';
import { Settings, memorySettings, type SettingsSource } from '../../src/settings';
import { FakeClock } from './fake-clock';
import { FakeGitFetcher } from './fake-git-fetcher';
import { FakeHuman } from './fake-human';
import { FakeMailer } from './fake-mailer';
import { FakeRandom } from './fake-random';
import { FakeTagSource } from './fake-tag-source';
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
    log,
  };
  const deps: Deps = {
    clock,
    random: fakes.random,
    mailer: fakes.mailer,
    human: fakes.human,
    tagSource: fakes.tagSource,
    gitFetcher: fakes.gitFetcher,
    turnstile: cloudflareTurnstile(siteverify),
    log,
    loadSettings: () => Settings.load(settingsSource),
  };
  return { deps, ...fakes };
}
