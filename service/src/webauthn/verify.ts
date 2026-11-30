// The WebAuthn verifier (architecture 10, WebAuthn Level 2 sections 7.1 and 7.2). The ONE module that imports `@simplewebauthn/server` (a static test says
// so): everything the service accepts from an authenticator passes through the two functions below, which never throw and never say WHY to a caller that
// would show it to a person (the reason is for the audit trail and the tests).
//
// What is checked, and by whom (the library does the protocol, this file fixes the policy):
//   registration  type `webauthn.create`, the challenge, the origin, the RP ID hash, user presence AND user verification, an algorithm we offered
//                 (ES256 or EdDSA), and the attestation format `none` and nothing else (we ask for none; see below).
//   assertion     type `webauthn.get`, the challenge, the origin, the RP ID hash, user presence AND verification, the signature over authData + SHA-256(clientData),
//                 and the signature counter: a response whose counter is not above the stored one is refused when either is non-zero (section 6.1.1).
//   always        `crossOrigin` true is refused (no sign-in from a frame), an `id` that differs from `rawId` is refused, every field has a size cap.
//
// WHY ONLY `none` ATTESTATION. The library can verify `packed`, `tpm`, `android-key` and other attestations, and for those it checks the certificate chain, which
// includes FETCHING the revocation list named inside a certificate the CLIENT supplied. That is an outbound request to an address chosen by a stranger, from the
// Worker: forbidden by common rule 5 (every outside call goes through an interface) and by the SSRF rules of 25.2. We ask the browser for `none`, and the format
// is read here BEFORE the library sees the object: anything else is refused, so that code can never run. The registry has no use for attestation (it does not
// care which authenticator a person owns), which is also what section 14.4.1 of the specification recommends for privacy.
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { COSEALG, decodeAttestationObject, isoBase64URL } from '@simplewebauthn/server/helpers';

/** The signature algorithms offered and accepted: ES256 (-7) and EdDSA (-8). RS256 is not offered (a larger key, an older scheme: freeze less, add later). */
export const OFFERED_ALGS: readonly number[] = [COSEALG.ES256, COSEALG.EdDSA];

export type Refusal =
  | 'malformed'
  | 'attestation'
  | 'challenge'
  | 'origin'
  | 'rp_id'
  | 'user_presence'
  | 'user_verification'
  | 'algorithm'
  | 'counter'
  | 'signature'
  | 'refused';

const B64URL = /^[A-Za-z0-9_-]*$/;
const CREDENTIAL_ID_MAX = 1_400; // section 29.5: the schema's CHECK; WebAuthn allows at most 1023 bytes
const CLIENT_DATA_MAX = 4_096;
const ATTESTATION_MAX = 8_192;
const AUTH_DATA_MAX = 2_048;
const SIGNATURE_MAX = 1_024;
const HANDLE_MAX = 128;
const CHALLENGE_MAX = 128;

const isB64 = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && B64URL.test(v) && v.length % 4 !== 1;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A registration response as a browser's `credential.toJSON()` shapes it, checked field by field: null when anything is off. Unknown keys are dropped. */
export function parseRegistrationJson(raw: unknown): RegistrationResponseJSON | null {
  if (!isObj(raw) || !isObj(raw.response)) return null;
  const r = raw.response;
  if (!isB64(raw.id, CREDENTIAL_ID_MAX) || raw.rawId !== raw.id || raw.type !== 'public-key') return null;
  if (!isB64(r.clientDataJSON, CLIENT_DATA_MAX) || !isB64(r.attestationObject, ATTESTATION_MAX)) return null;
  let transports: string[] = [];
  if (r.transports !== undefined) {
    if (!Array.isArray(r.transports) || r.transports.length > 8 || !r.transports.every((t) => typeof t === 'string' && /^[a-z-]{1,16}$/.test(t))) return null;
    transports = [...new Set(r.transports as string[])].sort();
  }
  return {
    id: raw.id,
    rawId: raw.id,
    type: 'public-key',
    response: { clientDataJSON: r.clientDataJSON, attestationObject: r.attestationObject, transports: transports as NonNullable<RegistrationResponseJSON['response']['transports']> },
    clientExtensionResults: {},
  };
}

/** An assertion response, checked the same way. */
export function parseAssertionJson(raw: unknown): AuthenticationResponseJSON | null {
  if (!isObj(raw) || !isObj(raw.response)) return null;
  const r = raw.response;
  if (!isB64(raw.id, CREDENTIAL_ID_MAX) || raw.rawId !== raw.id || raw.type !== 'public-key') return null;
  if (!isB64(r.clientDataJSON, CLIENT_DATA_MAX) || !isB64(r.authenticatorData, AUTH_DATA_MAX) || !isB64(r.signature, SIGNATURE_MAX)) return null;
  if (r.userHandle !== undefined && r.userHandle !== null && !isB64(r.userHandle, HANDLE_MAX)) return null;
  return {
    id: raw.id,
    rawId: raw.id,
    type: 'public-key',
    response: {
      clientDataJSON: r.clientDataJSON,
      authenticatorData: r.authenticatorData,
      signature: r.signature,
      ...(typeof r.userHandle === 'string' ? { userHandle: r.userHandle } : {}),
    },
    clientExtensionResults: {},
  };
}

