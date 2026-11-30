// Calls to a sign-in provider (architecture 10.2): everything goes through `deps.providerHttp`, with a wall-time limit and a limit on the size of the
// answer, counted while it is read (`provider_fetch_timeout_ms`, `provider_response_max_bytes`). An answer that is too large, not JSON when JSON
// was expected, or a network failure is `provider_unavailable`: nothing the provider says is ever quoted in an error or a log.
import { fromUtf8 } from '../../crypto/bytes';
import type { Svc } from '../svc';
import { ProviderError } from './types';

export interface ProviderResponse {
  status: number;
  text: string;
}

async function readCapped(res: Response, max: number): Promise<string> {
  const body = res.body;
  if (body === null) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw new ProviderError('provider_unavailable', 'response_too_large');
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    all.set(c, o);
    o += c.length;
  }
  try {
    return fromUtf8(all);
  } catch {
    throw new ProviderError('provider_unavailable', 'not_text');
  }
}

export async function providerCall(svc: Svc, url: string, init: RequestInit): Promise<ProviderResponse> {
  const s = svc.settings;
  try {
    const res = await svc.deps.providerHttp(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(s.get('provider_fetch_timeout_ms')) });
    return { status: res.status, text: await readCapped(res, s.get('provider_response_max_bytes')) };
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError('provider_unavailable', 'network');
  }
}

export function parseJsonObject(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) return v as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new ProviderError('provider_unavailable', 'not_json');
}

export function formBody(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}
