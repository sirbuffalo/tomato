import { workChallenge } from '../abuse/human';
import { unavailable } from '../auth/svc';
import { utf8 } from '../crypto/bytes';
import { apiError } from '../error-codes';
import { json } from '../errors';
import { dirtyStatement, requestGenerate } from '../poll/generate';
import { nameKey, registrySeedNameProblem, reservedModules, skeleton } from '../rules';
import type { HumanPurpose } from '../seams/human';
import type { Req } from './guard';
import { changedNothing, commit, cursor, fields, fullName, nextCursor, optional, pageSize, principal, randomId, mutationApplied, required, versionOf } from './registry-input';
import { lookupSeed } from './registry-read';
import { capOf, redactAddresses, requireHuman, requireWritable } from './registry-seeds';

const DAY = 86_400;
const PUBLIC_ID = /^[A-Za-z0-9_-]{22}$/;
const HUMAN_PURPOSES: readonly HumanPurpose[] = ['signup', 'login_link', 'list_seed', 'verify_request', 'report'];
const EVIDENCE_KINDS = ['profile', 'domain', 'email', 'call', 'id_offered'];

export async function challenge(r: Req): Promise<Response> {
  const purpose = HUMAN_PURPOSES.find((p) => p === r.url.searchParams.get('purpose'));
  if (purpose === undefined) throw apiError('bad_request', 'Choose a supported challenge purpose.', { fields: ['purpose'] });
  const offer = workChallenge(r.svc.env, r.svc.settings, r.svc.deps, purpose);
  if (offer === null) throw unavailable();
  return json(await offer);
}

function allSeedsAccount(r: Req) {
  const p = principal(r, 'read-account');
  if (p.kind === 'token' && p.seeds !== null) throw apiError('forbidden', 'This needs a token that covers the whole account.');
  return p;
}

export async function me(r: Req): Promise<Response> {
  const p = allSeedsAccount(r);
  const after = cursor(r);
  const limit = pageSize(r);
  const [cap, rows] = await Promise.all([
    capOf(r, p.accountId),
    r.svc.db.prepare(`SELECT ?1 || '/' || s.name AS seed, s.status, s.flags,
      (SELECT COUNT(*) FROM versions WHERE seed_id = s.id) AS versions
      FROM seeds s WHERE s.owner_id = ?2 AND ?1 || '/' || s.name > ?3 ORDER BY seed LIMIT ?4`)
      .bind(p.username, p.accountId, after, limit + 1).all<{ seed: string; status: string; versions: number; flags: string }>(),
  ]);
  const seeds = rows.results.slice(0, limit).map((s) => ({ ...s, flags: JSON.parse(s.flags) }));
  return json({ username: p.username, verified: cap.verified, status: cap.status, cap: { limit: cap.limit, used: cap.used },
    seeds, next: rows.results.length > limit ? nextCursor(seeds[limit - 1]!.seed) : null });
}

function verificationLinks(r: Req, values: unknown): string | null {
  if (values === undefined) return null;
  if (!Array.isArray(values) || !values.every((link: unknown) => {
    if (typeof link !== 'string') return false;
    try {
      const url = new URL(link);
      return url.protocol === 'https:' && url.username === '' && url.password === '';
    } catch {
      return false;
    }
  })) throw apiError('bad_request', 'Verification links must be HTTPS links.', { fields: ['links'] });
  const links = JSON.stringify(values);
  if (utf8(links).length > r.svc.settings.get('verification_links_max_bytes')) {
    throw apiError('body_too_large', 'The verification links exceed their size limit.', { fields: ['links'] });
  }
  return links;
}

export function verificationEvidence(r: Req, kinds: unknown, text: unknown, urls: unknown) {
  if (!Array.isArray(kinds) || kinds.length === 0 || kinds.length > EVIDENCE_KINDS.length ||
      !kinds.every((kind: unknown) => typeof kind === 'string' && EVIDENCE_KINDS.includes(kind)) ||
      new Set(kinds).size !== kinds.length) throw apiError('bad_request', 'Choose at least one kind of evidence.', { fields: ['kinds'] });
  return { kinds, evidence: optional(text, 'text', r.svc.settings.get('verification_text_max_bytes'), true),
    links: verificationLinks(r, urls) };
}

