import { clientIp, limitOrThrow } from '../abuse/rate';
import { unavailable } from '../auth/svc';
import { auditStatement } from '../db/audit';
import { YANK_KIND } from '../db/enums';
import { environmentName } from '../env';
import { apiError, limitCodeFromError } from '../error-codes';
import { json } from '../errors';
import { checkReadUrl } from '../git/url';
import { kickMail } from '../mail/outbox';
import { noticeStatements } from '../notices/notify';
import { backoffStatement, hostBackoffs, takeHostTokens } from '../poll/hosts';
import { dirtyStatement, requestGenerate } from '../poll/generate';
import { readOnlyNow, dateOf } from '../poll/poll';
import { ask, requestPoll } from '../poll/triggers';
import { nameKey, registrySeedNameProblem } from '../rules';
import type { HumanPurpose } from '../seams/human';
import { logStatements } from '../translog/append';
import type { Req } from './guard';
import { changedNothing, commit, fields, fullName, optional, principal, randomId, mutationApplied, required, retrySoon, versionOf } from './registry-input';
import { lookupSeed, versionStatus, type Seed } from './registry-read';

const DAY = 86_400;
const writeFields = ['cf-turnstile-response', 'csrf'];

export async function requireHuman(r: Req, purpose: HumanPurpose): Promise<void> {
  const accountId = r.principal?.accountId;
  const ip = r.request.headers.get('cf-connecting-ip') ?? clientIp(r.request);
  const response = await r.svc.deps.human.requireHuman(r.replay(), purpose, { ip, ...(accountId === undefined ? {} : { accountId }) });
  if (response.ok) return;
  if (response.reason === 'unavailable') throw apiError('human_check_unavailable', 'Human verification is temporarily unavailable. Try again.');
  throw apiError('human_check_failed', 'Human verification failed. Retry with a fresh challenge.', { reason: response.reason });
}

export async function requireWritable(r: Req): Promise<void> {
  if (await readOnlyNow(r.svc.db, r.svc.settings)) throw apiError('read_only');
}

function source(r: Req, fallbackSubdir = '') {
  const { env, settings } = r.svc;
  const policy = { allowLoopbackHttp: ['test', 'development'].includes(environmentName(env)), maxChars: settings.get('git_url_max_chars') };
  const git = required(r.body.git, 'git');
  const read = r.body.read === undefined ? git : required(r.body.read, 'read');
  const checkedRead = checkReadUrl(read, policy);
  if (!checkedRead.ok) throw apiError('bad_git_url', 'Use a public HTTPS Git read URL.', { reason: checkedRead.problem });
  const checkedGit = checkReadUrl(git, policy);
  // SSH is only a client pointer. Only the separately validated HTTPS read URL reaches the reader.
  const ssh = r.body.read !== undefined && git.length <= policy.maxChars &&
    /^ssh:\/\/(?:[A-Za-z0-9_-]+@)?([A-Za-z0-9.-]+)(?::([1-9][0-9]{0,4}))?\/[A-Za-z0-9._~%+/-]+$/.exec(git);
  if (checkedGit.ok && checkedGit.text !== checkedRead.text) {
    throw apiError('bad_git_url', 'The HTTPS Git and read URLs must name the same repository.', { reason: 'different_read_url' });
  }
  const acceptableSsh = ssh && Number(ssh[2] ?? 22) <= 65535 && checkReadUrl(`https://${ssh[1]}/`, policy).ok;
  if (!checkedGit.ok && !acceptableSsh) throw apiError('bad_git_url', 'Use a public HTTPS Git URL, or a public SSH pointer with an HTTPS read URL.', { reason: checkedGit.problem });
  const subdir = r.body.subdir === undefined ? fallbackSubdir : r.body.subdir;
  if (typeof subdir !== 'string' || subdir.length > settings.get('subdir_max_chars') ||
      (subdir !== '' && subdir.split('/').some((part) => part === '' || /^\.{1,2}$|^\.git$/i.test(part) || !/^[^\\\u0000-\u001f\u007f]+$/.test(part)))) {
    throw apiError('bad_request', 'Use a path relative to the repository root.', { fields: ['subdir'] });
  }
  return { git: checkedGit.ok ? checkedGit.text : git, read: checkedRead.text, subdir, host: checkedRead.url.hostname };
}

export async function capOf(r: Req, accountId: number) {
  const account = await r.svc.db.prepare(
    `SELECT a.status, a.verified_at, a.package_cap_override, a.email_verified_at,
     (SELECT COUNT(*) FROM seeds WHERE owner_id = a.id AND status IN ('pending', 'active', 'suspended')) AS used
     FROM accounts a WHERE a.id = ?`,
  ).bind(accountId).first<{ status: string; verified_at: number | null; package_cap_override: number | null; email_verified_at: number | null; used: number }>();
  if (account === null) throw apiError('unauthorized');
  const verified = account.verified_at !== null;
  return { limit: account.package_cap_override ?? r.svc.settings.get(verified ? 'verified_cap' : 'package_cap'), used: account.used, verified, status: account.status, emailVerified: account.email_verified_at !== null };
}

