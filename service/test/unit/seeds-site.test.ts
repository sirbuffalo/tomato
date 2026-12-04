import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_ROUTES, type AppContext } from '../../src/app';
import { Router } from '../../src/router';
import { mountRoutes } from '../../src/routes/guard';
import { mountSeedSite } from '../../src/routes/seeds-site';
import { renderMarkdown } from '../../src/web/seeds/markdown';
import { PRIVACY_ROWS } from '../../src/web/seeds/policy';
import { EXAMPLE_SEED, mountSeedFixtures } from '../fakes/seeds-site';
import { Browser, harness, ORIGIN, signUp } from './auth-helpers';

function site(accountOnly = { active: false }) {
  const h = harness({ settings: { 'turnstile.site_key': 'local-preview-widget', 'mail.provider': 'resend' } });
  const router = new Router<AppContext>();
  mountSeedSite(router);
  mountRoutes(router, ACCOUNT_ROUTES);
  const fixtures = mountSeedFixtures(router);
  const env = new Proxy(h.env, {
    get(target, property, receiver) {
      if (property === 'ACCOUNT_ONLY' && accountOnly.active) return 'true';
      return Reflect.get(target, property, receiver);
    },
  });
  const apiHarness = {
    ...h,
    async handle(request: Request) {
      const executionContext = createExecutionContext();
      const response = await router.dispatch(request, { env, deps: h.f.deps, executionContext });
      await waitOnExecutionContext(executionContext);
      return response;
    },
  };
  return { ...fixtures, h: apiHarness, guest: new Browser(apiHarness) };
}

