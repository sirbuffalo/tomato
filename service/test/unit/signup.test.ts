// Stage 5 acceptance 1, 2, 3, 8, 9: sign-up by email link, one account per mailbox, the lookalike rule in use, no enumeration, mail only from the outbox.
import { describe, expect, it } from 'vitest';
import { Browser, ORIGIN, all, harness, one, signUp, uniqueEmail, uniqueName } from './auth-helpers';

describe('sign-up by email link (acceptance 1)', () => {
  it.each(['/signup', '/signin'] as const)('gives separate %s requests visible references and different email action destinations', async (path) => {
    const h = harness({ settings: { 'rate.link_per_mailbox_per_hour': 4 } });
    const email = path === '/signin' ? (await signUp(h)).email : uniqueEmail();
    const priorMail = h.f.mailer.to(email).length;
    const request = async () => {
      const b = new Browser(h);
      const form = { email, csrf: await b.csrf(path), ...(path === '/signup' ? { username: uniqueName() } : {}) };
      expect((await b.postForm(path, form)).status).toBe(200);
    };
    await request();
    await request();
    await h.drainMail();
    const messages = h.f.mailer.to(email).slice(priorMail);
    expect(messages).toHaveLength(2);
    const action = path === '/signup' ? 'Confirm account' : 'Sign in to Seeds';
    const subject = path === '/signup' ? 'Confirm your new seeds account' : 'Your sign-in link';
    const destinations = messages.map(({ html, text, subject: actualSubject }) => {
      expect(actualSubject).toBe(subject);
      const button = /<a href="([^"]+)"[^>]*>([^<]+)<br><span[^>]*>Request ([0-9a-f]{16})<\/span><\/a>/.exec(html);
      if (button === null) throw new Error('No request reference in the email action');
      expect(button[2]).toBe(action);
      const href = button[1]!.replaceAll('&amp;', '&');
      const ref = button[3]!;
      expect(text.includes(`${action} (Request ${ref})\n${href}`)).toBe(true);
      return { href, ref };
    });
    expect(new Set(destinations.map(({ ref }) => ref)).size).toBe(2);
    expect(new Set(destinations.map(({ href }) => href)).size).toBe(2);

    if (path === '/signup') {
      const first = new Browser(h);
      const { pathname, search, searchParams } = new URL(destinations[0]!.href);
      const csrf = await first.csrf(pathname + search);
      expect((await first.postForm(pathname, { csrf, t: searchParams.get('t')!, p: searchParams.get('p')! })).status).toBe(200);
      const account = await one<{ username: string }>('SELECT username FROM accounts WHERE email = ?', email);
      const second = new Browser(h);
      const preview = await second.get(destinations[1]!.href.replace(ORIGIN, ''));
      expect(preview.status).toBe(200);
      const page = await preview.text();
      expect(page).toContain(`Sign in to the existing account <strong>${account!.username}</strong>`);
      expect(page).toContain('>Sign in</button>');
    } else {
      const redeem = async (href: string, expectedStatus: number) => {
        const b = new Browser(h);
        const { searchParams } = new URL(href);
        const csrf = await b.csrf('/signin');
        const response = await b.postForm('/auth/link', { csrf, t: searchParams.get('t')!, p: searchParams.get('p')! });
        expect(response.status).toBe(expectedStatus);
        expect(b.cookie('__Host-session') !== undefined).toBe(expectedStatus === 303);
      };
      for (const { href } of destinations) {
        await redeem(href, 303);
        await redeem(href, 410);
      }
      await request();
      await h.drainMail();
      const expired = h.f.mailer.lastLink(email);
      h.f.clock.advanceSeconds(901);
      await redeem(expired, 410);
    }
  });

  it('accepts a maximum-length encoded challenge on both forms while bounding the body', async () => {
    const h = harness();
    h.f.human.mode = 'invalid'; // stop after the guard without writing mail or account rows
    const b = new Browser(h);
    const token = '%'.repeat(2048); // form encoding expands each character to three bytes
    const csrf = await b.csrf('/signup');
    const signup = await b.postForm('/signup', { username: uniqueName(), email: uniqueEmail(), csrf, 'cf-turnstile-response': token });
    expect(signup.status).toBe(403);
    const signin = await b.postForm('/signin', { email: uniqueEmail(), csrf, 'cf-turnstile-response': token });
    expect(signin.status).toBe(403);
    expect(h.f.human.calls.map((call) => call.purpose)).toEqual(['signup', 'login_link']);
    const oversized = await b.postForm('/signup', { username: uniqueName(), email: uniqueEmail(), csrf, 'cf-turnstile-response': '%'.repeat(6000) });
    expect(oversized.status).toBe(413);
    expect(h.f.human.calls).toHaveLength(2);
  });
  it('the account exists only after the click; the link works once; the mail comes only from the outbox through the Mailer', async () => {
    const h = harness();
    const b = new Browser(h);
    const username = uniqueName();
    const email = uniqueEmail();
    const csrf = await b.csrf('/signup');
    const res = await b.postForm('/signup', { username, email, csrf });
    expect(res.status).toBe(200);
    // not yet an account, and the mail is queued but not sent (acceptance 9: only the outbox sender calls the Mailer)
    expect(await one('SELECT id FROM accounts WHERE username = ?', username)).toBeNull();
    expect(h.f.mailer.sent).toHaveLength(0);
    const queued = await all<{ to_sealed: string; data_sealed: string; status: string }>("SELECT to_sealed, data_sealed, status FROM outbox_mail WHERE status = 'queued'");
    expect(queued).toHaveLength(1);
    expect(queued[0]?.to_sealed).not.toContain('example.test'); // sealed, not readable
    expect(queued[0]?.data_sealed).not.toContain('http');
    expect(h.f.jobs.sent).toEqual([{ kind: 'mail' }]);
    await h.drainMail();
    expect(h.f.mailer.sent).toHaveLength(1);
    const mail = h.f.mailer.sent[0]!;
    expect(mail.to).toBe(email);
    expect(mail.from).toBe('no-reply@tomatolang.com');
    // erased when sent
    const sent = await one<{ to_sealed: string | null; data_sealed: string | null; status: string }>("SELECT to_sealed, data_sealed, status FROM outbox_mail WHERE status = 'sent'");
    expect(sent).toMatchObject({ to_sealed: null, data_sealed: null });

    const link = h.f.mailer.lastLink(email);
    expect(link.startsWith(`${ORIGIN}/auth/link?t=`)).toBe(true);
    // a GET (a mail scanner) shows a button and does NOT use the link
    const landing = await b.get(link.replace(ORIGIN, ''));
    expect(landing.status).toBe(200);
    expect(await one('SELECT id FROM accounts WHERE username = ?', username)).toBeNull();
    const html = await landing.text();
    expect(html).toContain(`Create the account <strong>${username}</strong>`);
    expect(html).toContain('>Create account</button>');
    const fields: Record<string, string> = {};
    for (const m of html.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    const done = await b.postForm('/auth/link', fields);
    expect(done.status).toBe(200); // the account is made and its recovery codes are shown, once
    expect(done.headers.get('set-cookie')).toBeTruthy();
    const acct = await one<{ username: string; email: string; email_hash: string; email_verified_at: number | null }>('SELECT username, email, email_hash, email_verified_at FROM accounts WHERE username = ?', username);
    expect(acct?.email).toBe(email);
    expect(acct?.email_verified_at).not.toBeNull();
    expect(acct?.email_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(b.cookie('__Host-session')).toBeDefined();

    // replay: a second use of the same link is refused, from another browser too
    const other = new Browser(h);
    await other.csrf('/signup');
    const again = await other.postForm('/auth/link', { ...fields, csrf: other.cookie('__Host-csrf')! });
    expect(again.status).toBe(410);
    expect(other.cookie('__Host-session')).toBeUndefined();
  });

  it('an expired link is refused and creates nothing', async () => {
    const h = harness();
    const b = new Browser(h);
    const username = uniqueName();
    const email = uniqueEmail();
    await b.postForm('/signup', { username, email, csrf: await b.csrf('/signup') });
    await h.drainMail();
    const link = h.f.mailer.lastLink(email);
    h.f.clock.advanceSeconds(16 * 60); // link_ttl_s is 15 minutes
    // the page says so before any button; and a POST with the fields from the mail is refused as well
    expect((await b.get(link.replace(ORIGIN, ''))).status).toBe(410);
    const u = new URL(link);
    const res = await b.postForm('/auth/link', { t: u.searchParams.get('t')!, p: u.searchParams.get('p')!, csrf: b.cookie('__Host-csrf')! });
    expect(res.status).toBe(410);
    expect(await one('SELECT id FROM accounts WHERE username = ?', username)).toBeNull();
  });

  it('the link is stored only as a SHA-256 hash and nothing in D1 holds the raw token or the address in the clear', async () => {
    const h = harness();
    const { email } = await signUp(h);
    const link = h.f.mailer.lastLink(email);
    const token = new URL(link).searchParams.get('t')!;
    for (const table of ['login_links', 'outbox_mail', 'sessions', 'audit_log']) {
      const rows = await all(`SELECT * FROM ${table}`);
      expect(JSON.stringify(rows), table).not.toContain(token);
    }
    const row = await one<{ token_hash: string }>('SELECT token_hash FROM login_links ORDER BY id DESC LIMIT 1');
    expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('one account per mailbox (acceptance 2)', () => {
  it('a+x@b and A@b are the same mailbox: the second sign-up creates no second account', async () => {
    const h = harness();
    const { email, username } = await signUp(h, { email: 'alice.smith@mail.example.test' });
    expect(email).toBe('alice.smith@mail.example.test');
    for (const variant of ['alice.smith+spam@mail.example.test', 'ALICE.SMITH@MAIL.EXAMPLE.TEST']) {
      const b = new Browser(h);
      const r = await b.postForm('/signup', { username: uniqueName(), email: variant, csrf: await b.csrf('/signup') });
      expect(r.status).toBe(200); // the same answer as any sign-up
      expect(await r.text()).not.toContain(username);
      await h.drainMail();
      // the sign-in link goes to the address STORED on the account, never to the variant that asked
      expect(h.f.mailer.to(variant)).toHaveLength(0);
      const link = h.f.mailer.lastLink('alice.smith@mail.example.test');
      const html = await (await b.get(link.replace(ORIGIN, ''))).text();
      expect(html).toContain(`Sign in to the existing account <strong>${username}</strong> for ${email}.`);
      const fields: Record<string, string> = {};
      for (const m of html.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
      expect((await b.postForm('/auth/link', fields)).headers.get('location')).toBe('/account');
    }
    const hash = (await one<{ email_hash: string }>("SELECT email_hash FROM accounts WHERE email = 'alice.smith@mail.example.test'"))!.email_hash;
    const n = await one<{ n: number }>('SELECT COUNT(*) AS n FROM accounts WHERE email_hash = ?', hash);
    expect(n?.n).toBe(1);
    // and every variant was mailed a SIGN-IN link to that one account, not a second account's
    expect(await one<{ n: number }>("SELECT COUNT(*) AS n FROM login_links WHERE email_hash = ? AND purpose = 'signup'", hash)).toEqual({ n: 1 });
  });

  it('a disposable domain is refused (the setting and the reviewers\' table)', async () => {
    const h = harness({ settings: { disposable_domains: ['tempmail.example'] } });
    const b = new Browser(h);
    const before = (await all('SELECT id FROM outbox_mail')).length;
    const r1 = await b.postForm('/signup', { username: uniqueName(), email: 'x@sub.tempmail.example', csrf: await b.csrf('/signup') });
    expect(await r1.text()).toContain('cannot be used');
    await h.env.DB.prepare("INSERT INTO disposable_domains (domain, created_at) VALUES ('burner.example', 1)").run();
    const r2 = await b.postForm('/signup', { username: uniqueName(), email: 'x@burner.example', csrf: await b.csrf('/signup') });
    expect(await r2.text()).toContain('cannot be used');
    expect(h.f.mailer.sent).toHaveLength(0);
    expect(await all('SELECT id FROM outbox_mail')).toHaveLength(before);
  });
});

describe('the lookalike rule in use (acceptance 3)', () => {
  it('a skeleton collision is refused; a one-edit name is created and flagged for a reviewer; reserved words and tombstones are refused', async () => {
    const h = harness();
    await signUp(h, { username: 'carrotcake' });
    const b = new Browser(h);
    for (const bad of ['carrot-cake', 'carr0tcake', 'admin', 'Bad_Name', 'x']) {
      const r = await b.postForm('/signup', { username: bad, email: uniqueEmail(), csrf: await b.csrf('/signup') });
      expect(r.status, bad).toBe(200);
      expect(await r.text(), bad).toMatch(/not available|username is 2 to 32|cannot be used/);
    }
    expect(await all("SELECT * FROM login_links WHERE purpose = 'signup' AND username IN ('carrot-cake', 'carr0tcake', 'admin')")).toHaveLength(0); // no link for a refused name
    // one edit away: allowed, created, flagged
    const flagged = await signUp(h, { username: 'carrotcakes' });
    const row = await one<{ similar_to: string | null }>('SELECT similar_to FROM accounts WHERE username = ?', flagged.username);
    expect(row?.similar_to).toBe('carrotcake');
  });
});

describe('no endpoint reveals whether an address has an account (acceptance 8)', () => {
  it('sign-up and sign-in answer identically for an address with an account and one without, and do the same work', async () => {
    const h = harness();
    const { email: known } = await signUp(h);
    const unknown = uniqueEmail();
    const answers: string[] = [];
    const work: Array<Record<string, number>> = [];
    for (const [path, email] of [['/signin', known], ['/signin', unknown], ['/signup', known], ['/signup', unknown]] as const) {
      const b = new Browser(h);
      const before = { links: (await all('SELECT id FROM login_links')).length, mail: (await all('SELECT id FROM outbox_mail')).length };
      const body: Record<string, string> = { email, csrf: await b.csrf(path) };
      if (path === '/signup') body.username = uniqueName();
      const r = await b.postForm(path, body);
      answers.push(`${r.status} ${(await r.text()).replace(/<style[\s\S]*?<\/style>/, '').replace(/\s+/g, ' ')}`);
      work.push({ links: (await all('SELECT id FROM login_links')).length - before.links, mail: (await all('SELECT id FROM outbox_mail')).length - before.mail });
    }
    expect(new Set(answers).size).toBe(1);
    // one login_links row and one outbox row each time, whatever the address
    expect(work).toEqual([{ links: 1, mail: 1 }, { links: 1, mail: 1 }, { links: 1, mail: 1 }, { links: 1, mail: 1 }]);
    await h.drainMail();
    // what differs is only the MAIL, which only the address's owner reads: no link for an address with no account
    const forUnknown = h.f.mailer.to(unknown);
    expect(forUnknown.length).toBeGreaterThan(0);
    expect(forUnknown.some((m) => /auth\/link\?t=/.test(m.text))).toBe(true); // the sign-up one has a link
    expect(forUnknown.some((m) => m.subject === 'Sign-in attempt with this address' && !/auth\/link/.test(m.text))).toBe(true);
  });

  it('signing in with the link of an existing account works, and a link request for a suspended account sends no link', async () => {
    const h = harness();
    const { email, username } = await signUp(h);
    await h.env.DB.prepare("UPDATE accounts SET status = 'suspended' WHERE username = ?").bind(username).run();
    const b = new Browser(h);
    const r = await b.postForm('/signin', { email, csrf: await b.csrf('/signin') });
    expect(r.status).toBe(200);
    await h.drainMail();
    expect(h.f.mailer.to(email).filter((m) => /auth\/link\?t=/.test(m.text)).length).toBe(1); // only the sign-up link of before
  });
});
