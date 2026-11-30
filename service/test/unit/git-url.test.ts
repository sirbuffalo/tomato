// Acceptance 5 (URL rules of 9.1): IP literal, localhost, port, user-info, file:, ssh:, git:, ext:: are refused; production refuses http://127.0.0.1.
import { describe, expect, it } from 'vitest';
import { checkReadUrl, urlPolicyFor } from '../../src/git/url';

const prod = urlPolicyFor('production', 512);
const test = urlPolicyFor('test', 512);

describe('checkReadUrl', () => {
  it('accepts public https names', () => {
    for (const u of ['https://github.com/dave/thing.git', 'https://git.sr.ht/~dave/thing', 'https://codeberg.org/dave/thing', 'https://example.co.uk:443/x/y.git', 'HTTPS://Example.COM/x', 'https://xn--bcher-kva.example/x.git']) {
      expect(checkReadUrl(u, prod), u).toMatchObject({ ok: true });
    }
  });
  it('refuses every IP literal spelling', () => {
    for (const u of ['https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://10.0.0.1/x', 'https://[::1]/x', 'https://[2001:db8::1]/x', 'https://2130706433/x', 'https://0x7f.0.0.1/x', 'https://127.1/x', 'https://0177.0.0.1/x', 'https://[::ffff:127.0.0.1]/x', 'https://1.2.3.4/x']) {
      expect(checkReadUrl(u, prod), u).toMatchObject({ ok: false });
    }
  });
  it('refuses localhost and private-looking names', () => {
    for (const u of ['https://localhost/x', 'https://app.localhost/x', 'https://printer.local/x', 'https://db.internal/x', 'https://host/x', 'https://a.b.home.arpa/x', 'https://example.com./x', 'https://-a.example.com/x', 'https://a_b.example.com/x']) {
      expect(checkReadUrl(u, prod), u).toMatchObject({ ok: false });
    }
  });
  it('refuses a port, user-info, a fragment and a query', () => {
    expect(checkReadUrl('https://example.com:8443/x', prod)).toEqual({ ok: false, problem: 'port' });
    expect(checkReadUrl('https://example.com:22/x', prod)).toEqual({ ok: false, problem: 'port' });
    expect(checkReadUrl('https://user@example.com/x', prod)).toEqual({ ok: false, problem: 'user_info' });
    expect(checkReadUrl('https://user:pw@example.com/x', prod)).toEqual({ ok: false, problem: 'user_info' });
    expect(checkReadUrl('https://@example.com/x', prod)).toMatchObject({ ok: false });
    expect(checkReadUrl('https://example.com/x#frag', prod)).toEqual({ ok: false, problem: 'fragment' });
    expect(checkReadUrl('https://example.com/x?service=1', prod)).toEqual({ ok: false, problem: 'query' });
    expect(checkReadUrl('https://example.com/x?service=1', prod, true)).toMatchObject({ ok: true });
  });
  it('never reads file:, ssh:, git:, ext::, an scp-like address, or a URL that starts with - or holds a space or a control character', () => {
    for (const u of ['file:///etc/passwd', 'ssh://git@example.com/x', 'git://example.com/x', 'ext::sh -c touch% /tmp/pwned', 'git@example.com:dave/thing.git', 'ftp://example.com/x', 'http://example.com/x', '-oProxyCommand=x', ' https://example.com/x', 'https://example.com/a b', 'https://example.com/a\nb', 'https://example.com/\u0000', 'https://exa\\mple.com', 'https://example.com/é', '', 'example.com/x', '//example.com/x', 'javascript:alert(1)']) {
      expect(checkReadUrl(u, prod), JSON.stringify(u)).toMatchObject({ ok: false });
    }
  });
  it('bounds the length', () => {
    expect(checkReadUrl(`https://example.com/${'a'.repeat(600)}`, prod)).toEqual({ ok: false, problem: 'too_long' });
  });
  it('the test build alone may read http://127.0.0.1:PORT; production refuses it', () => {
    expect(checkReadUrl('http://127.0.0.1:8123/repo.git', test)).toMatchObject({ ok: true });
    expect(checkReadUrl('http://127.0.0.1:8123/repo.git', prod)).toMatchObject({ ok: false });
    expect(urlPolicyFor('staging', 512).allowLoopbackHttp).toBe(false);
    expect(urlPolicyFor('production', 512).allowLoopbackHttp).toBe(false);
    expect(urlPolicyFor('test', 512).allowLoopbackHttp).toBe(true);
    // not any other address, not https on loopback, not localhost
    expect(checkReadUrl('http://169.254.169.254/x', test)).toMatchObject({ ok: false });
    expect(checkReadUrl('http://localhost:8123/x', test)).toMatchObject({ ok: false });
    expect(checkReadUrl('http://10.0.0.1/x', test)).toMatchObject({ ok: false });
    expect(checkReadUrl('https://127.0.0.1/x', test)).toMatchObject({ ok: false });
  });
});
