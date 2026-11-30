// A passkey authenticator and the browser around it, in the test: it holds private keys (WebCrypto, made when the test runs), and answers the options the
// SERVER gave with the JSON the page's script would submit (WebAuthn Level 2: authenticator data 6.1, attested credential data 6.5.1, the `none`
// attestation 8.7, signature formats 6.5.5). Every part can be made wrong on purpose. The recorded fixtures (test/vectors/passkeys*.json) come from other
// implementations; this fake is for the flows, where the challenge is whatever the server issued.
import { base64url, concatBytes, fromBase64url, utf8 } from '../../src/crypto/bytes';
import { sha256 } from '../../src/crypto/hash';

export type Alg = -7 | -8;

export interface Wrong {
  origin?: string;
  rpId?: string;
  /** The flags byte, UP (1) and UV (4) by default. */
  flags?: number;
  /** The counter to send; by default the credential's own, raised by one for each assertion. */
  counter?: number;
  challenge?: string;
  type?: string;
  /** `null` leaves the user handle out. */
  userHandle?: string | null;
  badSignature?: boolean;
  fmt?: string;
  /** Register this existing credential again (the same id and key) instead of a new one. */
  reuse?: Credential;
}

function head(major: number, n: number): Uint8Array {
  if (n < 24) return new Uint8Array([(major << 5) | n]);
  if (n < 256) return new Uint8Array([(major << 5) | 24, n]);
  return new Uint8Array([(major << 5) | 25, n >> 8, n & 255]);
}
type Cbor = number | string | Uint8Array | Map<number | string, Cbor>;
function cbor(v: Cbor): Uint8Array {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return concatBytes(head(3, utf8(v).length), utf8(v));
  if (v instanceof Uint8Array) return concatBytes(head(2, v.length), v);
  return concatBytes(head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)]));
}

/** WebCrypto signs ECDSA as r || s; WebAuthn wants the ASN.1 DER form. */
function der(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.subarray(i);
    if ((v[0] as number) & 0x80) v = concatBytes(new Uint8Array([0]), v);
    return concatBytes(new Uint8Array([2, v.length]), v);
  };
  const body = concatBytes(int(raw.subarray(0, 32)), int(raw.subarray(32)));
  return concatBytes(new Uint8Array([0x30, body.length]), body);
}

export interface Credential {
  id: Uint8Array;
  alg: Alg;
  key: CryptoKeyPair;
  cose: Uint8Array;
  counter: number;
  rpId: string;
  userHandle: string;
}

export interface CreationOptions {
  rp: { id: string };
  user: { id: string };
  challenge: string;
}
export interface RequestOptions {
  rpId: string;
  challenge: string;
}

let made = 0;

export class SoftwareAuthenticator {
  readonly credentials: Credential[] = [];
  constructor(
    readonly origin = 'https://seeds.test',
    /** A synced passkey keeps its counter at 0. */
    readonly counting = true,
  ) {}

  /** `navigator.credentials.create()`: a new key for this RP and user, and the response JSON the page submits. */
  async create(options: CreationOptions, alg: Alg = -7, wrong: Wrong = {}): Promise<string> {
    let credential = wrong.reuse === undefined ? undefined : { ...wrong.reuse, userHandle: options.user.id };
    if (credential === undefined) {
      const params = alg === -7 ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'Ed25519' };
      const key = (await crypto.subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
      const jwk = (await crypto.subtle.exportKey('jwk', key.publicKey)) as JsonWebKey;
      const cose =
        alg === -7
          ? cbor(new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, fromBase64url(jwk.x as string)], [-3, fromBase64url(jwk.y as string)]]))
          : cbor(new Map<number, Cbor>([[1, 1], [3, -8], [-1, 6], [-2, fromBase64url(jwk.x as string)]]));
      const id = await sha256(`software credential ${++made} ${jwk.x}`);
      credential = { id, alg, key, cose, counter: 0, rpId: wrong.rpId ?? options.rp.id, userHandle: options.user.id };
    }
    const { id, cose } = credential;
    this.credentials.push(credential);
    const clientData = this.clientData(wrong.type ?? 'webauthn.create', wrong.challenge ?? options.challenge, wrong.origin);
    const authData = concatBytes(
      await sha256(credential.rpId),
      new Uint8Array([(wrong.flags ?? 0x05) | 0x40]),
      counterBytes(wrong.counter ?? 0),
      new Uint8Array(16),
      new Uint8Array([id.length >> 8, id.length & 255]),
      id,
      cose,
    );
    const attestationObject = cbor(new Map<string, Cbor>([['fmt', wrong.fmt ?? 'none'], ['attStmt', new Map()], ['authData', authData]]));
    return JSON.stringify({ id: base64url(id), rawId: base64url(id), type: 'public-key', response: { clientDataJSON: base64url(clientData), attestationObject: base64url(attestationObject), transports: ['internal', 'hybrid'] } });
  }

  /** `navigator.credentials.get()` with a discoverable credential: the newest one for the RP, unless one is named. */
  async get(options: RequestOptions, wrong: Wrong = {}, which?: Credential): Promise<string> {
    const credential = which ?? [...this.credentials].reverse().find((c) => c.rpId === options.rpId);
    if (credential === undefined) throw new Error('SoftwareAuthenticator: no credential for this RP');
    if (this.counting && wrong.counter === undefined) credential.counter++;
    const clientData = this.clientData(wrong.type ?? 'webauthn.get', wrong.challenge ?? options.challenge, wrong.origin);
    const authData = concatBytes(await sha256(wrong.rpId ?? credential.rpId), new Uint8Array([wrong.flags ?? 0x05]), counterBytes(wrong.counter ?? credential.counter));
    const data = concatBytes(authData, await sha256(clientData));
    const raw = new Uint8Array(await crypto.subtle.sign(credential.alg === -7 ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'Ed25519' }, credential.key.privateKey, data));
    const signature = credential.alg === -7 ? der(raw) : raw;
    if (wrong.badSignature === true) signature[signature.length - 3] = (signature[signature.length - 3] as number) ^ 1;
    const handle = wrong.userHandle === undefined ? credential.userHandle : wrong.userHandle;
    return JSON.stringify({
      id: base64url(credential.id),
      rawId: base64url(credential.id),
      type: 'public-key',
      response: { clientDataJSON: base64url(clientData), authenticatorData: base64url(authData), signature: base64url(signature), userHandle: handle },
    });
  }

  private clientData(type: string, challenge: string, origin?: string): Uint8Array {
    return utf8(JSON.stringify({ type, challenge, origin: origin ?? this.origin, crossOrigin: false }));
  }
}

function counterBytes(n: number): Uint8Array {
  return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);
}
