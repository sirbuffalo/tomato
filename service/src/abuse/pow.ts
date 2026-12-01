import { base64url, fromBase64url, fromUtf8, hex } from '../crypto/bytes';
import { constantTimeEqual, hmacSha256, sha256Hex } from '../crypto/hash';
import type { HumanPurpose, HumanResult } from '../seams/human';
import type { Random } from '../seams/random';

export interface WorkChallenge {
  algorithm: 'SHA-256';
  challenge: string;
  salt: string;
  maxnumber: number;
  signature: string;
}

export async function offerWork(key: Uint8Array, random: Random, purpose: HumanPurpose, expiry: number, max: number): Promise<WorkChallenge> {
  const salt = `v1.${purpose}.${expiry}.${max}.${base64url(random.bytes(16))}`;
  const challenge = await sha256Hex(salt + (random.int(max + 1)));
  return { algorithm: 'SHA-256', challenge, salt, maxnumber: max, signature: hex(await hmacSha256(key, challenge + salt)) };
}

export async function checkWork(db: D1Database, key: Uint8Array, proof: string | null, purpose: HumanPurpose, now: number): Promise<HumanResult> {
  if (proof === null || proof === '') return { ok: false, reason: 'missing' };
  if (proof.length > 512 || !/^[A-Za-z0-9_-]+$/.test(proof)) return { ok: false, reason: 'invalid' };
  let payload: unknown;
  try {
    payload = JSON.parse(fromUtf8(fromBase64url(proof)));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!payload || typeof payload !== 'object') return { ok: false, reason: 'invalid' };
  const { salt, challenge, number, signature } = payload as Record<string, unknown>;
  const digest = /^[0-9a-f]{64}$/;
  if (typeof salt !== 'string' || typeof challenge !== 'string' || !digest.test(challenge) ||
      typeof signature !== 'string' || !digest.test(signature) || typeof number !== 'number' || !Number.isSafeInteger(number)) {
    return { ok: false, reason: 'invalid' };
  }
  const parts = /^v1\.([a-z_]+)\.([0-9]{1,12})\.([0-9]{1,10})\.[A-Za-z0-9_-]{22}$/.exec(salt);
  if (parts === null || parts[1] !== purpose || number < 0 || number > Number(parts[3])) return { ok: false, reason: 'invalid' };
  if (!constantTimeEqual(signature, hex(await hmacSha256(key, challenge + salt)))) return { ok: false, reason: 'invalid' };
  const expiry = Number(parts[2]);
  if (expiry <= now) return { ok: false, reason: 'expired' };
  if (!constantTimeEqual(challenge, await sha256Hex(salt + number))) return { ok: false, reason: 'invalid' };
  const used = await db.prepare('INSERT INTO pow_used (challenge_id, expires_at) VALUES (?, ?) ON CONFLICT (challenge_id) DO NOTHING RETURNING id')
    .bind(challenge, expiry).first();
  return used === null ? { ok: false, reason: 'replayed' } : { ok: true };
}
