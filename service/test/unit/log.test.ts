import { describe, expect, it } from 'vitest';
import { LogFieldRefused, REDACTED, formatLogLine, memoryLogger, scrubFields } from '../../src/log';

describe('structured logging', () => {
  it('writes one JSON object per line with level, event and the time in seconds', () => {
    const line = formatLogLine('info', 'poll.done', { seedId: 7, changed: true }, 5_500);
    expect(JSON.parse(line)).toEqual({ level: 'info', event: 'poll.done', at: 5, seedId: 7, changed: true });
    expect(line).not.toContain('\n');
  });

  it('replaces fields whose NAME says personal data or a secret, whatever the value', () => {
    const out = scrubFields({ email: 'x', ip: 'y', token: 't', Authorization: 'Bearer z', client_ip: 'q', cookie: 'c', api_key: 'k', session: 's', password: 'p', seedId: 1, clientIp: 'c', userEmail: 'e', sessionId: 's' });
    expect(out).toEqual({ email: REDACTED, ip: REDACTED, token: REDACTED, Authorization: REDACTED, client_ip: REDACTED, cookie: REDACTED, api_key: REDACTED, session: REDACTED, password: REDACTED, seedId: 1, clientIp: REDACTED, userEmail: REDACTED, sessionId: REDACTED });
  });

  it('replaces string VALUES that look like an email or an IP address, in nested data too', () => {
    const out = scrubFields({ note: 'mail dave@example.com now', host: '203.0.113.9', v6: '2001:db8::1:2:3', nested: { where: 'from 10.1.2.3' }, list: ['a@b.co', 'ok'], reason: 'host_unavailable' });
    expect(out).toEqual({ note: REDACTED, host: REDACTED, v6: REDACTED, nested: { where: REDACTED }, list: [REDACTED, 'ok'], reason: 'host_unavailable' });
  });

  it('logs an Error as its name only (its message can quote input)', () => {
    expect(scrubFields({ error: new TypeError('boom user@example.com') })).toEqual({ error: 'TypeError' });
  });

  it('shortens long strings and limits depth', () => {
    const out = scrubFields({ s: 'x'.repeat(1000), deep: { a: { b: { c: 1 } } } });
    expect((out.s as string).length).toBeLessThan(310);
    expect(JSON.stringify(out.deep)).toContain('[deep]');
  });

  it('keeps public things: usernames, tags, codes', () => {
    expect(scrubFields({ owner: 'dave', tag: 'v1.2.0', code: 'host_unavailable' })).toEqual({ owner: 'dave', tag: 'v1.2.0', code: 'host_unavailable' });
  });

  it('the memory logger keeps lines for tests', () => {
    const l = memoryLogger(() => 2000);
    l.log('warn', 'x', { a: 1 });
    expect(l.lines).toEqual(['{"level":"warn","event":"x","at":2,"a":1}']);
  });

  // acceptance 7 of the stage 0 brief (done in stage 1): the logger refuses a field named email, token, code or secret, and scrubs addresses and tokens out of messages
  it.each(['email', 'token', 'code', 'secret', 'Token', 'userEmail'.replace('user', '')])('the logger of the tests THROWS on a field named %s', (name) => {
    const l = memoryLogger();
    expect(() => l.log('info', 'x', { [name]: 'v' })).toThrow(LogFieldRefused);
    expect(() => l.log('info', 'x', { nested: { [name]: 'v' } })).toThrow(LogFieldRefused);
    expect(l.lines).toEqual([]);
  });

  it('scrubs an email address and a token out of a message and out of an event name', () => {
    const token = 'tsd_' + 'A1b2C3d4'.repeat(5);
    const opaque = 'x'.repeat(10) + 'Y'.repeat(33);
    const l = memoryLogger();
    l.log('info', `signed in dave@example.com with ${token}`, { note: `Authorization: Bearer ${opaque}`, reason: `got ${opaque} back`, user: 'dave' });
    const line = l.lines[0] as string;
    expect(line).not.toContain('dave@example.com');
    expect(line).not.toContain(token);
    expect(line).not.toContain(opaque);
    expect(JSON.parse(line)).toMatchObject({ event: REDACTED, note: REDACTED, reason: REDACTED, user: 'dave' });
  });

  it('keeps commits and content hashes (pure hexadecimal) in a message', () => {
    const commit = '9f2c1d' + '0'.repeat(34);
    const hash = 'ab12'.repeat(16);
    expect(scrubFields({ commit, hash: `sha256:${hash}` })).toEqual({ commit, hash: `sha256:${hash}` });
  });
});