/** The challenge a client data JSON names (the text the server issued), or null. Used to FIND the stored challenge; the library compares it again. */
export function clientDataChallenge(clientDataJSON: string): string | null {
  try {
    const c: unknown = JSON.parse(isoBase64URL.toUTF8String(clientDataJSON));
    return isObj(c) && typeof c.challenge === 'string' && c.challenge.length > 0 && c.challenge.length <= CHALLENGE_MAX && B64URL.test(c.challenge) ? c.challenge : null;
  } catch {
    return null;
  }
}

function crossOrigin(clientDataJSON: string): boolean {
  try {
    const c: unknown = JSON.parse(isoBase64URL.toUTF8String(clientDataJSON));
    return !isObj(c) || c.crossOrigin === true || c.topOrigin !== undefined;
  } catch {
    return true;
  }
}

/** The library's messages are mapped to a reason code; an unknown message is `refused`. The pinned version's messages are what the tests assert. */
function reasonOf(e: unknown): Refusal {
  const m = e instanceof Error ? e.message : '';
  if (/challenge/i.test(m)) return 'challenge';
  if (/origin/i.test(m)) return 'origin';
  if (/RP ID/i.test(m)) return 'rp_id';
  if (/presen/i.test(m)) return 'user_presence';
  if (/verification/i.test(m)) return 'user_verification';
  if (/counter/i.test(m)) return 'counter';
  if (/alg/i.test(m)) return 'algorithm';
  if (/attestation/i.test(m)) return 'attestation';
  return 'refused';
}

export interface Where {
  /** The one origin of the site (`https://seeds.tomatolang.com`, no trailing slash). */
  origin: string;
  /** The RP ID: a host name. */
  rpId: string;
}

export type RegistrationResult =
  | { ok: true; credentialId: string; /** The COSE_Key of the credential, base64url: the PUBLIC key and nothing else (S3). */ publicKey: string; signCount: number; transports: string[] }
  | { ok: false; reason: Refusal };

export async function verifyRegistration(response: RegistrationResponseJSON, expectedChallenge: string, where: Where): Promise<RegistrationResult> {
  try {
    if (crossOrigin(response.response.clientDataJSON)) return { ok: false, reason: 'origin' };
    // the format is read BEFORE the library runs: only `none` goes on (see the header)
    const decoded = decodeAttestationObject(isoBase64URL.toBuffer(response.response.attestationObject));
    if (decoded.get('fmt') !== 'none') return { ok: false, reason: 'attestation' };
    const v = await verifyRegistrationResponse({
      response,
      expectedChallenge,
      expectedOrigin: where.origin,
      expectedRPID: where.rpId,
      expectedType: 'webauthn.create',
      requireUserPresence: true,
      requireUserVerification: true,
      supportedAlgorithmIDs: [...OFFERED_ALGS],
    });
    if (!v.verified || v.registrationInfo === undefined) return { ok: false, reason: 'refused' };
    const info = v.registrationInfo;
    if (info.fmt !== 'none') return { ok: false, reason: 'attestation' };
    return {
      ok: true,
      credentialId: info.credential.id,
      publicKey: isoBase64URL.fromBuffer(info.credential.publicKey),
      signCount: info.credential.counter,
      transports: [...(info.credential.transports ?? [])],
    };
  } catch (e) {
    return { ok: false, reason: reasonOf(e) };
  }
}

export interface StoredCredential {
  credentialId: string;
  /** The COSE_Key, base64url, as stored. */
  publicKey: string;
  signCount: number;
}

export type AssertionResult = { ok: true; newSignCount: number; userHandle: string | null } | { ok: false; reason: Refusal };

export async function verifyAssertion(response: AuthenticationResponseJSON, expectedChallenge: string, where: Where, stored: StoredCredential): Promise<AssertionResult> {
  try {
    if (crossOrigin(response.response.clientDataJSON)) return { ok: false, reason: 'origin' };
    if (response.id !== stored.credentialId) return { ok: false, reason: 'refused' };
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: where.origin,
      expectedRPID: where.rpId,
      expectedType: 'webauthn.get',
      requireUserVerification: true,
      credential: { id: stored.credentialId, publicKey: isoBase64URL.toBuffer(stored.publicKey), counter: stored.signCount },
    });
    if (!v.verified) return { ok: false, reason: 'signature' };
    return { ok: true, newSignCount: v.authenticationInfo.newCounter, userHandle: response.response.userHandle ?? null };
  } catch (e) {
    return { ok: false, reason: reasonOf(e) };
  }
}
