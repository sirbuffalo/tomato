import { describe, expect, it } from 'vitest';
import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import staging, { stagingFetch, stagingMailOutcome, stagingQueue, stagingRequestAllowed } from '../../src/staging';
import { Browser, ORIGIN, harness, signUp } from './auth-helpers';

describe('private staging boundary', () => {
  it('retains only allowlisted diagnostic outcomes, never arbitrary provider or message data', () => {
    expect(stagingMailOutcome('mail.send_failed', { reason: 'resend_http_403' })).toBe('resend_http_403');
    expect(stagingMailOutcome('mail.send_failed', { reason: 'staging_recipient_denied' })).toBe('staging_recipient_denied');
    expect(stagingMailOutcome('mail.send_failed', { reason: 'private@example.test https://example.test/?token=secret' })).toBe('send_failed');
    expect(stagingMailOutcome('mail.unreadable', { reason: 'private' })).toBe('unreadable');
    expect(stagingMailOutcome('other', { reason: 'resend_http_403' })).toBeNull();
  });
  it('permits only the sign-in rehearsal forms and has no scheduled handler', () => {
    for (const path of ['/signup', '/signin', '/auth/link']) {
      for (const method of ['GET', 'POST']) expect(stagingRequestAllowed(new Request(`https://stage.test${path}`, { method }))).toBe(true);
    }
    for (const path of ['/index/head', '/account/delete', '/api/v1/seeds', '/auth/link/extra', '/%61uth/link']) {
      expect(stagingRequestAllowed(new Request(`https://stage.test${path}`))).toBe(false);
    }
    const font = 'https://stage.test/assets/fonts/quicksand-bold.woff2';
    expect(stagingRequestAllowed(new Request(font))).toBe(true);
    expect(stagingRequestAllowed(new Request(font, { method: 'HEAD' }))).toBe(true);
    expect(stagingRequestAllowed(new Request(font, { method: 'POST' }))).toBe(false);
    expect(stagingRequestAllowed(new Request('https://stage.test/assets/fonts/other.woff2'))).toBe(false);
    expect(stagingRequestAllowed(new Request('https://stage.test/signup', { method: 'DELETE' }))).toBe(false);
    expect('scheduled' in staging).toBe(false);
  });
  it('completes signup, signout and email sign-in through the staging boundary', async () => {
    const h = harness({ secrets: { ENVIRONMENT: 'staging', STAGING_SIGNIN_ONLY: 'true' } });
    h.handle = async (request) => {
      const ctx = createExecutionContext();
      const response = await stagingFetch(request, h.env, h.f.deps, ctx);
      await waitOnExecutionContext(ctx);
      return response;
    };
    const { b, email } = await signUp(h);
    const account = await b.get('/account');
    expect(account.status).toBe(200);
    const accountPage = await account.text();
    expect(accountPage).toContain('unavailable in this private rehearsal');
    expect(accountPage).not.toContain('action="/account/email"');
    expect(accountPage).not.toContain('action="/account/delete"');
    const csrf = await b.csrf('/account');
    expect((await b.postForm('/signout', { csrf })).status).toBe(303);
    const next = new Browser(h);
    expect((await next.postForm('/signin', { email, csrf: await next.csrf('/signin') })).status).toBe(200);
    await h.drainMail();
    const link = h.f.mailer.lastLink(email);
    const page = await (await next.get(link.replace(ORIGIN, ''))).text();
    const fields: Record<string, string> = {};
    for (const m of page.matchAll(/<input type="hidden" name="([a-z]+)" value="([^"]*)">/g)) fields[m[1] as string] = (m[2] as string).replaceAll('&amp;', '&');
    const confirmation = await next.postForm('/auth/link', fields);
    expect(confirmation.status).toBe(303);
    expect(confirmation.headers.get('location')).toBe('/account');
    expect((await next.get('/account')).status).toBe(200);
  });
  it('acknowledges unrelated jobs without dispatching them', async () => {
    const acked: string[] = [];
    const messages = [
      { body: { kind: 'generate' }, ack: () => acked.push('generate') },
      { body: { kind: 'poll', seedId: 1 }, ack: () => acked.push('poll') },
      { body: { kind: 'mail' }, ack: () => acked.push('mail') },
      { body: { type: 'cf.email.sending.message.delivered' }, ack: () => acked.push('event') },
    ] as unknown as Message<unknown>[];
    const batch = { messages, queue: 'stage', metadata: {}, ackAll() {}, retryAll() {} } as unknown as MessageBatch<unknown>;
    const dispatched: unknown[] = [];
    await stagingQueue(batch, async (allowed) => { dispatched.push(...allowed.messages.map((message) => message.body)); });
    expect(acked).toEqual(['generate', 'poll']);
    expect(dispatched).toEqual([{ kind: 'mail' }, { type: 'cf.email.sending.message.delivered' }]);
  });
});
