// API tokens (architecture 10, design 1.3): `tsd_` + 32 random bytes in base32 + a checksum, shown ONCE, stored only as a SHA-256 hash. A token
// has scopes (`publish`, `yank`, `names`, `read-account`), an optional list of seeds it is limited to, an expiry, and a last-used time (a time only:
// no IP, no user agent). It may be revoked at any time. A token CANNOT make a token (the routes of /api/v1/tokens accept a session only).
// `Authorization: Bearer ...` is the only place a token is read from: never a query string, never a cookie.
import { ApiError } from '../errors';
import { auditStatement } from '../db/audit';
import { noticeStatements } from '../notices/notify';
import { isoDate } from './dates';
import { apiTokenPrefix, apiTokenWellFormed, credentialHash, newApiToken } from './credentials';
import type { SessionInfo } from './session';
import type { Svc } from './svc';
import { fullNameProblem, nameKey } from '../rules/names';

export const SCOPES = ['publish', 'yank', 'names', 'read-account'] as const;
export type Scope = (typeof SCOPES)[number];

export function isScope(s: unknown): s is Scope {
  return typeof s === 'string' && (SCOPES as readonly string[]).includes(s);
}

export type Principal =
  | { kind: 'session'; accountId: number; username: string; session: SessionInfo }
  | { kind: 'token'; accountId: number; username: string; tokenId: number; tokenHash: string; firstPublishedAt: number | null; scopes: readonly Scope[]; seeds: readonly string[] | null };

const unauthorized = (): ApiError => new ApiError(401, 'unauthorized', 'A valid token or sign-in is needed.', {}, { 'www-authenticate': 'Bearer' });

/**
 * The principal a bearer token stands for, or null when the request carries no `Authorization` header. A header that is present but not a good
 * token (wrong shape, bad checksum, unknown, expired, revoked, or of an account that is not active) is the SAME 401 whatever the reason.
 */
export async function authenticateBearer(svc: Svc, request: Request): Promise<Principal | null> {
  const header = request.headers.get('authorization');
  if (header === null) return null;
  const m = /^Bearer ([A-Za-z0-9_-]{20,128})$/.exec(header);
  if (m === null || !(await apiTokenWellFormed(m[1] as string))) throw unauthorized();
  const now = svc.now();
  const tokenHash = await credentialHash(m[1] as string);
  const row = await svc.db
    .prepare(
      `SELECT t.id AS id, t.account_id AS account_id, t.scopes AS scopes, t.seeds AS seeds, t.expires_at AS expires_at, t.revoked_at AS revoked_at, t.last_used_at AS last_used_at, t.first_published_at, a.username AS username, a.status AS status
         FROM api_tokens t JOIN accounts a ON a.id = t.account_id WHERE t.token_hash = ?`,
    )
    .bind(tokenHash)
    .first<{ id: number; account_id: number; scopes: string; seeds: string | null; expires_at: number | null; revoked_at: number | null; last_used_at: number | null; first_published_at: number | null; username: string; status: string }>();
  if (row === null || row.revoked_at !== null || (row.expires_at !== null && row.expires_at <= now) || row.status !== 'active') throw unauthorized();
  if (row.last_used_at === null || now - row.last_used_at >= svc.settings.get('token_touch_s')) {
    await svc.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?').bind(now, tokenHash).run();
  }
  const scopes = parseJsonList(row.scopes).filter(isScope);
  const seeds = row.seeds === null ? null : parseJsonList(row.seeds);
  return { kind: 'token', accountId: row.account_id, username: row.username, tokenId: row.id, tokenHash, firstPublishedAt: row.first_published_at, scopes, seeds };
}

function parseJsonList(text: string): string[] {
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** The scope check of every route a token may use. A session has every scope; a token has its own, and a seed limit narrows it to the seeds named. */
export function requireScope(p: Principal, scope: Scope, seed?: string): void {
  if (p.kind === 'session') return;
  if (!p.scopes.includes(scope)) throw new ApiError(403, 'forbidden', 'This token does not have the scope this needs.', { needs: scope });
  if (seed !== undefined && p.seeds !== null && !p.seeds.some((allowed) => scopedSeedKey(allowed) === scopedSeedKey(seed))) throw new ApiError(403, 'forbidden', 'This token is limited to other seeds.', { needs: scope });
}

function scopedSeedKey(seed: string): string {
  const [owner, name = ''] = seed.split('/');
  return `${owner}/${nameKey(name)}`;
}

export interface NewToken {
  label: string;
  scopes: readonly Scope[];
  seeds: readonly string[] | null;
  ttlDays: number | null;
}

export interface TokenInfo {
  id: string;
  prefix: string;
  label: string;
  scopes: Scope[];
  seeds: string[] | null;
  created_at: number;
  expires_at: number | null;
  last_used_at: number | null;
}

/** Checks a request's token fields against the settings and the account: scope words, the seeds' owner, the label, the life. */
export function validateNewToken(svc: Svc, username: string, body: Record<string, unknown>): NewToken {
  const bad = (field: string, message: string): ApiError => new ApiError(400, 'bad_request', message, { fields: [field] });
  const s = svc.settings;
  const label = body.label;
  if (typeof label !== 'string' || label.trim().length === 0 || label.length > s.get('token_label_max_chars')) throw bad('label', 'A label of a few characters is needed.');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(label)) throw bad('label', 'The label has a control character.');
  const scopes = body.scopes;
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > SCOPES.length || !scopes.every(isScope)) throw bad('scopes', 'Name at least one scope: publish, yank, names or read-account.');
  let seeds: string[] | null = null;
  if (body.seeds !== undefined && body.seeds !== null) {
    if (!Array.isArray(body.seeds) || body.seeds.length > s.get('token_seeds_max')) throw bad('seeds', 'seeds is a short list of owner/name.');
    seeds = [];
    for (const x of body.seeds) {
      if (typeof x !== 'string' || fullNameProblem(x) !== '' || x.split('/')[0] !== username) throw bad('seeds', 'A token can be limited only to seeds of your own account (owner/name).');
      seeds.push(x);
    }
  }
  let ttlDays: number | null = s.get('token_default_ttl_days');
  if (body.ttl_days !== undefined) {
    const t = body.ttl_days;
    if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > s.get('token_max_ttl_days')) throw bad('ttl_days', 'ttl_days is a whole number of days, at most the service\'s limit.');
    ttlDays = t;
  }
  return { label: label.trim(), scopes: [...new Set(scopes as Scope[])], seeds, ttlDays };
}