describe('server-rendered Seeds website', () => {
  it('browses without signing in and shows the documentation for each version', async () => {
    const { guest } = site();
    const catalog = await (await guest.get('/')).text();
    expect(catalog).toContain('Tomato Seeds');
    expect(catalog).toContain(EXAMPLE_SEED);
    expect(catalog).toContain('<a class="button secondary" href="/signin">Sign in</a>');
    expect(catalog).toContain('<a class="button" href="/signup">Create account</a>');
    expect(catalog).not.toContain('href="/account"');
    expect(catalog).toContain('href="/submit"');
    const search = await (await guest.get('/seeds?q=PaTHmAtCh')).text();
    expect(search).toContain(EXAMPLE_SEED);
    expect(search).not.toContain('kite-tools/termgrid');
    const detail = await (await guest.get('/seeds/' + EXAMPLE_SEED)).text();
    expect(detail).toContain('Match a path');
    expect(detail).toContain('tomato seed add ' + EXAMPLE_SEED);
    expect(detail).toContain('Repository agrees');
    expect(detail).toContain('Test dependencies');
    expect(detail).not.toContain('Download count');
    const first = await (await guest.get('/seeds/' + EXAMPLE_SEED + '/versions/1.0.0')).text();
    expect(first).toContain('original README');
    expect(first).toContain('README.md');
    expect(first).not.toContain('Match a path');
    const middle = await (await guest.get('/seeds/' + EXAMPLE_SEED + '/versions/1.2.0')).text();
    expect(middle).toContain('text for 1.2.0');
    expect(middle).toContain('SEED.md');
    expect(middle).not.toContain('original README');
    expect(middle).toContain('tomato seed add ' + EXAMPLE_SEED + '@1.2.0');
  });

  it('keeps registry navigation out of the account-only entrypoint', async () => {
    const accountOnly = { active: false };
    const { guest, h } = site(accountOnly);
    const { b } = await signUp(h);
    accountOnly.active = true;
    expect(await (await guest.get('/signup')).text()).not.toContain('href="/privacy"');
    const account = await (await b.get('/account')).text();
    expect(account).not.toContain('href="/account/seeds"');
    expect(account).not.toContain('href="/submit"');
  });

  it('uses a verified account, a same-origin JSON submission and the index serial for listing', async () => {
    const { guest, h, captured, record, publish, delayReason } = site();
    expect(await (await guest.get('/submit')).text()).toContain('href="/signup"');
    const { b, username } = await signUp(h);
    const signedInCatalog = await (await b.get('/')).text();
    expect(signedInCatalog).toContain('<a class="button" href="/account">Account</a>');
    expect(signedInCatalog).not.toContain('href="/signin"');
    expect(signedInCatalog).not.toContain('href="/signup"');
    expect(await (await b.get('/account')).text()).toContain('href="/submit"');
    const form = await (await b.get('/submit')).text();
    expect(form).toContain('data-action="list_seed"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(form)?.[1] ?? '';
    const data = { name: 'my_library', git: 'https://git.example.org/work/my-library', subdir: 'packages/lib', 'cf-turnstile-response': 'local-human-check' };
    expect((await b.send('POST', '/api/v1/seeds', { json: data })).status).toBe(403);
    const result = await b.send('POST', '/api/v1/seeds', { json: data, headers: { 'x-csrf-token': csrf, origin: ORIGIN } });
    expect(result.status).toBe(202);
    const seed = username + '/my_library';
    const ownerPath = '/account/seeds/' + seed;
    expect(await result.json()).toEqual({ seed, status: 'pending', status_url: '/api/v1/seeds/' + seed });
    expect(captured).toEqual([{ path: '/api/v1/seeds', body: data, csrf }]);
    expect(await (await b.get('/account/seeds')).text()).toContain(seed);
    expect((await guest.get(ownerPath)).status).toBe(303);
    const pending = await (await b.get(ownerPath)).text();
    expect(pending).toContain('Pending verification or publication');
    expect(pending).toContain('Check repository for new tags');
    expect((await b.postForm(ownerPath + '/refresh', {})).status).toBe(403);
    expect((await b.postForm(ownerPath + '/refresh', { csrf })).status).toBe(303);
    const another = await signUp(h);
    expect((await another.b.get(ownerPath)).status).toBe(404);
    delayReason(seed);
    expect(await (await b.get(ownerPath)).text()).toContain('differs from the registered seed name');
    expect(await (await guest.get('/seeds/' + seed)).text()).not.toContain('differs from the registered seed name');
    record(seed);
    const awaiting = await (await b.get(ownerPath)).text();
    expect(awaiting).toContain('Awaiting index publication');
    expect(awaiting).not.toContain('View public seed');
    expect(await (await guest.get('/seeds?q=my_library')).text()).toContain('No seeds match');
    publish(seed);
    expect(await (await b.get(ownerPath)).text()).toContain('Published in index serial <code>43</code>');
    expect(await (await guest.get('/seeds?q=my_library')).text()).toContain(seed);
  });

  it('requires CSRF for every new HTML write and keeps safety notices fixed', async () => {
    const { guest, h } = site();
    const { b } = await signUp(h);
    for (const path of ['/account/verification', '/account/names', '/account/tokens', '/account/tokens/revoke', '/account/notices']) {
      expect((await b.postForm(path, {})).status, path).toBe(403);
    }
    expect((await guest.postForm('/report', {})).status).toBe(403);
    const verify = await (await b.get('/account/verification')).text();
    expect(verify).toContain('IDs are never uploaded');
    expect(verify).not.toMatch(/type=["']file/);
    const preferences = await (await b.get('/account/notices')).text();
    expect(preferences).toContain('Safety notices');
    expect(preferences).toContain('tag moved');
    expect(preferences).not.toContain('name="off_tag_moved"');
    const csrf = /name="csrf" value="([^"]+)"/.exec(preferences)?.[1] ?? '';
    expect((await b.postForm('/account/notices', { csrf, preferences_page: 'yes', off_tag_moved: 'yes' })).status).toBe(400);
    expect((await b.postForm('/account/notices', { csrf, preferences_page: 'yes', off_tag_rejected: 'yes' })).status).toBe(303);
    expect(await (await b.get('/account/notices')).text()).toContain('name="off_tag_rejected" value="yes" checked');
  });

  it('creates and revokes an API token through the existing account API', async () => {
    const { h } = site();
    const { b } = await signUp(h);
    const form = await (await b.get('/account/tokens')).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(form)?.[1] ?? '';
    const created = await b.postForm('/account/tokens', { csrf, label: 'Trial token', publish: 'yes' });
    expect(created.status).toBe(201);
    expect(await created.text()).toContain('The registry only shows it once.');
    const list = await (await b.get('/account/tokens')).text();
    const id = /name="id" value="([^"]+)"/.exec(list)?.[1] ?? '';
    expect(list).toContain('Trial token');
    expect((await b.postForm('/account/tokens/revoke', { csrf, id })).status).toBe(303);
    expect(await (await b.get('/account/tokens')).text()).not.toContain('Trial token');
  });

  it('renders every website page under a nonced CSP and resolves rendered internal navigation', async () => {
    const { guest, h } = site();
    const { b } = await signUp(h);
    const publicPages = ['/', '/seeds', '/seeds/' + EXAMPLE_SEED, '/seeds/' + EXAMPLE_SEED + '/versions/1.0.0', '/seeds/' + EXAMPLE_SEED + '/dependents', '/submit', '/signup', '/signin', '/privacy', '/policy', '/report'];
    const privatePages = ['/account', '/account/seeds', '/account/notices', '/account/verification', '/account/names', '/account/tokens', '/device'];
    for (const [user, pages] of [[guest, publicPages], [b, [...privatePages, '/submit']]] as const) {
      const links = new Set<string>();
      for (const path of pages) {
        const response = await user.get(path);
        expect(response.status, path).toBe(200);
        expect(response.headers.get('content-security-policy'), path).toContain("'nonce-");
        expect(response.headers.get('content-security-policy'), path).not.toContain("'unsafe-inline'");
        expect(response.headers.get('cache-control'), path).toBe('no-store');
        for (const match of (await response.text()).matchAll(/href="\/(?!\/)([^"]*)"/g)) links.add('/' + match[1]?.replaceAll('&amp;', '&'));
      }
      for (const link of links) {
        const response = await user.get(link.split('#')[0] ?? '');
        expect([200, 303], link).toContain(response.status);
      }
    }
    const privacy = await (await guest.get('/privacy')).text();
    for (const [data] of PRIVACY_ROWS) expect(privacy).toContain(data);
    expect(privacy).toContain('support@tomatolang.com');
    expect(privacy).toContain('Resend delivers account mail');
    expect(privacy).not.toContain('Google');
  });
});

