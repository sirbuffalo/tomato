// The small cryptographic pieces of stage 5 (S2, S10): encodings, hashes, constant-time comparison, sealing, JWS, credentials, email keys, IP keys, JWKS cache.
import { describe, expect, it } from 'vitest';
import { ipHmac, hit } from '../../src/abuse/rate';
import { apiTokenWellFormed, canonicalUserCode, displayUserCode, newApiToken, newUserCode, randomCredential } from '../../src/auth/credentials';
import { emailHash, normalizeEmail } from '../../src/auth/email';
import { resetJwksCache, jwkFor } from '../../src/auth/providers/jwks';
import { base32, base64url, fromBase64url, utf8 } from '../../src/crypto/bytes';
import { constantTimeEqual, hkdf, sha256Hex } from '../../src/crypto/hash';
import { JwtError, importEs256PrivateKey, parseJws, signEs256, verifySignature } from '../../src/crypto/jwt';
import { Sealer } from '../../src/crypto/seal';
import { Settings, memorySettings } from '../../src/settings';
import { FakeRandom } from '../fakes/fake-random';
import { appleTestKey } from '../fakes/fake-providers';
import { TEST_EMAIL_HMAC_KEY, TEST_IP_HMAC_KEY, TEST_SEAL_KEY, harness } from './auth-helpers';

describe('encodings and hashes', () => {
  it('base32 and base64url agree with RFC 4648\'s vectors and round-trip', () => {
    expect(base32(utf8('foobar'))).toBe('MZXW6YTBOI');
    expect(base32(utf8('fooba'))).toBe('MZXW6YTB');
    expect(base32(utf8(''))).toBe('');
    expect(base64url(utf8('foobar'))).toBe('Zm9vYmFy');
    expect(base64url(utf8('fooba'))).toBe('Zm9vYmE');
    expect(base64url(new Uint8Array([0xfb, 0xff, 0xfe]))).toBe('-__-');
    for (let n = 0; n < 40; n++) {
      const bytes = new FakeRandom(n + 1).bytes(n);
      expect(fromBase64url(base64url(bytes))).toEqual(bytes);
    }
    expect(() => fromBase64url('a*b')).toThrow();
    expect(() => fromBase64url('abcde')).toThrow();
  });

  it('SHA-256 of "abc" is the known value; HKDF separates purposes', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const a = await hkdf(utf8('k'.repeat(32)), 's', 'one');
    const b = await hkdf(utf8('k'.repeat(32)), 's', 'two');
    expect(a).toHaveLength(32);
    expect(a).not.toEqual(b);
    expect(await hkdf(utf8('k'.repeat(32)), 's', 'one')).toEqual(a);
  });

  it('constant-time equality: equal, different, different length, empty', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual('abcd', 'abc')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
    expect(constantTimeEqual('', 'a')).toBe(false);
    expect(constantTimeEqual('a', '')).toBe(false);
  });
});

describe('sealing', () => {
  const r = new FakeRandom(5);
  const sealer = Sealer.from(TEST_SEAL_KEY, r)!;
  it('round-trips; a value does not open as another purpose, with another context, another key, or after an edit', async () => {
    const sealed = await sealer.seal('outbox', { to: 'x@y.example' }, 'ctx');
    expect(sealed).not.toContain('example');
    expect(await sealer.open('outbox', sealed, 'ctx')).toEqual({ to: 'x@y.example' });
    expect(await sealer.open('oauth_state', sealed, 'ctx')).toBeNull();
    expect(await sealer.open('outbox', sealed, 'other')).toBeNull();
    expect(await Sealer.from('another-seal-key-another-seal-key-another', r)!.open('outbox', sealed, 'ctx')).toBeNull();
    const edited = sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA');
    expect(await sealer.open('outbox', edited, 'ctx')).toBeNull();
    expect(await sealer.open('outbox', 'garbage', 'ctx')).toBeNull();
    expect(await sealer.open('outbox', 's1.', 'ctx')).toBeNull();
    // a fresh IV each time
    expect(await sealer.seal('outbox', { a: 1 })).not.toBe(await sealer.seal('outbox', { a: 1 }));
  });
  it('a missing or short key gives no sealer (the callers fail closed)', () => {
    expect(Sealer.from(undefined, r)).toBeNull();
    expect(Sealer.from('short', r)).toBeNull();
  });
});