export async function verification(r: Req): Promise<Response> {
  fields(r, 'kinds', 'text', 'links', 'csrf', 'cf-turnstile-response');
  const p = allSeedsAccount(r);
  const { kinds, evidence, links } = verificationEvidence(r, r.body.kinds, r.body.text, r.body.links);
  await requireWritable(r);
  await requireHuman(r, 'verify_request');
  const id = randomId(r);
  const domain = kinds.includes('domain') ? randomId(r) : null;
  return commit(r, { id, status: 'open', ...(domain === null ? {} : { domain_challenge: domain }) }, 202, [
    r.svc.db.prepare(`INSERT INTO verification_requests (account_id, evidence_kinds, evidence_text, links, created_at, public_id, domain_challenge)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(p.accountId, JSON.stringify(kinds), evidence, links, r.svc.now(), id, domain),
  ]);
}

export async function report(r: Req): Promise<Response> {
  fields(r, 'seed', 'version', 'kind', 'text', 'contact', 'cf-turnstile-response', 'csrf');
  const { db, settings } = r.svc;
  const seed = await lookupSeed(r, required(r.body.seed, 'seed'));
  if (seed.status === 'withdrawn') throw apiError('not_found');
  const version = r.body.version === undefined ? null : versionOf(required(r.body.version, 'version'));
  if (version !== null && !(await db.prepare('SELECT 1 FROM versions WHERE seed_id = ? AND version = ?').bind(seed.id, version).first())) throw apiError('not_found');
  const kind = required(r.body.kind, 'kind');
  if (!['malware', 'secret', 'lookalike', 'legal', 'other'].includes(kind)) throw apiError('bad_request', 'Choose a report kind.', { fields: ['kind'] });
  const raw = required(r.body.text, 'text');
  const text = redactAddresses(raw);
  const max = settings.get('report_text_max_bytes');
  if (utf8(raw).length > max || utf8(text).length > max) throw apiError('body_too_large', 'The report exceeds its size limit.', { fields: ['text'] });
  const contact = optional(r.body.contact, 'contact', settings.get('report_contact_max_chars'));
  await requireWritable(r);
  await requireHuman(r, 'report');
  const id = randomId(r);
  return commit(r, { id, status: 'open' }, 202, [
    db.prepare('INSERT INTO reports (seed_id, version, kind, text, contact, ip_hmac, created_at, public_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(seed.id, version, kind, text, contact, r.ipKey, r.svc.now(), id),
  ]);
}

const nameScope = (r: Req) => principal(r, 'names');

export async function requestName(r: Req): Promise<Response> {
  fields(r, 'seed', 'name', 'csrf');
  const p = nameScope(r);
  const seed = await lookupSeed(r, required(r.body.seed, 'seed'));
  principal(r, 'names', `${seed.owner}/${seed.name}`);
  if (p.accountId !== seed.owner_id) throw apiError('forbidden');
  if (seed.status !== 'active' || !(await r.svc.db.prepare(
    "SELECT 1 FROM log_entries l JOIN index_state i ON i.id = 1 AND l.idx < i.log_size WHERE l.seed_id = ? AND l.kind = 'version' LIMIT 1",
  ).bind(seed.id).first())) throw apiError('not_found', 'The seed must be listed in the index before it can request a short name.');
  const name = required(r.body.name, 'name');
  const key = nameKey(name);
  const sk = skeleton(key);
  const reason = registrySeedNameProblem(name);
  if (reason !== '' || key !== seed.name_key || reservedModules().some((v) => skeleton(v) === sk)) {
    throw apiError('invalid_name', 'The short name must be the seed’s own name and may not be reserved.');
  }
  const { db, settings } = r.svc;
  await requireWritable(r);
  const reserved = await db.prepare('SELECT word FROM reserved_words LIMIT ?').bind(settings.get('reserved_words_max')).all<{ word: string }>();
  if (reserved.results.some(({ word }) => skeleton(nameKey(word)) === sk)) throw apiError('invalid_name', 'The short name is reserved.');
  const now = r.svc.now();
  const heldAfter = now - settings.get('short_name_hold_days') * DAY;
  const id = randomId(r);
  const full = `${seed.owner}/${seed.name}`;
  try {
    return await commit(r, { id, seed: full, name: seed.name, status: 'open' }, 202, [
      db.prepare(`INSERT INTO short_name_requests (seed_id, name, requested_by, created_at, public_id, skeleton)
        SELECT ?1, ?2, ?3, ?4, ?5, ?6
        WHERE NOT EXISTS (SELECT 1 FROM short_name_requests WHERE status = 'open' AND (seed_id = ?1 OR skeleton = ?6 OR replace(name, '-', '_') = ?7))
          AND NOT EXISTS (SELECT 1 FROM short_names WHERE (status = 'active' OR released_at > ?8)
           AND (seed_id = ?1 OR skeleton = ?6 OR name_key = ?7))`).bind(seed.id, seed.name, p.accountId, now, id, sk, key, heldAfter),
      mutationApplied(db),
    ]);
  } catch (e) {
    if (changedNothing(e)) throw apiError('name_taken');
    throw e;
  }
}

interface NameRequest {
  id: string;
  seed: string;
  name: string;
  status: string;
  reason: string | null;
  grant_status: string | null;
}

export async function names(r: Req): Promise<Response> {
  const p = nameScope(r);
  const rows = await r.svc.db.prepare(`SELECT n.public_id AS id, ?1 || '/' || s.name AS seed, n.name, n.status, n.reason, g.status AS grant_status
    FROM short_name_requests n JOIN seeds s ON s.id = n.seed_id
    LEFT JOIN short_names g ON g.seed_id = s.id AND g.name_key = replace(n.name, '-', '_')
    WHERE n.requested_by = ?2 AND n.public_id IS NOT NULL ORDER BY n.id DESC LIMIT ?3`)
    .bind(p.username, p.accountId, r.svc.settings.get('short_name_requests_per_account_max')).all<NameRequest>();
  const allowed = p.kind === 'token' && p.seeds !== null ? new Set(p.seeds.map((n) => fullName(n).key)) : null;
  return json({ names: rows.results.filter((n) => allowed === null || allowed.has(fullName(n.seed).key)).map(({ grant_status, ...n }) => ({
    ...n, status: n.status === 'approved' ? grant_status === 'active' ? 'granted' : 'released' : n.status === 'refused' ? 'declined' : n.status === 'withdrawn' ? 'released' : 'open',
  })) });
}

export async function releaseName(r: Req): Promise<Response> {
  fields(r, 'csrf');
  const p = nameScope(r);
  const id = r.url.searchParams.get('id') ?? '';
  if (!PUBLIC_ID.test(id)) throw apiError('bad_request', 'A short-name request ID is needed.', { fields: ['id'] });
  const { db, deps } = r.svc;
  const req = await db.prepare(`SELECT n.id, n.seed_id, n.name, n.status, s.name AS seed_name
    FROM short_name_requests n JOIN seeds s ON s.id = n.seed_id WHERE n.public_id = ? AND n.requested_by = ? AND s.owner_id = ?`)
    .bind(id, p.accountId, p.accountId).first<{ id: number; seed_id: number; name: string; status: string; seed_name: string }>();
  if (req === null) throw apiError('not_found');
  principal(r, 'names', `${p.username}/${req.seed_name}`);
  const now = r.svc.now();
  const releasing = req.status === 'approved';
  const update = releasing
    ? db.prepare("UPDATE short_names SET status = 'released', released_at = ? WHERE seed_id = ? AND name_key = ? AND status = 'active'").bind(now, req.seed_id, nameKey(req.name))
    : db.prepare("UPDATE short_name_requests SET status = 'withdrawn', decided_at = ? WHERE id = ? AND status = 'open'").bind(now, req.id);
  try {
    const res = await commit(r, { id, status: 'released' }, 200, [update, mutationApplied(db), ...(releasing ? [dirtyStatement(db)] : [])]);
    if (releasing) r.executionContext.waitUntil(requestGenerate(deps, db).catch((error: unknown) => deps.log.log('warn', 'registry.short_name_generate', { error })));
    return res;
  } catch (e) {
    if (changedNothing(e)) throw apiError('not_found');
    throw e;
  }
}
