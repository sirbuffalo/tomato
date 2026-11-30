// Stage 6 acceptance 1, the verifier itself: RECORDED registration and assertion fixtures verify, and each of a wrong origin, a wrong RP ID, a wrong
// challenge, a bad signature and a lower sign counter is refused for that reason. Two sources of fixtures, both independent of the code under test:
// test/vectors/passkeys.json (a software authenticator on node:crypto, ES256 and EdDSA, tools/make-passkey-fixtures.mjs) and
// test/vectors/passkeys-real.json (recorded from real authenticators by the library's authors). Replayed and expired challenges are properties of the
// server's challenge store: test/unit/passkeys.test.ts.
import { describe, expect, it } from 'vitest';
import made from '../vectors/passkeys.json';
import real from '../vectors/passkeys-real.json';
import { base64url, utf8 } from '../../src/crypto/bytes';
import { clientDataChallenge, parseAssertionJson, parseRegistrationJson, verifyAssertion, verifyRegistration, type Where } from '../../src/webauthn/verify';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';

const unhex = (h: string) => new Uint8Array((h.match(/../g) ?? []).map((x) => Number.parseInt(x, 16)));
const b64 = (h: string): string => base64url(unhex(h));
const text = (h: string): string => new TextDecoder().decode(unhex(h));
const where: Where = { origin: made.origin, rpId: made.rpId };

type Made = (typeof made.credentials)[number];
type Reg = Made['registrations']['good'];
type Assert = Made['assertions']['first'];

function registrationResponse(credentialId: string, r: { clientDataJSON: string; attestationObject: string }) {
  const parsed = parseRegistrationJson({ id: b64(credentialId), rawId: b64(credentialId), type: 'public-key', response: { clientDataJSON: b64(r.clientDataJSON), attestationObject: b64(r.attestationObject), transports: ['internal'] } });
  expect(parsed).not.toBeNull();
  return parsed!;
}
function assertionResponse(c: Made, a: Assert) {
  const parsed = parseAssertionJson({ id: b64(c.credentialId), rawId: b64(c.credentialId), type: 'public-key', response: { clientDataJSON: b64(a.clientDataJSON), authenticatorData: b64(a.authenticatorData), signature: b64(a.signature), userHandle: b64(c.userHandle) } });
  expect(parsed).not.toBeNull();
  return parsed!;
}
const register = (c: Made, r: Reg, challenge = text(r.challenge)) => verifyRegistration(registrationResponse(c.credentialId, r), challenge, where);
const assert = (c: Made, a: Assert, storedCounter: number, challenge = text(a.challenge)) =>
  verifyAssertion(assertionResponse(c, a), challenge, where, { credentialId: b64(c.credentialId), publicKey: b64(c.publicKey), signCount: storedCounter });

describe.each(made.credentials.map((c) => [c.alg === -7 ? 'ES256' : 'EdDSA', c] as const))('recorded fixtures, %s', (_name, c) => {
  it('the registration verifies and gives the public key and nothing else about the authenticator', async () => {
    expect(await register(c, c.registrations.good)).toEqual({ ok: true, credentialId: b64(c.credentialId), publicKey: b64(c.publicKey), signCount: 0, transports: ['internal'] });
  });

  it.each([
    ['wrongOrigin', 'origin'],
    ['wrongRp', 'rp_id'],
    ['noUserVerification', 'user_verification'],
    ['noUserPresence', 'user_presence'],
    ['wrongType', 'refused'],
    ['crossOrigin', 'origin'],
    ['packedSelfAttestation', 'attestation'],
  ] as const)('a registration with %s is refused (%s)', async (name, reason) => {
    expect(await register(c, c.registrations[name])).toEqual({ ok: false, reason });
  });

  it('a registration that answers another challenge is refused', async () => {
    expect(await register(c, c.registrations.good, text(c.registrations.wrongRp.challenge))).toEqual({ ok: false, reason: 'challenge' });
  });

  it('assertions verify and move the counter forward', async () => {
    expect(await assert(c, c.assertions.first, 0)).toEqual({ ok: true, newSignCount: 1, userHandle: b64(c.userHandle) });
    expect(await assert(c, c.assertions.second, 1)).toEqual({ ok: true, newSignCount: 5, userHandle: b64(c.userHandle) });
  });

  it('a lower counter, an equal counter, and a zero after a count are refused; zero stays acceptable while the stored counter is zero', async () => {
    expect(await assert(c, c.assertions.lowerCounter, 5)).toEqual({ ok: false, reason: 'counter' });
    expect(await assert(c, c.assertions.equalCounter, 5)).toEqual({ ok: false, reason: 'counter' });
    expect(await assert(c, c.assertions.zeroCounter, 5)).toEqual({ ok: false, reason: 'counter' });
    expect(await assert(c, c.assertions.zeroCounter, 0)).toEqual({ ok: true, newSignCount: 0, userHandle: b64(c.userHandle) });
  });

  it.each([
    ['wrongOrigin', 'origin'],
    ['wrongRp', 'rp_id'],
    ['noUserVerification', 'user_verification'],
    ['noUserPresence', 'user_presence'],
    ['wrongType', 'refused'],
    ['crossOrigin', 'origin'],
    ['badSignature', 'signature'],
  ] as const)('an assertion with %s is refused (%s)', async (name, reason) => {
    expect(await assert(c, c.assertions[name], 5)).toEqual({ ok: false, reason });
  });

  it('an assertion that answers another challenge, and one checked against another key, are refused', async () => {
    expect(await assert(c, c.assertions.second, 1, text(c.assertions.first.challenge))).toEqual({ ok: false, reason: 'challenge' });
    const other = made.credentials.find((x) => x.alg !== c.alg)!;
    const res = await verifyAssertion(assertionResponse(c, c.assertions.second), text(c.assertions.second.challenge), where, { credentialId: b64(c.credentialId), publicKey: b64(other.publicKey), signCount: 1 });
    expect(res.ok).toBe(false);
  });

  it('the challenge a response names is read from its client data', () => {
    expect(clientDataChallenge(b64(c.assertions.first.clientDataJSON))).toBe(text(c.assertions.first.challenge));
  });
});