describe('strict seed Markdown subset', () => {
  it('emits only supported formatting and keeps raw markup as text', () => {
    const html = renderMarkdown('## Heading\n\n<b>raw</b> & **bold** *em*\n\n![logo](https://example.org/logo.svg) [local](/guide) [download](file:///tmp/test)\n\n- one\n- two\n\n| Key | Value |\n| --- | --- |\n| a | b |\n\n> Quote\n\n---');
    expect(html).toContain('id="seed-doc-1"');
    expect(html).toContain('&lt;b&gt;raw&lt;/b&gt; &amp; <strong>bold</strong> <em>em</em>');
    expect(html).toContain('rel="nofollow noopener noreferrer"');
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>');
    expect(html).toContain('<table>');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<hr>');
    expect(html).not.toMatch(/<img|href="file:|href="\/guide/);
  });

  it('handles long lines and deep indentation without recursive rendering', () => {
    expect(renderMarkdown('a'.repeat(1_000_000)).length).toBe(1_000_007);
    const nested = Array.from({ length: 10_000 }, (_, i) => ' '.repeat(Math.min(i, 64)) + '- item').join('\n');
    expect(renderMarkdown(nested)).toContain('- item');
  });

  it('keeps raw HTML inert across generated Markdown combinations', () => {
    const wrappers = [
      (s: string) => s, (s: string) => `# ${s}`, (s: string) => `> ${s}`,
      (s: string) => `- ${s}`, (s: string) => `**${s}**`, (s: string) => `*${s}*`,
      (s: string) => `[${s}](https://example.org)`, (s: string) => `![${s}](https://example.org)`,
    ];
    const elements = ['mark', 'div', 'span', 'b', 'i', 'details', 'summary', 'code', 'img', 'video'];
    const endings = ['', ' & punctuation', ' > next'];
    for (const wrap of wrappers) for (const tag of elements) for (const ending of endings) {
      const html = renderMarkdown(wrap(`<${tag} data-sample="a&b">Text</${tag}>${ending}`));
      expect(html).toContain(`&lt;${tag} data-sample=&quot;a&amp;b&quot;&gt;Text&lt;/${tag}&gt;`);
    }
  });
});
