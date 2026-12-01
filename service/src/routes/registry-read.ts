import { requestIpKey, type Req } from './guard';
import { apiError } from '../error-codes';
import { json } from '../errors';
import { viewTrigger } from '../poll/triggers';
import { cursor, fullName, nextCursor, pageSize, versionOf } from './registry-input';

export interface Seed {
  id: number;
  name: string;
  name_key: string;
  owner_id: number;
  owner: string;
  verified_at: number | null;
  owner_created_at: number;
  git_url: string;
  read_url: string;
  subdir: string;
  status: string;
  first_listed_at: number | null;
  last_poll_at: number | null;
  last_ok_poll_at: number | null;
  last_new_version_at: number | null;
  health: string;
  unreachable_since: number | null;
  flags: string;
  lease_until: number;
  short_name: string | null;
}

export async function lookupSeed(r: Req, full: string): Promise<Seed> {
  const { owner, key } = fullName(full);
  const row = await r.svc.db.prepare(
    `SELECT s.*, a.username AS owner, a.verified_at, a.created_at AS owner_created_at,
     (SELECT name FROM short_names WHERE seed_id = s.id AND status = 'active' ORDER BY id LIMIT 1) AS short_name
     FROM seeds s JOIN accounts a ON a.id = s.owner_id WHERE a.username = ? AND s.name_key = ?`,
  ).bind(owner, key).first<Seed>();
  if (row === null) throw apiError('not_found');
  return row;
}

function full(s: Seed): string {
  return `${s.owner}/${s.name}`;
}

function ownerView(r: Req, s: Seed): boolean {
  if (r.principal?.kind === 'token') {
    const p = r.principal;
    return p.accountId === s.owner_id &&
      (p.scopes.includes('publish') || p.scopes.includes('read-account')) &&
      (p.seeds === null || p.seeds.some((value) => fullName(value).owner === s.owner && fullName(value).key === s.name_key));
  }
  // Only named credential reads see private tag diagnostics and notice history.
  return r.session?.accountId === s.owner_id;
}

function readResponse(r: Req, body: Record<string, unknown>, privateData = false): Response {
  return json(body, 200, {
    'cache-control': (privateData || r.session !== null || r.principal !== null) ? 'private, no-store' : `public, max-age=${r.svc.settings.get('seed_status_cache_s')}`,
    vary: 'Cookie, Authorization',
  });
}

function view(r: Req, seed: Seed): void {
  if (r.request.method !== 'GET' || seed.status !== 'active') return;
  // IP HMAC calculation is part of the background work as well.
  r.executionContext.waitUntil((async () => {
    const ipKey = await requestIpKey(r.svc.env, r.request, r.svc.now(), r.svc.settings);
    if (ipKey === null) return;
    const pending: Promise<unknown>[] = [];
    viewTrigger(r.svc.deps, r.svc.db, { waitUntil: (p) => pending.push(p) }, { seedId: seed.id, method: r.request.method, ipKey });
    await Promise.all(pending);
  })().catch((error: unknown) => r.svc.deps.log.log('warn', 'registry.view_trigger', { error })));
}

interface VersionRow {
  version: string;
  tag: string;
  is_pre: number;
  commit_oid: string;
  tree_oid: string;
  content_hash: string | null;
  published_at: number;
  listed_at: number;
  tomato_min: string;
  modules: string;
  requires: string;
  requires_test: string | null;
  description: string | null;
  license: string | null;
  targets: string | null;
  notes: string | null;
  notes_source: string | null;
  moved_seen_at: number | null;
  yank_kind: string | null;
  yank_reason: string | null;
  yank_by: string | null;
  index_serial: number | null;
  doc_source: string | null;
  doc_size: number | null;
  doc_hash: string | null;
  doc_truncated: number | null;
  rank: string;
}

function versionSummary(v: VersionRow) {
  return {
    version: v.version, tag: v.tag, pre: v.is_pre === 1, published_at: v.published_at, listed_at: v.listed_at,
    commit: v.commit_oid, tree: v.tree_oid, ...(v.content_hash === null ? {} : { hash: v.content_hash }),
    yanked: v.yank_kind !== null, yank: v.yank_kind === null ? null : { kind: v.yank_kind, reason: v.yank_reason, by: v.yank_by },
    tag_moved: v.moved_seen_at !== null, moved_at: v.moved_seen_at,
    index_serial: v.index_serial,
  };
}

async function pageText(r: Req, v: VersionRow) {
  if (v.doc_hash === null || v.doc_source === null) return null;
  const object = await r.svc.env.INDEX.get(`pagetext/${v.doc_hash}.md`);
  if (object === null || object.size !== v.doc_size) throw apiError('service_unavailable', 'The stored seed page is temporarily unavailable.');
  return { markdown: await object.text(), source: v.doc_source, truncated: v.doc_truncated === 1 };
}

async function versionDetails(r: Req, v: VersionRow) {
  return {
    ...versionSummary(v), description: v.description, license: v.license, notes: v.notes, notes_source: v.notes_source,
    tomato_min: v.tomato_min, modules: JSON.parse(v.modules), targets: JSON.parse(v.targets ?? 'null'),
    requires: JSON.parse(v.requires), requires_test: JSON.parse(v.requires_test ?? '{}'),
    page_text: await pageText(r, v),
  };
}

