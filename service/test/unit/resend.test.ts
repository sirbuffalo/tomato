import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { configuredMailer } from '../../src/adapters/configured-mailer';
import { resendMailer } from '../../src/adapters/resend-email';
import type { Env } from '../../src/env';
import { Settings, memorySettings } from '../../src/settings';

const message = { to: 'person@example.test', from: 'noreply@mail.example.test', subject: 'Subject', text: 'Text', html: '<p>Text</p>', replyTo: 'help@example.test', idempotencyKey: 'outbox/opaque' };

describe('Resend mailer', () => {
  it('uses a redirect mode supported by the staging workerd compatibility date', () => {
    const request = new Request('https://example.test/', { redirect: 'manual' });
    expect(request.redirect).toBe('manual');
  });
  it('uses the Tomato Seeds display name and configured mailbox with a stable retry key', async () => {
    let called = false;
    const mailer = resendMailer('test-api-key', 'mail.example.test', async (url, init) => {
      called = true;
      expect(url).toBe('https://api.resend.com/emails');
      expect(init.redirect).toBe('manual');
      expect(init.signal).toBeDefined();
      expect(init.headers).toMatchObject({ authorization: 'Bearer test-api-key', 'Idempotency-Key': 'outbox/opaque' });
      expect(JSON.parse(String(init.body))).toEqual({ from: `Tomato Seeds <${message.from}>`, to: [message.to], subject: message.subject, text: message.text, html: message.html, reply_to: message.replyTo });
      return Response.json({ id: 'receipt' });
    });
    expect(await mailer.send(message)).toEqual({ ok: true, messageId: 'receipt' });
    expect(called).toBe(true);
  });
  it('fails closed for missing credentials and a sender outside the configured domain', async () => {
    const never = async () => { throw new Error('should not fetch'); };
    expect(await resendMailer(undefined, 'mail.example.test', never).send(message)).toMatchObject({ ok: false, retryable: false });
    expect(await resendMailer('key', 'other.example.test', never).send(message)).toMatchObject({ ok: false, retryable: false });
  });
  it.each([[302, false], [400, false], [401, false], [408, true], [429, true], [500, true]])('maps HTTP %i to retryable=%s without exposing response text', async (status, retryable) => {
    const mailer = resendMailer('key', 'mail.example.test', async () => new Response('private person@example.test', { status }));
    const result = await mailer.send(message);
    expect(result).toMatchObject({ ok: false, retryable });
    expect(JSON.stringify(result)).not.toContain('person@example.test');
  });
  it('does not make a second request when a provider returns a redirect', async () => {
    const calls: string[] = [];
    const mailer = resendMailer('key', 'mail.example.test', async (url, init) => {
      calls.push(url);
      expect(init.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { location: 'https://other.example.test/' } });
    });
    expect(await mailer.send(message)).toMatchObject({ ok: false, retryable: false, reason: 'resend_http_302' });
    expect(calls).toEqual(['https://api.resend.com/emails']);
  });
  it('retries network errors and ambiguous success, and distinguishes concurrent idempotency conflicts', async () => {
    const make = (fetchFn: (url: string, init: RequestInit) => Promise<Response>) => resendMailer('key', 'mail.example.test', fetchFn);
    expect(await make(async () => { throw new Error('private'); }).send(message)).toMatchObject({ ok: false, retryable: true });
    expect(await make(async () => Response.json({})).send(message)).toMatchObject({ ok: false, retryable: true });
    expect(await make(async () => Response.json({ name: 'concurrent_idempotent_requests' }, { status: 409 })).send(message)).toMatchObject({ ok: false, retryable: true });
    expect(await make(async () => Response.json({ name: 'invalid_idempotent_request' }, { status: 409 })).send(message)).toMatchObject({ ok: false, retryable: false });
  });
  it('uses only the selected provider, refusing unimplemented selections', async () => {
    let cloudflareCalls = 0;
    let resendCalls = 0;
    const e = { ...env, MAIL_API_KEY: 'key', EMAIL: { send: async () => { cloudflareCalls++; return { messageId: 'cf' }; } } } as Env;
    const source = (provider: string) => () => Settings.load(memorySettings({ 'mail.provider': provider, 'mail.domain': 'mail.example.test' }));
    const fetchFn = async () => { resendCalls++; return Response.json({ id: 'resend' }); };
    expect(await configuredMailer(e, source('cloudflare'), fetchFn).send(message)).toEqual({ ok: true, messageId: 'cf' });
    expect(await configuredMailer(e, source('resend'), fetchFn).send(message)).toEqual({ ok: true, messageId: 'resend' });
    expect(await configuredMailer(e, source('ses'), fetchFn).send(message)).toMatchObject({ ok: false, reason: 'mail_provider_unavailable' });
    expect([cloudflareCalls, resendCalls]).toEqual([1, 1]);
  });
  it('restricts staging Resend mail to the configured recipient and fails closed without one', async () => {
    let calls = 0;
    const fetchFn = async () => { calls++; return Response.json({ id: 'receipt' }); };
    const source = () => Settings.load(memorySettings({ 'mail.provider': 'resend', 'mail.domain': 'mail.example.test' }));
    const stage = { ...env, ENVIRONMENT: 'staging', MAIL_API_KEY: 'key' } as Env;
    expect(await configuredMailer(stage, source, fetchFn).send(message)).toMatchObject({ ok: false, reason: 'staging_recipient_denied' });
    const restricted = { ...stage, STAGING_MAIL_RECIPIENT: 'PERSON@example.test' };
    expect(await configuredMailer(restricted, source, fetchFn).send({ ...message, to: 'other@example.test' })).toMatchObject({ ok: false, reason: 'staging_recipient_denied' });
    expect(await configuredMailer(restricted, source, fetchFn).send(message)).toEqual({ ok: true, messageId: 'receipt' });
    expect(calls).toBe(1);
  });
});
