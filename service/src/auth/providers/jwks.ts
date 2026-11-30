// A provider's signing keys (architecture 10.2): fetched from the configured JWKS URL (never by discovery at run time), cached for
// `jwks_cache_s`; an unknown `kid` refetches ONCE, and not more often than `jwks_refetch_min_s`, so a flood of forged `kid`s cannot make the
// Worker hammer a provider. At most 20 keys are read from one answer.
import type { Jwk } from '../../crypto/jwt';
import type { Svc } from '../svc';
import { parseJsonObject, providerCall } from './http';
import { ProviderError } from './types';

interface Entry {
  keys: Map<string, Jwk>;
  fetchedAt: number;
}

const cache = new Map<string, Entry>();

/** Forgets every cached key set (a test calls this between cases; production never needs to). */
export function resetJwksCache(): void {
  cache.clear();
}

async function fetchKeys(svc: Svc, url: string): Promise<Entry> {
  const res = await providerCall(svc, url, { method: 'GET', headers: { accept: 'application/json' } });
  if (res.status !== 200) throw new ProviderError('provider_unavailable', 'jwks_status');
  const body = parseJsonObject(res.text);
  const list = Array.isArray(body.keys) ? body.keys.slice(0, 20) : [];
  const keys = new Map<string, Jwk>();
  for (const k of list) {
    if (typeof k === 'object' && k !== null && typeof (k as Jwk).kid === 'string') keys.set((k as { kid: string }).kid, k as Jwk);
  }
  const entry = { keys, fetchedAt: svc.now() };
  cache.set(url, entry);
  return entry;
}

/** The key with this `kid`, or null when the provider does not publish one (after at most one refetch). */
export async function jwkFor(svc: Svc, url: string, kid: string): Promise<Jwk | null> {
  const ttl = svc.settings.get('jwks_cache_s');
  const now = svc.now();
  let entry = cache.get(url);
  if (entry === undefined || now - entry.fetchedAt >= ttl) entry = await fetchKeys(svc, url);
  const hit = entry.keys.get(kid);
  if (hit !== undefined) return hit;
  // an unknown kid: the provider may have rotated; refetch once, never more often than the minimum gap
  if (now - entry.fetchedAt >= svc.settings.get('jwks_refetch_min_s')) {
    entry = await fetchKeys(svc, url);
    return entry.keys.get(kid) ?? null;
  }
  return null;
}
