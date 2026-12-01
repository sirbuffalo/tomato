import { apiError } from '../error-codes';
import { nameKey, fullNameProblem, parseRegistryVersion } from '../rules';
import { base64url, fromBase64url, fromUtf8, utf8 } from '../crypto/bytes';
import { requireScope, type Principal, type Scope } from '../auth/tokens';
import { guardFailure, mutationApplied, registryCredentialStillThere } from '../db/guard';
import { ApiError, json } from '../errors';
import type { Req } from './guard';

export function fields(r: Req, ...allowed: string[]): void {
  const unexpected = Object.keys(r.body).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) throw apiError('bad_request', 'The request has unexpected fields.');
}

export function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') throw apiError('bad_request', 'A text field is missing or invalid.', { fields: [field] });
  return value;
}

export function optional(value: unknown, field: string, max: number, bytes = false): string | null {
  if (value === undefined || value === null || value === '') return null;
  const text = required(value, field);
  if ((bytes ? utf8(text).length : text.length) > max) throw apiError('body_too_large', 'A field exceeds its size limit.', { fields: [field] });
  return text;
}

export function fullName(raw: string): { owner: string; name: string; key: string } {
  if (fullNameProblem(raw) !== '') throw apiError('invalid_name', 'Use a valid owner/name.');
  const [owner, name] = raw.split('/') as [string, string];
  return { owner, name, key: nameKey(name) };
}

export function versionOf(raw: string): string {
  if (parseRegistryVersion(raw) === null) throw apiError('invalid_version');
  return raw;
}

export function principal(r: Req, scope: Scope, seed?: string): Principal {
  const p = r.principal;
  if (p === null) throw apiError('unauthorized');
  requireScope(p, scope, seed);
  return p;
}

export function randomId(r: Req): string {
  return base64url(r.svc.deps.random.bytes(16));
}

/** Together with any durable write, remember its public acknowledgement in the same D1 transaction. */
export async function commit(r: Req, body: Record<string, unknown>, status: number, mutations: D1PreparedStatement[]): Promise<Response> {
  const claim = r.claim;
  const credential = r.principal === null ? [] : [registryCredentialStillThere(r.svc.db, r.principal, r.svc.now())];
  try {
    await r.svc.db.batch([...credential, ...mutations, ...(claim?.commit(JSON.stringify(body), status, null) ?? [])]);
  } catch (e) {
    const failure = guardFailure(e);
    if (failure === 'session' || failure === 'credential') throw apiError('unauthorized');
    if (failure === 'write_claim') throw apiError('write_in_progress');
    throw e;
  }
  r.claim = null;
  return json(body, status);
}

export function changedNothing(e: unknown): boolean {
  return guardFailure(e) === 'mutation';
}

export { mutationApplied };

export function retrySoon(seconds: number): ApiError {
  return new ApiError(429, 'rate_limited', 'Try again after the cooldown.', { retry_after: seconds }, { 'retry-after': String(seconds) });
}

export function cursor(r: Req): string {
  const after = r.url.searchParams.get('after');
  if (after === null) return '';
  try {
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(after)) throw new Error();
    const decoded = fromUtf8(fromBase64url(after));
    fullName(decoded);
    return decoded;
  } catch {
    throw apiError('bad_request', 'The pagination cursor is invalid.', { fields: ['after'] });
  }
}

export function nextCursor(name: string): string {
  return base64url(utf8(name));
}

export function pageSize(r: Req): number {
  const raw = r.url.searchParams.get('limit');
  const max = r.svc.settings.get('page_size_max');
  if (raw === null) return Math.min(r.svc.settings.get('page_size_default'), max);
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) throw apiError('bad_request', 'Use a positive page size.', { fields: ['limit'] });
  return Math.min(Number(raw), max);
}