describe('JWS', () => {
  it('ES256: signs, verifies, and refuses an edited payload, a wrong algorithm, a wrong key type and a `use` of enc', async () => {
    const { pem, publicKey } = await appleTestKey();
    const key = await importEs256PrivateKey(pem);
    const token = await signEs256(key, { kid: 'k' }, { sub: 'a', n: 1 });
    const jwk = (await crypto.subtle.exportKey('jwk', publicKey)) as unknown as Record<string, unknown>;
    const p = parseJws(token);
    expect(p.header).toMatchObject({ alg: 'ES256', kid: 'k' });
    expect(await verifySignature('ES256', jwk, p.signingInput, p.signature)).toBe(true);
    const edited = parseJws(token.replace(/\.[^.]+\./, `.${base64url(utf8('{"sub":"b"}'))}.`));
    expect(await verifySignature('ES256', jwk, edited.signingInput, edited.signature)).toBe(false);
    expect(await verifySignature('RS256', jwk, p.signingInput, p.signature)).toBe(false);
    expect(await verifySignature('ES256', { ...jwk, use: 'enc' }, p.signingInput, p.signature)).toBe(false);
    expect(await verifySignature('ES256', { ...jwk, alg: 'RS256' }, p.signingInput, p.signature)).toBe(false);
    expect(await verifySignature('ES256', { ...jwk, crv: 'P-384' }, p.signingInput, p.signature)).toBe(false);
  });
  it('refuses a malformed or oversized token before any parsing', () => {
    for (const bad of ['', 'a.b', 'a.b.c.d', '!!.!!.!!', `${base64url(utf8('[]'))}.${base64url(utf8('{}'))}.x`, 'a'.repeat(20_000)]) expect(() => parseJws(bad), bad.slice(0, 20)).toThrow(JwtError);
    expect(() => importEs256PrivateKey('not a key')).rejects.toThrow(JwtError);
  });
});