it('an algorithm the service does not offer (RS256) is refused at registration', async () => {
  const r = made.unofferedAlgorithm;
  const res = await verifyRegistration(registrationResponse(r.credentialId, r.registration), text(r.registration.challenge), where);
  expect(res).toEqual({ ok: false, reason: 'algorithm' });
});

describe('recorded from real authenticators (the library is the outside call: the policy of this service is stricter)', () => {
  const realWhere = { origin: real.origin, rpId: real.rpId };

  it('their registration and assertions verify in workerd when user verification is not asked for', async () => {
    const reg = await verifyRegistrationResponse({
      response: registrationResponse(real.registration.credentialId, real.registration),
      expectedChallenge: text(real.registration.challenge), expectedOrigin: real.origin, expectedRPID: real.rpId, requireUserVerification: false,
    });
    expect(reg.verified).toBe(true);
    for (const a of real.assertions) {
      const res = await verifyAuthenticationResponse({
        response: { id: b64(a.credentialId), rawId: b64(a.credentialId), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64(a.clientDataJSON), authenticatorData: b64(a.authenticatorData), signature: b64(a.signature) } },
        expectedChallenge: text(a.challenge), expectedOrigin: real.origin, expectedRPID: real.rpId, requireUserVerification: false,
        credential: { id: b64(a.credentialId), publicKey: unhex(a.publicKey), counter: a.storedCounter },
      });
      expect(res.verified).toBe(true);
    }
  });

  it('the real registration, which verified the user, passes the policy of this service', async () => {
    const reg = await verifyRegistration(registrationResponse(real.registration.credentialId, real.registration), text(real.registration.challenge), realWhere);
    expect(reg).toMatchObject({ ok: true, credentialId: b64(real.registration.credentialId), signCount: 0 });
  });

  it('this service refuses the two real assertions: those authenticators did not verify the user', async () => {
    for (const a of real.assertions) {
      const parsed = parseAssertionJson({ id: b64(a.credentialId), rawId: b64(a.credentialId), type: 'public-key', response: { clientDataJSON: b64(a.clientDataJSON), authenticatorData: b64(a.authenticatorData), signature: b64(a.signature) } })!;
      expect(await verifyAssertion(parsed, text(a.challenge), realWhere, { credentialId: b64(a.credentialId), publicKey: b64(a.publicKey), signCount: a.storedCounter })).toEqual({ ok: false, reason: 'user_verification' });
    }
  });
});

describe('what is refused before the library sees it', () => {
  const good = { id: 'AAAA', rawId: 'AAAA', type: 'public-key', response: { clientDataJSON: 'AAAA', attestationObject: 'AAAA' } };
  it.each([
    ['not an object', 7],
    ['no response', { ...good, response: undefined }],
    ['id and rawId differ', { ...good, rawId: 'AAAB' }],
    ['another type', { ...good, type: 'password' }],
    ['an id past the schema ceiling', { ...good, id: 'A'.repeat(1404), rawId: 'A'.repeat(1404) }],
    ['not base64url', { ...good, response: { ...good.response, clientDataJSON: 'a+/=' } }],
    ['a huge attestation object', { ...good, response: { ...good.response, attestationObject: 'A'.repeat(9000) } }],
    ['too many transports', { ...good, response: { ...good.response, transports: Array(9).fill('usb') } }],
    ['a transport that is not a word', { ...good, response: { ...good.response, transports: ['usb,nfc'] } }],
  ])('%s', (_name, value) => {
    expect(parseRegistrationJson(value)).toBeNull();
  });

  it('a response whose attestation object is not CBOR is a refusal, not a crash', async () => {
    const parsed = parseRegistrationJson({ ...good, response: { clientDataJSON: base64url(utf8('{}')), attestationObject: 'AAAA' } })!;
    expect((await verifyRegistration(parsed, 'x', where)).ok).toBe(false);
  });
});