export async function versionStatus(r: Req, seed: Seed, version: string, discloseReason: boolean, details = true) {
  const db = r.svc.db;
  const query = details
    ? db.prepare('SELECT * FROM registry_api_versions WHERE seed_id = ? AND version = ?')
    : db.prepare('SELECT version, tag, yank_kind, index_serial FROM registry_api_versions WHERE seed_id = ? AND version = ?');
  const v = await query.bind(seed.id, version).first<VersionRow>();
  if (v !== null) return { seed: full(seed), status: 'listed', reason: null, ...(details ? await versionDetails(r, v) : { version: v.version, tag: v.tag, yanked: v.yank_kind !== null, index_serial: v.index_serial }) };
  const tag = await r.svc.db.prepare(
    `SELECT tag, state, reason FROM tags WHERE seed_id = ? AND version = ?
     ORDER BY CASE state WHEN 'verifying' THEN 0 WHEN 'seen' THEN 1 WHEN 'retry' THEN 2 WHEN 'skipped_backfill' THEN 3 ELSE 4 END, id LIMIT 1`,
  ).bind(seed.id, version).first<{ tag: string; state: string; reason: string | null }>();
  if (tag === null && !['active', 'pending'].includes(seed.status)) throw apiError('not_found');
  const status = tag?.state === 'skipped_backfill' ? 'skipped_backfill' :
    tag?.state === 'rejected' || tag?.state === 'conflict' ? 'rejected' : 'pending';
  return { seed: full(seed), version, status, tag: tag?.tag ?? null, reason: discloseReason ? tag?.reason ?? null : null, yanked: false, index_serial: null };
}

async function tombstone(r: Req, s: Seed) {
  const row = await r.svc.db.prepare("SELECT leaf FROM log_entries WHERE seed_id = ? AND kind = 'takedown' ORDER BY idx DESC LIMIT 1")
    .bind(s.id).first<{ leaf: string }>();
  const kind = row?.leaf.trim().split(' ')[3] ?? null;
  return { seed: full(s), status: 'taken_down', kind };
}

function routeName(r: Req): string {
  return `${r.params.owner}/${r.params.name}`;
}

function assertVisible(s: Seed, own: boolean): void {
  if (!own && s.status === 'withdrawn') throw apiError('not_found');
}

export async function seedVersion(r: Req): Promise<Response> {
  const seed = await lookupSeed(r, routeName(r));
  const own = ownerView(r, seed);
  assertVisible(seed, own);
  const version = versionOf(r.params.version ?? '');
  if (seed.status === 'taken_down') return readResponse(r, await tombstone(r, seed));
  view(r, seed);
  return readResponse(r, await versionStatus(r, seed, version, own), own);
}

function dependencyKey(seed: Seed): string {
  return `${seed.owner}/${seed.name_key}`;
}

async function dependentCounts(r: Req, seed: Seed) {
  const counts = await r.svc.db.prepare(
    `SELECT COALESCE(SUM(kind = 'seeds'), 0) AS count, COALESCE(SUM(kind = 'test'), 0) AS test_only_count FROM registry_dependents WHERE dep_key = ?`,
  ).bind(dependencyKey(seed)).first<{ count: number; test_only_count: number }>();
  return counts ?? { count: 0, test_only_count: 0 };
}

export async function seedDependents(r: Req): Promise<Response> {
  const seed = await lookupSeed(r, routeName(r));
  if (seed.status !== 'active') throw apiError('not_found');
  const after = cursor(r);
  const limit = pageSize(r);
  const [counts, rows] = await Promise.all([
    dependentCounts(r, seed),
    r.svc.db.prepare(`SELECT seed, version, kind FROM registry_dependents WHERE dep_key = ?1 AND seed > ?2 ORDER BY seed LIMIT ?3`)
      .bind(dependencyKey(seed), after, limit + 1).all<{ seed: string; version: string; kind: string }>(),
  ]);
  const dependents = rows.results.slice(0, limit);
  return readResponse(r, { seed: full(seed), ...counts, dependents, next: rows.results.length > limit ? nextCursor(dependents[limit - 1]!.seed) : null });
}