async function capError(r: Req, accountId: number) {
  const { limit, used, verified } = await capOf(r, accountId);
  const url = `${r.svc.settings.get('site_origin')}/account/verify`;
  return apiError('package_cap_reached',
    `You have ${used} seeds, the most ${verified ? 'this' : 'an unverified'} account may list. To list more, ask a person to verify the account: tomato seed verify-request, or ${url}.`,
    { cap: limit, used, verify_url: url },
  );
}

function later(r: Req, event: string, work: Promise<unknown>): void {
  r.executionContext.waitUntil(work.catch((error: unknown) => r.svc.deps.log.log('warn', event, { error })));
}

function audit(r: Req, accountId: number, action: string, target: string) {
  const token = r.principal?.kind === 'token' ? r.principal : null;
  // The public Git URLs and free text are intentionally absent from the audit detail.
  return auditStatement(r.svc.db, { at: r.svc.now(), actorKind: token === null ? 'account' : 'token', actorId: token?.tokenId ?? accountId, action, target });
}

export async function listSeed(r: Req): Promise<Response> {
  fields(r, 'name', 'git', 'read', 'subdir', ...writeFields);
  const name = required(r.body.name, 'name');
  const reason = registrySeedNameProblem(name);
  if (reason !== '') throw apiError('invalid_name', 'This seed name is unavailable.', { reason });
  const p = principal(r, 'publish');
  const full = `${p.username}/${name}`;
  principal(r, 'publish', full);
  const repo = source(r);
  const { db, deps } = r.svc;
  const cap = await capOf(r, p.accountId);
  if (!cap.emailVerified) throw apiError('forbidden', 'Verify your email address before registering a seed.');
  if (cap.used >= cap.limit) throw await capError(r, p.accountId);
  if (await db.prepare('SELECT 1 FROM seeds WHERE owner_id = ? AND name_key = ?').bind(p.accountId, nameKey(name)).first()) throw apiError('seed_exists');
  await requireWritable(r);
  await requireHuman(r, 'list_seed');
  const now = r.svc.now();
  const insert = db.prepare(
    'INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, subdir, host, created_at, next_poll_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).bind(p.accountId, name, nameKey(name), repo.git, repo.read, repo.subdir, repo.host, now, now);
  const reply = { seed: full, status: 'pending', status_url: `/api/v1/seeds/${full}` };
  const writes = [insert, audit(r, p.accountId, 'seed.registered', full)];
  let res: Response;
  try {
    if (p.kind === 'token' && p.firstPublishedAt === null) {
      const notice = await noticeStatements(r.svc, {
        accountId: p.accountId, kind: 'token_first_publish', subjectKey: full, stateKey: `token-${p.tokenId}`,
        fields: { seed: full, host: repo.host, date: dateOf(now), signin_url: `${r.svc.settings.get('site_origin')}/signin` },
      });
      try {
        res = await commit(r, reply, 202, [
          db.prepare('UPDATE api_tokens SET first_published_at = ? WHERE token_hash = ? AND first_published_at IS NULL').bind(now, p.tokenHash),
          mutationApplied(db), ...writes, ...notice.statements,
        ]);
        later(r, 'registry.first_publish_notice', kickMail(r.svc));
      } catch (e) {
        if (!changedNothing(e)) throw e;
        // A concurrent registration using this token already added its first-use notice.
        res = await commit(r, reply, 202, writes);
      }
    } else {
      res = await commit(r, reply, 202, writes);
    }
  } catch (e) {
    if (limitCodeFromError(e) === 'package_cap_reached') throw await capError(r, p.accountId);
    if (e instanceof Error && /UNIQUE constraint failed: seeds\./.test(e.message)) throw apiError('seed_exists');
    throw e;
  }
  later(r, 'registry.initial_poll', (async () => {
    const row = await db.prepare('SELECT id FROM seeds WHERE owner_id = ? AND name_key = ?').bind(p.accountId, nameKey(name)).first<{ id: number }>();
    if (row !== null) await requestPoll(deps, db, row.id, 'publish');
  })());
  return res;
}

async function owned(r: Req, scope: 'publish' | 'yank') {
  const { owner, name } = fullName(`${r.params.owner}/${r.params.name}`);
  const p = principal(r, scope, `${owner}/${name}`);
  if (p.username !== owner) throw apiError('forbidden', 'Only the seed owner may change it.');
  const seed = await lookupSeed(r, `${owner}/${name}`);
  if (!['pending', 'active'].includes(seed.status)) throw apiError('not_found');
  return seed;
}

function statusUrl(s: Seed): string {
  return `/api/v1/seeds/${s.owner}/${s.name}`;
}

export async function refreshSeed(r: Req): Promise<Response> {
  fields(r, 'csrf');
  const seed = await owned(r, 'publish');
  await requireWritable(r);
  const result = await requestPoll(r.svc.deps, r.svc.db, seed.id, 'refresh').catch(() => { throw unavailable(); });
  if (!result.queued) {
    if (result.why === 'not_listed') throw apiError('not_found');
    throw retrySoon(r.svc.settings.get('refresh_cooldown_s'));
  }
  return json({ status_url: statusUrl(seed) }, 202);
}

export async function askVersion(r: Req): Promise<Response> {
  fields(r, 'seed', 'version');
  const seed = await lookupSeed(r, required(r.body.seed, 'seed'));
  const version = versionOf(required(r.body.version, 'version'));
  if (!['pending', 'active'].includes(seed.status)) throw apiError('not_found');
  await requireWritable(r);
  const result = await ask(r.svc.deps, r.svc.db, seed.id, version).catch(() => { throw unavailable(); });
  if (result.state === 'not_listed') throw apiError('not_found');
  if (result.state === 'invalid_version') throw apiError('invalid_version');
  if (['listed', 'rejected', 'conflict'].includes(result.state)) return json(await versionStatus(r, seed, version, true, false));
  return json({ seed: `${seed.owner}/${seed.name}`, version, status: 'pending', status_url: `${statusUrl(seed)}/versions/${version}` }, 202);
}

export async function moveSource(r: Req): Promise<Response> {
  fields(r, 'git', 'read', 'subdir', 'csrf');
  const seed = await owned(r, 'publish');
  const { db, settings, deps } = r.svc;
  const repo = source(r, seed.subdir);
  await requireWritable(r);
  const now = r.svc.now();
  await limitOrThrow(db, `source:${seed.id}`, DAY, settings.get('rate.source_change_per_seed_per_day'), now);
  const versions = (await db.prepare('SELECT v.version, v.commit_oid, t.tag FROM versions v JOIN tags t ON t.id = v.tag_id WHERE v.seed_id = ? ORDER BY v.id')
    .bind(seed.id).all<{ version: string; commit_oid: string; tag: string }>()).results;
  const refuse = (reason: string, different: string[]) => apiError('source_move_refused', 'The new location could not preserve the recorded versions.', { reason, versions: different });
  if (repo.subdir !== seed.subdir && versions.length > 0) throw refuse('recorded_subdir', versions.map((v) => v.version));
  const backoffs = await hostBackoffs(db, now, [repo.host]);
  const waitUntil = backoffs.get(repo.host);
  if (waitUntil !== undefined) throw retrySoon(waitUntil - now);
  const [granted] = await takeHostTokens(db, now, [repo.host], settings);
  if (granted !== true) throw retrySoon(60 - now % 60);
  // Read the destination once, even when no version has been recorded.
  const observed = await deps.tagSource.listTags(repo.read, { maxTags: settings.get('tags_max'), maxBytes: settings.get('ls_refs_max_bytes'), maxMs: settings.get('fetch_max_ms') });
  if (!observed.ok) {
    if (observed.error === 'rate_limited') {
      const seconds = Math.min(settings.get('poll_floor_s'), Math.max(1, observed.retryAfterSeconds ?? settings.get('host_backoff_default_s')));
      await backoffStatement(db, repo.host, now + seconds).run();
      throw retrySoon(seconds);
    }
    throw refuse(observed.error, []);
  }
  const commits = new Map(observed.tags.map((tag) => [tag.name, tag.commit]));
  const different = versions.filter((v) => commits.get(v.tag) !== v.commit_oid).map((v) => v.version);
  if (different.length > 0) throw refuse('tag_mismatch', different);
  const update = db.prepare(
    `UPDATE seeds SET git_url = ?1, read_url = ?2, subdir = ?3, host = ?4, tag_set_hash = NULL, next_poll_at = ?5
     WHERE id = ?6 AND status IN ('pending', 'active') AND git_url = ?7 AND read_url = ?8 AND subdir = ?9
       AND lease_until < ?5 AND (SELECT COUNT(*) FROM versions WHERE seed_id = ?6) = ?10`,
  ).bind(repo.git, repo.read, repo.subdir, repo.host, r.svc.now(), seed.id, seed.git_url, seed.read_url, seed.subdir, versions.length);
  try {
    const full = `${seed.owner}/${seed.name}`;
    const res = await commit(r, { seed: full, git: repo.git, read: repo.read, subdir: repo.subdir || null }, 200, [
      update, mutationApplied(db), audit(r, seed.owner_id, 'seed.source_changed', full), dirtyStatement(db),
    ]);
    later(r, 'registry.source_generate', requestGenerate(deps, db));
    return res;
  } catch (e) {
    if (changedNothing(e)) throw retrySoon(settings.get('refresh_cooldown_s'));
    throw e;
  }
}

export async function withdrawSeed(r: Req): Promise<Response> {
  fields(r, 'csrf');
  const seed = await owned(r, 'publish');
  const db = r.svc.db;
  const full = `${seed.owner}/${seed.name}`;
  try {
    return await commit(r, { seed: full, status: 'withdrawn' }, 200, [
      db.prepare("UPDATE seeds SET status = 'withdrawn', lease_until = 0 WHERE id = ? AND status = 'pending' AND NOT EXISTS (SELECT 1 FROM versions WHERE seed_id = seeds.id)").bind(seed.id),
      mutationApplied(db), audit(r, seed.owner_id, 'seed.withdrawn', full),
    ]);
  } catch (e) {
    if (changedNothing(e)) {
      if (await db.prepare('SELECT 1 FROM versions WHERE seed_id = ? LIMIT 1').bind(seed.id).first()) throw apiError('seed_has_versions');
      throw apiError('not_found');
    }
    throw e;
  }
}

export async function yankVersion(r: Req): Promise<Response> {
  const yanked = r.request.method === 'POST';
  fields(r, 'csrf', ...(yanked ? ['kind', 'reason'] : []));
  const seed = await owned(r, 'yank');
  const version = versionOf(r.params.version ?? '');
  const { db, deps } = r.svc;
  const v = await db.prepare('SELECT id FROM versions WHERE seed_id = ? AND version = ?').bind(seed.id, version).first<{ id: number }>();
  if (v === null) throw apiError('not_found');
  await requireWritable(r);
  const kind = YANK_KIND.find((k) => k === r.body.kind);
  if (yanked && kind === undefined) throw apiError('bad_request', 'Choose a yank kind.', { fields: ['kind'] });
  const reasonLimit = r.svc.settings.get('yank_reason_max_chars');
  const reason = yanked ? optional(r.body.reason, 'reason', reasonLimit) : null;
  const publicReason = reason === null ? null : redactAddresses(reason);
  if (publicReason !== null && publicReason.length > reasonLimit) throw apiError('body_too_large', 'The public reason exceeds its size limit.', { fields: ['reason'] });
  if (yanked && reason === null) throw apiError('bad_request', 'Enter a short public reason.', { fields: ['reason'] });
  const now = r.svc.now();
  const full = `${seed.owner}/${seed.name}`;
  const changes = yanked && kind !== undefined
    ? db.prepare("INSERT INTO yanks (version_id, by, kind, reason, actor_id, created_at) SELECT ?1, 'owner', ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM yanks WHERE version_id = ?1 AND undone_at IS NULL)").bind(v.id, kind, publicReason, seed.owner_id, now)
    : db.prepare("UPDATE yanks SET undone_at = ?, undone_by = ? WHERE version_id = ? AND by = 'owner' AND undone_at IS NULL AND NOT EXISTS (SELECT 1 FROM yanks r WHERE r.version_id = yanks.version_id AND r.by = 'reviewer' AND r.undone_at IS NULL)").bind(now, seed.owner_id, v.id);
  const event = yanked && kind !== undefined ? { kind: 'yank' as const, yankKind: kind } : { kind: 'unyank' as const };
  const leaves = await logStatements(db, [{ seedId: seed.id, event: { ...event, seed: full, version, by: 'owner', at: now } }]);
  const notice = await noticeStatements(r.svc, {
    accountId: seed.owner_id, kind: 'owner_yank_changed', subjectKey: `${full}@${version}`, stateKey: randomId(r),
    fields: { seed: full, version, outcome: yanked ? 'yanked' : 'unyanked', date: dateOf(now) },
  });
  try {
    const res = await commit(r, { seed: full, version, yanked }, 200, [
      changes, mutationApplied(db), ...leaves, audit(r, seed.owner_id, yanked ? 'seed.yanked' : 'seed.unyanked', `${full}@${version}`),
      ...notice.statements, dirtyStatement(db),
    ]);
    later(r, 'registry.yank_generate', requestGenerate(deps, db));
    later(r, 'registry.yank_notice', kickMail(r.svc));
    return res;
  } catch (e) {
    if (changedNothing(e)) {
      if (!yanked && await db.prepare("SELECT 1 FROM yanks WHERE version_id = ? AND by = 'reviewer' AND undone_at IS NULL").bind(v.id).first()) {
        throw apiError('forbidden', 'A reviewer yank can only be undone by a reviewer.');
      }
      throw apiError(yanked ? 'already_yanked' : 'not_yanked');
    }
    throw e;
  }
}

export function redactAddresses(text: string): string {
  return text.replace(/[^\s@<>]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g, '[address removed]');
}
