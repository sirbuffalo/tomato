import type { Svc } from '../auth/svc';
import { base64url } from '../crypto/bytes';
import { constantTimeEqual, sha256Hex } from '../crypto/hash';
import { writeClaimCommitted } from '../db/guard';
import { ApiError, json } from '../errors';

interface Stored {
  request_hash: string;
  status: number | null;
  response: string | null;
  retry_after: string | null;
}

export interface WriteClaim {
  commit(response: string, status: number, retryAfter: string | null): D1PreparedStatement[];
  release(): Promise<unknown>;
}

export async function claimWrite(
  svc: Svc, key: string, caller: string, request: Request, url: URL, body: string,
): Promise<WriteClaim | Response> {
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(key)) throw new ApiError(400, 'bad_request', 'Idempotency-Key has an invalid format.');
  const [keyHash, requestHash] = await Promise.all([
    sha256Hex(JSON.stringify([caller, key])),
    sha256Hex(JSON.stringify([request.method, url.pathname, url.search, request.headers.get('content-type'), body])),
  ]);
  const now = svc.now();
  const claim = base64url(svc.deps.random.bytes(16));
  const expiry = now + svc.settings.get('idempotency_ttl_s');
  const won = await svc.db.prepare(
    `INSERT INTO registry_idempotency (key_hash, request_hash, claim, expires_at, locked_until)
     VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (key_hash) DO UPDATE SET request_hash = excluded.request_hash, claim = excluded.claim,
       expires_at = excluded.expires_at, locked_until = excluded.locked_until, status = NULL, response = NULL, retry_after = NULL
     WHERE expires_at <= ?6 OR (status IS NULL AND locked_until <= ?6 AND request_hash = ?2)
     RETURNING key_hash`,
  ).bind(keyHash, requestHash, claim, expiry, now + svc.settings.get('idempotency_lock_s'), now).first();
  if (won === null) {
    const stored = await svc.db.prepare('SELECT request_hash, status, response, retry_after FROM registry_idempotency WHERE key_hash = ?').bind(keyHash).first<Stored>();
    if (stored !== null && !constantTimeEqual(stored.request_hash, requestHash)) {
      throw new ApiError(422, 'idempotency_key_reused', 'This Idempotency-Key was used for another request.');
    }
    if (stored?.status == null || stored.response === null) {
      throw new ApiError(409, 'write_in_progress', 'This request is in progress. Retry with the same key.', {}, { 'retry-after': '1' });
    }
    const headers = { 'idempotent-replayed': 'true', ...(stored.retry_after === null ? {} : { 'retry-after': stored.retry_after }) };
    return json(JSON.parse(stored.response), stored.status, { ...headers, 'cache-control': 'no-store' });
  }
  return {
    commit(response, status, retryAfter) {
      return [
        svc.db.prepare('UPDATE registry_idempotency SET status = ?, response = ?, retry_after = ? WHERE key_hash = ? AND claim = ? AND status IS NULL')
          .bind(status, response, retryAfter, keyHash, claim),
        writeClaimCommitted(svc.db),
      ];
    },
    release: () => svc.db.prepare('DELETE FROM registry_idempotency WHERE key_hash = ? AND claim = ? AND status IS NULL').bind(keyHash, claim).run(),
  };
}
