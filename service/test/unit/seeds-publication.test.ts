import { describe, expect, it } from 'vitest';
import { httpTagSource } from '../../src/git/lsrefs';
import { runJob } from '../../src/jobs/consumer';
import type { JobMessage } from '../../src/jobs/messages';
import { base64 } from '../../src/log/checkpoint';
import { readPublication } from '../../src/registry/publication';
import { TEST_GIT_CONFIG } from '../fakes/fake-git-fetcher';
import { Browser, harness, ORIGIN, signUp } from './auth-helpers';
import { Repo } from './poll-helpers';

describe('Seeds website through the Worker router', () => {
  it('keeps the author and public catalog in sync with the actual signed index', async () => {
    const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
    const secret = base64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', key.privateKey) as ArrayBuffer));
    const h = harness({ settings: { 'turnstile.site_key': 'local-preview-widget' }, secrets: { INDEX_SIGNING_KEY: secret } });
    h.f.deps.tagSource = httpTagSource(h.f.gitFetcher.host, async () => TEST_GIT_CONFIG);
    const { b, username } = await signUp(h);
    const guest = new Browser(h);
    const name = 'first_garden_tool';
    const full = username + '/' + name;
    const git = 'https://git.test/' + full;
    const repo = new Repo(h.f, { seedId: 0, ownerId: 0, owner: username, name, full, url: git, host: 'git.test' });
    const commit = await repo.commit('1.0.0', { files: [{ path: 'SEED.md', content: '# Tagged documentation\n\nRead from the Git fixture.' }] });
    await repo.tag('v1.0.0', commit);
    h.f.jobs.take();
    const statusPage = '/account/seeds/' + full;
    const search = '/seeds?q=' + name;
    const api = '/api/v1/seeds';
    const csrf = await b.csrf('/submit');
    const res = await b.send('POST', api, {
      json: { name, git, 'cf-turnstile-response': 'local-human-check' },
      headers: { 'x-csrf-token': csrf, origin: ORIGIN },
    });
    const result = await res.json();
    expect(res.status, JSON.stringify(result)).toBe(202);
    expect(result).toEqual({ seed: full, status: 'pending', status_url: api + '/' + full });
    const pending = await b.get(statusPage);
    expect(pending.status).toBe(200);
    const pendingPage = await pending.text();
    expect(pendingPage).toContain('Pending verification or publication');
    expect(pendingPage).toContain(`data-status-url="${api}/${full}"`);
    expect(await (await b.get(api + '/' + full.replace(name, 'first-garden-tool'))).json())
      .toMatchObject({ seed: full, status: 'pending', index_serial: null });
    expect(await (await guest.get(search)).text()).not.toContain(full);

    const generate: JobMessage[] = [];
    const ran: JobMessage['kind'][] = [];
    for (let round = 0; round < 10; round++) {
      const jobs = h.f.jobs.take();
      if (jobs.length === 0) break;
      for (const job of jobs) {
        if (job.kind === 'generate') generate.push(job);
        else {
          await runJob(job, h.env, h.f.deps);
          ran.push(job.kind);
        }
      }
    }
    expect(ran).toContain('poll');
    expect(ran).toContain('verify');
    expect(generate).toHaveLength(1);
    expect(await readPublication(h.env.INDEX, 'head.toml')).toBeNull();
    expect(await (await b.get(api + '/' + full)).json()).toMatchObject({ status: 'active', index_serial: null });
    const recorded = await (await b.get(statusPage)).text();
    expect(recorded).toContain('Awaiting index publication');
    expect(recorded).not.toContain('View public seed');
    expect(await (await guest.get(search)).text()).not.toContain(full);
    expect(await (await guest.get('/seeds/' + full)).text()).not.toContain('tomato seed add');
    expect(await (await guest.get('/seeds/' + full + '/versions/1.0.0')).text()).not.toContain('tomato seed add');

    h.f.clock.advanceSeconds(60);
    expect(await runJob(generate[0]!, h.env, h.f.deps)).toBe('published');
    const signed = await readPublication(h.env.INDEX, 'head.toml');
    const serial = signed?.snapshot.serial;
    expect(typeof serial).toBe('number');
    expect((await guest.get('/index/head.toml.sig')).status).toBe(200);
    expect(await (await b.get(api + '/' + full)).json()).toMatchObject({ status: 'active', index_serial: serial });
    const published = await (await b.get(statusPage)).text();
    expect(published).toContain(`Published in index serial <code>${serial}</code>`);
    expect(published).toContain(`href="/seeds/${full}"`);
    expect(await (await guest.get(search)).text()).toContain(full);
    const detail = await (await guest.get('/seeds/' + full + '/versions/1.0.0')).text();
    expect(detail).toContain('tomato seed add ' + full + '@1.0.0');
    expect(detail).toContain('Tagged documentation');
  });
});