export async function seedDetail(r: Req): Promise<Response> {
  const seed = await lookupSeed(r, routeName(r));
  const own = ownerView(r, seed);
  assertVisible(seed, own);
  if (seed.status === 'taken_down') return readResponse(r, await tombstone(r, seed));
  view(r, seed);
  const db = r.svc.db;
  const size = pageSize(r);
  const after = r.url.searchParams.get('versions_after');
  const rank = after === null ? null : await db.prepare('SELECT rank FROM registry_version_order WHERE seed_id = ? AND version = ?')
    .bind(seed.id, versionOf(after)).first<{ rank: string }>();
  if (after !== null && rank === null) throw apiError('bad_request', 'The versions cursor is invalid.');
  const [latest, versions, tags, counts, notices, published] = await Promise.all([
    db.prepare(`SELECT v.* FROM registry_published_version_order p JOIN registry_api_versions v ON v.id = p.id
      WHERE p.seed_id = ? ORDER BY p.rank DESC LIMIT 1`).bind(seed.id).first<VersionRow>(),
    db.prepare(`SELECT version, tag, is_pre, published_at, listed_at, commit_oid, tree_oid, content_hash,
                 yank_kind, yank_reason, yank_by, moved_seen_at, index_serial
                 FROM registry_api_versions WHERE seed_id = ?1 AND (?2 IS NULL OR rank < ?2) ORDER BY rank DESC LIMIT ?3`).bind(seed.id, rank?.rank ?? null, size + 1).all<VersionRow>(),
    db.prepare(`SELECT tag, version, state, CASE WHEN ?2 THEN reason ELSE NULL END AS reason, moved_seen_at, gone_at
                 FROM tags WHERE seed_id = ?1 AND (?2 OR state = 'recorded') ORDER BY id LIMIT ?3`).bind(seed.id, own ? 1 : 0, r.svc.settings.get('tag_rows_per_seed_max')).all(),
    dependentCounts(r, seed),
    own ? db.prepare(`SELECT kind, status, last_sent_at FROM notices WHERE account_id = ?1 AND (subject_key = ?2 OR instr(subject_key, ?2 || ' ') = 1 OR instr(subject_key, ?2 || '@') = 1)
                     ORDER BY last_sent_at DESC LIMIT ?3`).bind(seed.owner_id, full(seed), size).all() : null,
    db.prepare(`SELECT i.serial FROM index_state i WHERE i.id = 1 AND EXISTS (
      SELECT 1 FROM log_entries l WHERE l.seed_id = ? AND l.kind = 'version' AND l.idx < i.log_size
    )`).bind(seed.id).first<{ serial: number }>(),
  ]);
  const newest = latest === null ? null : await versionDetails(r, { ...latest, yank_kind: null, yank_reason: null, yank_by: null });
  return readResponse(r, {
    seed: full(seed), status: seed.status, git: seed.git_url, read: seed.read_url, subdir: seed.subdir || null,
    first_listed_at: seed.first_listed_at, last_poll_at: own ? seed.last_poll_at : seed.last_ok_poll_at,
    last_ok_poll_at: seed.last_ok_poll_at, last_release_at: seed.last_new_version_at,
    health: !own && ['failing', 'warned'].includes(seed.health) ? 'ok' : seed.health,
    unreachable_since: seed.unreachable_since, refreshing: seed.lease_until > r.svc.now(),
    flags: own ? JSON.parse(seed.flags) : seed.health === 'unreachable' ? ['unreachable'] : [],
    owner: { username: seed.owner, verified: seed.verified_at !== null, created_at: seed.owner_created_at },
    short_name: seed.short_name, latest: latest?.version ?? null, latest_version: newest, description: latest?.description ?? null, license: latest?.license ?? null,
    install: `tomato seed add ${full(seed)}`, page_text: newest?.page_text ?? null,
    versions: versions.results.slice(0, size).map(versionSummary), versions_next: versions.results.length > size ? versions.results[size - 1]!.version : null,
    tags: tags.results, index_serial: published?.serial ?? null, dependents_count: counts.count, test_only_count: counts.test_only_count,
    ...(notices === null ? {} : { notices: notices.results }),
  }, own);
}

export async function catalog(r: Req): Promise<Response> {
  const limit = pageSize(r);
  const after = cursor(r);
  const lower = after === '' ? { owner: '', key: '' } : fullName(after);
  const q = (r.url.searchParams.get('q') ?? '').trim().toLowerCase();
  if (q.length > 97) throw apiError('bad_request', 'The search term is too long.', { fields: ['q'] });
  const rows = await r.svc.db.prepare(
    `SELECT a.username || '/' || s.name AS seed, a.username, a.verified_at, v.version AS latest, v.description, v.license,
      CASE WHEN s.health = 'unreachable' THEN 'unreachable' ELSE 'ok' END AS health,
      (SELECT name FROM short_names WHERE seed_id = s.id AND status = 'active' ORDER BY id LIMIT 1) AS short_name
    FROM seeds s JOIN accounts a ON a.id = s.owner_id JOIN versions v ON v.id = (
      SELECT e.id FROM registry_published_version_order e WHERE e.seed_id = s.id ORDER BY e.rank DESC LIMIT 1
    )
    WHERE s.status = 'active' AND (a.username, s.name_key) > (?1, ?2) AND (?3 = '' OR instr(a.username || '/' || s.name, ?3) > 0)
    ORDER BY a.username, s.name_key LIMIT ?4`,
  ).bind(lower.owner, lower.key, q, limit + 1).all<{ seed: string; username: string; verified_at: number | null; latest: string; description: string | null; license: string | null; health: string; short_name: string | null }>();
  const seeds = rows.results.slice(0, limit).map(({ username, verified_at, ...record }) => ({ ...record, owner: { username, verified: verified_at !== null } }));
  return readResponse(r, { seeds, next: rows.results.length > limit ? nextCursor(seeds[limit - 1]!.seed) : null });
}