export interface CreatedToken {
  raw: string;
  info: TokenInfo;
  statements: D1PreparedStatement[];
}

/**
 * The raw token, its public description and the statements that store it: the hash row, the audit row and the safety notice `token_created`,
 * for ONE batch (the notice cannot be left out). `via` is `session` or `device`.
 */
export async function newTokenStatements(svc: Svc, accountId: number, spec: NewToken, via: 'session' | 'device'): Promise<CreatedToken> {
  const now = svc.now();
  const raw = await newApiToken(svc.deps.random);
  const tokenHash = await credentialHash(raw);
  const publicId = tokenHash.slice(0, 16);
  const expires = spec.ttlDays === null ? null : now + spec.ttlDays * 86_400;
  const prefix = apiTokenPrefix(raw);
  const notice = await noticeStatements(svc, {
    accountId,
    kind: 'token_created',
    subjectKey: publicId,
    stateKey: 'created',
    fields: {
      label: spec.label,
      scopes: spec.scopes.join(', '),
      expires: expires === null ? 'never' : isoDate(expires),
      date: isoDate(now),
      signin_url: `${svc.settings.get('site_origin')}/signin`,
    },
  });
  const statements = [
    svc.db
      .prepare('INSERT INTO api_tokens (account_id, token_hash, prefix, label, scopes, seeds, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(accountId, tokenHash, prefix, spec.label, JSON.stringify(spec.scopes), spec.seeds === null ? null : JSON.stringify(spec.seeds), expires, now),
    auditStatement(svc.db, { at: now, actorKind: 'account', actorId: accountId, action: 'token.created', target: `account:${accountId}`, detail: { via, id: publicId, scopes: [...spec.scopes] } }),
    ...notice.statements,
  ];
  return { raw, info: { id: publicId, prefix, label: spec.label, scopes: [...spec.scopes], seeds: spec.seeds === null ? null : [...spec.seeds], created_at: now, expires_at: expires, last_used_at: null }, statements };
}

/** The tokens of an account for the list: never the token, no IP, no user agent. The public id is derived from the stored hash. */
export async function listTokens(svc: Svc, accountId: number): Promise<TokenInfo[]> {
  const rows = await svc.db
    .prepare('SELECT token_hash, prefix, label, scopes, seeds, created_at, expires_at, last_used_at FROM api_tokens WHERE account_id = ? ORDER BY id LIMIT ?')
    .bind(accountId, svc.settings.get('page_size_max'))
    .all<{ token_hash: string; prefix: string; label: string | null; scopes: string; seeds: string | null; created_at: number; expires_at: number | null; last_used_at: number | null }>();
  return rows.results.map((r) => ({
    id: r.token_hash.slice(0, 16),
    prefix: r.prefix,
    label: r.label ?? '',
    scopes: parseJsonList(r.scopes).filter(isScope),
    seeds: r.seeds === null ? null : parseJsonList(r.seeds),
    created_at: r.created_at,
    expires_at: r.expires_at,
    last_used_at: r.last_used_at,
  }));
}

/** Revokes a token: the row is DELETED (the audit row keeps the fact), so a revoked token is simply unknown and frees its place under `tokens_per_account`. */
export async function revokeToken(svc: Svc, accountId: number, publicId: string): Promise<boolean> {
  if (!/^[0-9a-f]{16}$/.test(publicId)) return false;
  const now = svc.now();
  const res = await svc.db.prepare('DELETE FROM api_tokens WHERE account_id = ? AND substr(token_hash, 1, 16) = ?').bind(accountId, publicId).run();
  if ((res.meta.changes ?? 0) === 0) return false;
  await auditStatement(svc.db, { at: now, actorKind: 'account', actorId: accountId, action: 'token.revoked', target: `account:${accountId}`, detail: { id: publicId } }).run();
  return true;
}