describe('credentials (S2)', () => {
  it('an API token has its prefix, 32 bytes of base32 and a checksum that catches a typo', async () => {
    const t = await newApiToken(new FakeRandom(9));
    expect(t).toMatch(/^tsd_[A-Z2-7]{60}$/);
    expect(await apiTokenWellFormed(t)).toBe(true);
    expect(await apiTokenWellFormed(t.slice(0, 20) + (t[20] === 'A' ? 'B' : 'A') + t.slice(21))).toBe(false);
    expect(await apiTokenWellFormed(t + 'A')).toBe(false);
    expect(await apiTokenWellFormed('tsd_' + 'A'.repeat(60))).toBe(false);
    expect(await apiTokenWellFormed('x'.repeat(64))).toBe(false);
    expect(randomCredential(new FakeRandom(2))).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
  it('a device user code is 8 characters of an alphabet with no look-alikes, and is read back from what a person types', () => {
    const r = new FakeRandom(3);
    for (let i = 0; i < 200; i++) {
      const c = newUserCode(r);
      expect(c).toMatch(/^[BCDFGHJKMNPQRSTVWXZ2]{8}$/);
      expect(canonicalUserCode(displayUserCode(c).toLowerCase().replace('-', ' '))).toBe(c);
    }
    expect(canonicalUserCode('ABCD')).toBeNull();
    expect(canonicalUserCode('AEIOU000')).toBeNull();
  });
});

describe('email addresses (S4): normalised, hashed with a key, one account per mailbox', () => {
  const s = Settings.defaults();
  it.each([
    ['A@B.example', 'a@b.example'],
    ['a+x@b.example', 'a@b.example'],
    ['  Alice.Smith+news@Mail.Example.COM ', 'alice.smith@mail.example.com'],
    ['a.b@c.example', 'a.b@c.example'],
  ])('%s is the mailbox %s', (raw, key) => {
    expect(normalizeEmail(raw, s)?.key).toBe(key);
  });
  it.each(['', 'a', 'a@', '@b.example', 'a@b', 'a@b..example', 'a b@c.example', 'a@@b.example', 'a@b@c.example', '<a>@b.example', 'a@-b.example', 'a@1.2.3.4', '"q"@b.example', '.a@b.example', 'a.@b.example', 'é@b.example', 'a@b.example\nBcc: x@y.example', `${'a'.repeat(250)}@b.example`])('%j is not an address', (raw) => {
    expect(normalizeEmail(raw, s)).toBeNull();
  });
  it('the +tag rule is a setting', async () => {
    expect(normalizeEmail('a+x@b.example', await Settings.load(memorySettings({ email_key_strip_plus: false })))?.key).toBe('a+x@b.example');
  });
  it('the hash is keyed: the same mailbox gives one hash, another key another, and no key gives none', async () => {
    const a = (await emailHash(TEST_EMAIL_HMAC_KEY, normalizeEmail('A+x@b.example', s)!))!;
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(await emailHash(TEST_EMAIL_HMAC_KEY, normalizeEmail('a@b.example', s)!));
    expect(a).not.toBe(await emailHash('another-key-another-key-another-key-aaaa', normalizeEmail('a@b.example', s)!));
    expect(await emailHash(undefined, normalizeEmail('a@b.example', s)!)).toBeNull();
    expect(await emailHash('short', normalizeEmail('a@b.example', s)!)).toBeNull();
  });
});

describe('IP addresses are only ever a keyed hash that rotates (section 16)', () => {
  const s = Settings.defaults();
  it('is stable inside a period, different in the next, different per address, and absent without the key', async () => {
    const t = 1_800_000_000;
    const a = await ipHmac(TEST_IP_HMAC_KEY, '203.0.113.1', t, s);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(await ipHmac(TEST_IP_HMAC_KEY, '203.0.113.1', t + 3600, s));
    expect(a).not.toBe(await ipHmac(TEST_IP_HMAC_KEY, '203.0.113.1', t + 31 * 86_400, s));
    expect(a).not.toBe(await ipHmac(TEST_IP_HMAC_KEY, '203.0.113.2', t, s));
    expect(a).not.toContain('203');
    expect(await ipHmac(undefined, '203.0.113.1', t, s)).toBeNull();
  });
  it('a counter counts per window and refuses past the limit; a limit of 0 refuses always', async () => {
    const h = harness();
    const db = h.env.DB;
    const key = `test:${Math.random()}`;
    expect((await hit(db, key, 60, 2, 1000)).ok).toBe(true);
    expect((await hit(db, key, 60, 2, 1010)).ok).toBe(true);
    const third = await hit(db, key, 60, 2, 1015);
    expect(third.ok).toBe(false);
    expect(third.retryAfter).toBe(5);
    expect((await hit(db, key, 60, 2, 1020)).ok).toBe(true); // the next window
    expect((await hit(db, `${key}z`, 60, 0, 1000)).ok).toBe(false);
  });
});

describe('the keys of a provider (10.2): cached, refetched once for an unknown kid, never more often than the minimum gap', () => {
  it('counts the fetches', async () => {
    const h = harness();
    const svc = await h.svc();
    resetJwksCache();
    let fetches = 0;
    h.f.http.on('https://idp.example/keys', () => {
      fetches++;
      return Response.json({ keys: [{ kty: 'RSA', kid: 'a', n: 'x', e: 'AQAB' }] });
    });
    const url = 'https://idp.example/keys';
    expect(await jwkFor(svc, url, 'a')).not.toBeNull();
    expect(await jwkFor(svc, url, 'a')).not.toBeNull();
    expect(fetches).toBe(1); // cached
    expect(await jwkFor(svc, url, 'zzz')).toBeNull();
    expect(fetches).toBe(1); // an unknown kid right after a fetch: no refetch (minimum gap)
    h.f.clock.advanceSeconds(61);
    expect(await jwkFor(svc, url, 'zzz')).toBeNull();
    expect(fetches).toBe(2); // once, after the gap
    h.f.clock.advanceSeconds(3_601);
    await jwkFor(svc, url, 'a');
    expect(fetches).toBe(3); // the cache expired
    // a provider that is down is `provider_unavailable`, not an empty key set
    h.f.http.on(url, () => new Response('down', { status: 503 }));
    h.f.clock.advanceSeconds(3_601);
    await expect(jwkFor(svc, url, 'a')).rejects.toMatchObject({ failure: 'provider_unavailable' });
  });
});
