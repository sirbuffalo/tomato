// Makes test/vectors/passkeys.json: WebAuthn registrations and assertions from a SOFTWARE AUTHENTICATOR written here, with Node's own crypto and its own
// small CBOR encoder, so the fixtures come from an implementation independent of the verifier under test. Run ONCE (`node tools/make-passkey-fixtures.mjs`);
// the output is committed and `npm test` only reads it. The private keys exist only while this runs and are written nowhere: the file holds public keys,
// signatures and the signed bytes, all as hexadecimal. Running it again makes new keys and a new file (the tests do not depend on the values).
//
// Each case is a response a browser could send for the site https://seeds.test (RP ID seeds.test), with ONE thing wrong where its name says so, and
// signed correctly over whatever it holds, so that only that one thing can be why it is refused.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ORIGIN = 'https://seeds.test';
const RP_ID = 'seeds.test';

const sha256 = (b) => createHash('sha256').update(b).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');
const hex = (b) => Buffer.from(b).toString('hex');

// ---- CBOR (RFC 8949), only what an authenticator writes -------------------------------------------------------------------------------------
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}
function cbor(v) {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (v instanceof Map) return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
  throw new Error('cbor: unsupported');
}

// ---- keys -----------------------------------------------------------------------------------------------------------------------------------
function keyPair(alg) {
  if (alg === -7) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const j = publicKey.export({ format: 'jwk' });
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(j.x, 'base64url')], [-3, Buffer.from(j.y, 'base64url')]]));
    return { alg, cose, sign: (data) => sign('sha256', data, privateKey) }; // DER, as WebAuthn 6.5.5 says
  }
  if (alg === -8) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const j = publicKey.export({ format: 'jwk' });
    const cose = cbor(new Map([[1, 1], [3, -8], [-1, 6], [-2, Buffer.from(j.x, 'base64url')]]));
    return { alg, cose, sign: (data) => sign(null, data, privateKey) };
  }
  // RS256: an algorithm the service does not offer
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const j = publicKey.export({ format: 'jwk' });
  const cose = cbor(new Map([[1, 3], [3, -257], [-1, Buffer.from(j.n, 'base64url')], [-2, Buffer.from(j.e, 'base64url')]]));
  return { alg, cose, sign: (data) => sign('sha256', data, privateKey) };
}

// ---- the responses --------------------------------------------------------------------------------------------------------------------------
const UP = 0x01;
const UV = 0x04;
const AT = 0x40;

function authData({ rpId = RP_ID, flags = UP | UV, counter = 0, attested }) {
  const c = Buffer.alloc(4);
  c.writeUInt32BE(counter);
  const parts = [sha256(rpId), Buffer.from([flags | (attested ? AT : 0)]), c];
  if (attested) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(attested.credentialId.length);
    parts.push(Buffer.alloc(16), len, attested.credentialId, attested.cose);
  }
  return Buffer.concat(parts);
}

const clientData = (type, challenge, origin = ORIGIN, extra = {}) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false, ...extra }));

function registration(label, key, credentialId, o = {}) {
  const challenge = b64u(sha256(`registration ${key.alg} ${label}`));
  const cdj = clientData(o.type ?? 'webauthn.create', challenge, o.origin, o.extra);
  const ad = authData({ rpId: o.rpId, flags: o.flags, counter: o.counter ?? 0, attested: { credentialId, cose: key.cose } });
  const fmt = o.fmt ?? 'none';
  const attStmt = fmt === 'none' ? new Map() : new Map([['alg', key.alg], ['sig', key.sign(Buffer.concat([ad, sha256(cdj)]))]]); // `packed` self attestation
  const attestationObject = cbor(new Map([['fmt', fmt], ['attStmt', attStmt], ['authData', ad]]));
  return { challenge: hex(Buffer.from(challenge)), clientDataJSON: hex(cdj), attestationObject: hex(attestationObject) };
}

function assertion(label, key, o = {}) {
  const challenge = b64u(sha256(`assertion ${key.alg} ${label}`));
  const cdj = clientData(o.type ?? 'webauthn.get', challenge, o.origin, o.extra);
  const ad = authData({ rpId: o.rpId, flags: o.flags, counter: o.counter ?? 1 });
  let signature = key.sign(Buffer.concat([ad, sha256(cdj)]));
  if (o.badSignature) {
    signature = Buffer.from(signature);
    signature[signature.length - 3] ^= 0x01;
  }
  return { challenge: hex(Buffer.from(challenge)), counter: o.counter ?? 1, clientDataJSON: hex(cdj), authenticatorData: hex(ad), signature: hex(signature) };
}

function credential(alg) {
  const key = keyPair(alg);
  const credentialId = sha256(`credential ${alg}`);
  const userHandle = Buffer.concat([sha256(`handle ${alg} a`), sha256(`handle ${alg} b`)]);
  const wrong = { origin: { origin: 'https://seeds.test.evil.example' }, rp: { rpId: 'evil.example' }, noUv: { flags: UP }, noUp: { flags: UV }, crossOrigin: { extra: { crossOrigin: true } } };
  return {
    alg,
    credentialId: hex(credentialId),
    publicKey: hex(key.cose),
    userHandle: hex(userHandle),
    registrations: {
      good: registration('good', key, credentialId),
      wrongOrigin: registration('wrongOrigin', key, credentialId, wrong.origin),
      wrongRp: registration('wrongRp', key, credentialId, wrong.rp),
      noUserVerification: registration('noUv', key, credentialId, wrong.noUv),
      noUserPresence: registration('noUp', key, credentialId, wrong.noUp),
      wrongType: registration('wrongType', key, credentialId, { type: 'webauthn.get' }),
      crossOrigin: registration('crossOrigin', key, credentialId, wrong.crossOrigin),
      packedSelfAttestation: registration('packed', key, credentialId, { fmt: 'packed' }),
    },
    assertions: {
      first: assertion('first', key, { counter: 1 }),
      second: assertion('second', key, { counter: 5 }),
      equalCounter: assertion('equal', key, { counter: 5 }),
      lowerCounter: assertion('lower', key, { counter: 4 }),
      zeroCounter: assertion('zero', key, { counter: 0 }),
      wrongOrigin: assertion('wrongOrigin', key, { counter: 9, ...wrong.origin }),
      wrongRp: assertion('wrongRp', key, { counter: 9, ...wrong.rp }),
      noUserVerification: assertion('noUv', key, { counter: 9, ...wrong.noUv }),
      noUserPresence: assertion('noUp', key, { counter: 9, ...wrong.noUp }),
      wrongType: assertion('wrongType', key, { counter: 9, type: 'webauthn.create' }),
      crossOrigin: assertion('crossOrigin', key, { counter: 9, ...wrong.crossOrigin }),
      badSignature: assertion('badSignature', key, { counter: 9, badSignature: true }),
    },
  };
}

const rsa = (() => {
  const key = keyPair(-257);
  const credentialId = sha256('credential rs256');
  return { credentialId: hex(credentialId), registration: registration('rs256', key, credentialId) };
})();

const out = {
  made_by: 'tools/make-passkey-fixtures.mjs (a software authenticator on node:crypto); every value is public test data, binary fields as hexadecimal',
  origin: ORIGIN,
  rpId: RP_ID,
  credentials: [credential(-7), credential(-8)],
  unofferedAlgorithm: rsa,
};
const file = path.join(import.meta.dirname, '..', 'test', 'vectors', 'passkeys.json');
fs.writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
console.log(`wrote ${file}`);
