// The website's view of the Stage 7 API. The Worker dispatches to the same handlers as the public JSON API.
import { ApiError } from '../../errors';
import type { Req } from '../../routes/guard';
import { seedPath } from './layout';

export type SeedStatus = 'pending' | 'active' | 'suspended' | 'withdrawn' | 'taken_down';

type Owner = { username: string; verified: boolean; created_at?: number };
type Health = 'ok' | 'failing' | 'warned' | 'unreachable';
export type SeedSummary = {
  seed: string;
  owner: Owner;
  latest: string | null;
  description: string | null;
  license: string | null;
  health: Health;
  short_name: string | null;
};

export type Catalog = { seeds: SeedSummary[]; next: string | null };

export type Tag = { tag: string; version: string; state: string; reason: string | null };
export type PageText = { source: string; markdown: string; truncated: boolean };

export type Version = {
  version: string;
  status?: 'pending' | 'listed' | 'rejected' | 'skipped_backfill';
  reason?: string | null;
  tag?: string;
  pre?: boolean;
  moved_at?: number | null;
  yanked: boolean;
  yank?: { kind: string; reason: string | null } | null;
  tag_moved?: boolean;
  published_at?: number;
  listed_at?: number;
  commit?: string;
  tree?: string;
  hash?: string;
  tomato_min?: string;
  targets?: string[] | null;
  modules?: string[];
  requires?: Record<string, string>;
  requires_test?: Record<string, string>;
  description?: string | null;
  license?: string | null;
  notes?: string | null;
  notes_source?: string | null;
  page_text?: PageText | null;
  index_serial?: number | null;
};

export type SeedDetail = {
  seed: string;
  status: SeedStatus;
  git?: string;
  read?: string;
  subdir?: string | null;
  first_listed_at?: number | null;
  last_poll_at?: number | null;
  last_ok_poll_at?: number | null;
  health?: Health;
  unreachable_since?: number | null;
  flags?: string[];
  tags?: Tag[];
  index_serial?: number | null;
  owner?: Owner;
  short_name?: string | null;
  description?: string | null;
  license?: string | null;
  latest?: string | null;
  latest_version?: Version | null;
  versions?: Version[];
  versions_next?: string | null;
  page_text?: PageText | null;
  dependents_count?: number;
  test_only_count?: number;
  notices?: { kind: string; status: 'sent' | 'suppressed' | 'digested'; last_sent_at: number }[];
  kind?: string;
};

export type Dependents = {
  seed: string;
  count: number;
  test_only_count: number;
  dependents: { seed: string; version: string; kind: 'seeds' | 'test' }[];
  next: string | null;
};

export type MySeeds = {
  username: string;
  cap: { limit: number; used: number };
  seeds: { seed: string; status: SeedStatus; flags: string[] }[];
  next: string | null;
};

export type ApiDispatch = (request: Request, page: Req) => Promise<Response>;

export function seedApiPath(seed: string): string {
  return '/api/v1' + seedPath(seed);
}

export function includedInIndex(seed: SeedDetail): boolean {
  return seed.status === 'active' && Number.isSafeInteger(seed.index_serial) && (seed.index_serial ?? 0) > 0;
}

export function withQuery(path: string, params: Record<string, string | null>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== null && value !== '') query.set(key, value);
  const search = query.toString();
  return search === '' ? path : `${path}?${search}`;
}

export function seedsApi(dispatch: ApiDispatch) {
  return async function api<T>(r: Req, path: string, write?: { method: 'POST' | 'PUT' | 'DELETE'; body?: Record<string, unknown> }): Promise<T> {
    const headers = new Headers();
    for (const key of ['cookie', 'origin', 'cf-connecting-ip']) {
      const value = r.request.headers.get(key);
      if (value !== null) headers.set(key, value);
    }
    const csrf = r.request.headers.get('x-csrf-token') ?? r.body.csrf;
    if (write !== undefined && typeof csrf === 'string') headers.set('x-csrf-token', csrf);
    if (write?.body !== undefined) headers.set('content-type', 'application/json');
    const request = new Request(new URL(path, r.url.origin), {
      method: write?.method ?? 'GET',
      headers,
      ...(write?.body === undefined ? {} : { body: JSON.stringify(write.body) }),
    });
    let response: Response;
    try {
      response = await dispatch(request, r);
    } catch (error) {
      // A router-level 404 means the API route is absent. Entity-level 404s are JSON responses.
      if (error instanceof ApiError && error.code === 'not_found') {
        throw new ApiError(503, 'service_unavailable', 'The registry is temporarily unavailable. Please try again later.');
      }
      throw error;
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ApiError(503, 'service_unavailable', 'The registry is temporarily unavailable. Please try again later.');
    }
    if (response.ok) return body as T;
    const error = body as { error?: string; message?: string } | null;
    const retry = response.headers.get('retry-after');
    throw new ApiError(
      response.status,
      error?.error ?? 'service_unavailable',
      error?.message ?? 'The registry could not complete this request.',
      {},
      retry === null ? {} : { 'retry-after': retry },
    );
  };
}
