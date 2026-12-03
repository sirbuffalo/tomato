import { limitOrThrow } from '../abuse/rate';
import type { AppContext } from '../app';
import type { Svc } from '../auth/svc';
import { base64url } from '../crypto/bytes';
import { auditStatement, checkAuditDetail } from '../db/audit';
import { guardFailure, mutationApplied, releaseUnchanged, reviewerStillAuthorized } from '../db/guard';
import { apiError } from '../error-codes';
import { ApiError } from '../errors';
import { kickMail } from '../mail/outbox';
import { type NoticeInput, noticeStatements } from '../notices/notify';
import { dirtyStatement, requestGenerate } from '../poll/generate';
import { dateOf } from '../poll/poll';
import { logStatements } from '../translog/append';
import type { Reviewer } from './access';
import { collectAdvice, releaseTarget } from './evidence';

export interface ActionContext {
  svc: Svc;
  actor: Reviewer;
  executionContext: AppContext['executionContext'];
  form: URLSearchParams;
  reason: string;
}

export const missing = () => apiError('not_found', 'The review item could not be found.');
export const conflict = () => new ApiError(409, 'review_conflict', 'This item changed. Reopen it to see its current state.');
export const invalid = (detail: string) => apiError('bad_request', detail);

export function reasonFrom(form: URLSearchParams) {
  const reason = form.get('reason')?.trim() ?? '';
  if (!reason || reason.length > 500 || /[@\p{C}]/u.test(reason)) {
    throw invalid('Enter a short reason without addresses, credentials, or private evidence.');
  }
  try { checkAuditDetail({ reason }); } catch { throw invalid('Keep addresses and credentials out of the reason.'); }
  return reason;
}

export async function recordDecision(ctx: ActionContext, action: string, target: string, steps: D1PreparedStatement[],
  options: { publish?: boolean; notice?: NoticeInput; facts?: Record<string, unknown> } = {},
) {
  const { svc, actor, reason } = ctx;
  const notice = options.notice && await noticeStatements(svc, options.notice);
  const audit = auditStatement(svc.db, {
    at: svc.now(), actorKind: 'reviewer', actorId: actor.id, action, target,
    public: options.publish === true, detail: { ...options.facts, reason },
  });
  try {
    await svc.db.batch([
      reviewerStillAuthorized(svc.db, actor.id, actor.role), ...steps, audit, ...(notice?.statements ?? []),
      ...(options.publish ? [dirtyStatement(svc.db)] : []),
    ]);
  } catch (error) {
    if (guardFailure(error) === 'mutation') throw conflict();
    throw error;
  }
  if (options.publish) later(ctx, requestGenerate(svc.deps, svc.db));
  if (notice) later(ctx, kickMail(svc));
}

export function later(ctx: ActionContext, work: Promise<unknown>) {
  ctx.executionContext.waitUntil(work.catch(error => ctx.svc.deps.log.log('warn', 'review.background', { error })));
}

export const guarded = (db: D1Database, change: D1PreparedStatement) => [change, mutationApplied(db)];
const reference = (svc: Svc) => base64url(svc.deps.random.bytes(16));

export interface Version {
  id: number;
  tag_id: number;
  seed_id: number;
  owner_id: number;
  seed: string;
  version: string;
  active_yank: number | null;
  last_yank: number | null;
}

export function versionSubject(svc: Svc, id: number) {
  return svc.db.prepare(`SELECT v.id, v.tag_id, s.id AS seed_id, s.owner_id,
      a.username || '/' || s.name AS seed, v.version,
      (SELECT MAX(y.id) FROM yanks y WHERE y.version_id = v.id AND y.by = 'reviewer' AND y.undone_at IS NULL) AS active_yank,
      (SELECT MAX(y.id) FROM yanks y WHERE y.version_id = v.id AND y.by = 'reviewer') AS last_yank
    FROM versions v JOIN seeds s ON s.id = v.seed_id JOIN accounts a ON a.id = s.owner_id
    WHERE v.id = ? AND EXISTS (SELECT 1 FROM log_entries l JOIN index_state i ON i.id = 1
      WHERE l.seed_id = s.id AND l.version = v.version AND l.kind = 'version' AND l.idx < i.log_size)`).bind(id).first<Version>();
}

export async function yank(ctx: ActionContext, v: Version, undo: boolean, steps: D1PreparedStatement[] = [], extra: Record<string, unknown> = {}) {
  const { svc, actor, reason } = ctx;
  const { db, settings } = svc;
  const at = svc.now();
  const kind = ctx.form.get('kind');
  if (reason.length > settings.get('yank_reason_max_chars')) throw invalid('The public reason is too long.');
  if (!undo && kind !== 'security' && kind !== 'malware') throw invalid('Choose security or malware.');
  if (ctx.form.get('revision') !== String(v.last_yank ?? 0)) throw conflict();
  if (undo ? v.active_yank === null : v.active_yank !== null) throw conflict();

  const change = undo
    ? db.prepare("UPDATE yanks SET undone_at = ?, undone_by = ? WHERE id = ? AND version_id = ? AND by = 'reviewer' AND undone_at IS NULL")
      .bind(at, actor.id, v.active_yank, v.id)
    : db.prepare(`INSERT INTO yanks (version_id, by, kind, reason, actor_id, created_at)
      SELECT ?1, 'reviewer', ?2, ?3, ?4, ?5 WHERE
      (SELECT MAX(id) FROM yanks WHERE version_id = ?1 AND by = 'reviewer') IS ?6
      AND NOT EXISTS (SELECT 1 FROM yanks WHERE version_id = ?1 AND by = 'reviewer' AND undone_at IS NULL)`)
      .bind(v.id, kind, reason, actor.id, at, v.last_yank);
  const event = undo ? { kind: 'unyank' as const } : { kind: 'yank' as const, yankKind: kind as 'security' | 'malware' };
  const target = `${v.seed}@${v.version}`;
  const leaves = await logStatements(db, [{ seedId: v.seed_id, event: { ...event, seed: v.seed, version: v.version, by: 'reviewer', at } }]);
  await recordDecision(ctx, undo ? 'review.unyank' : 'review.yank', target, [
    ...steps, ...guarded(db, change), ...leaves,
  ], {
    publish: true, facts: { ...extra, ...(undo ? {} : { kind }) },
    notice: {
      accountId: v.owner_id, kind: undo ? 'unyank_by_reviewer' : 'yank_by_reviewer', subjectKey: target, stateKey: reference(svc),
      fields: { seed: v.seed, version: v.version, reason, signin_url: settings.get('site_origin') + '/signin', date: dateOf(at), ...(undo ? {} : { yank_kind: kind! }) },
    },
  });
}

export interface Report {
  id: number;
  seed: string | null;
  owner_id: number | null;
  version: string | null;
  version_id: number | null;
  tag_id: number | null;
  status: string;
  kind: string;
  text: string;
  contact: string | null;
  owner_asked_at: number | null;
  decided_reason: string | null;
}

export function report(svc: Svc, id: number) {
  return svc.db.prepare(`SELECT r.id, r.kind, r.text, r.contact, r.status, r.version, r.owner_asked_at, r.decided_reason,
    a.username || '/' || s.name AS seed, s.owner_id, v.id AS version_id, v.tag_id
    FROM reports r LEFT JOIN seeds s ON s.id = r.seed_id LEFT JOIN accounts a ON a.id = s.owner_id
    LEFT JOIN versions v ON v.seed_id = s.id AND v.version = r.version WHERE r.id = ?`).bind(id).first<Report>();
}

export function suspendStatements(svc: Svc, id: number) {
  const { db } = svc;
  return [
    ...guarded(db, db.prepare("UPDATE accounts SET status = 'suspended', moderation_revision = moderation_revision + 1 WHERE id = ? AND status = 'active'").bind(id)),
    db.prepare('DELETE FROM sessions WHERE account_id = ?').bind(id),
    db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL').bind(svc.now(), id),
    db.prepare('DELETE FROM device_codes WHERE account_id = ?').bind(id),
  ];
}

export async function decideReport(ctx: ActionContext, id: number, action: string) {
  const { svc, actor, reason } = ctx;
  const { db } = svc;
  const r = await report(svc, id);
  if (!r) throw missing();
  if (r.status !== 'open') throw conflict();
  const target = 'report:' + id;
  const close = guarded(db, db.prepare("UPDATE reports SET status = 'closed', closed_at = ?, decided_by = ?, decided_reason = ? WHERE id = ? AND status = 'open'")
    .bind(svc.now(), actor.id, reason, id));
  switch (action) {
    case 'close':
      await recordDecision(ctx, 'report.closed', target, close);
      break;
    case 'ask-owner':
      if (!r.owner_id || !r.seed || !r.version || !r.version_id) throw invalid('Choose a report about a specific version.');
      await recordDecision(ctx, 'report.owner_asked', target,
        guarded(db, db.prepare("UPDATE reports SET owner_asked_at = ? WHERE id = ? AND owner_asked_at IS NULL AND status = 'open'").bind(svc.now(), id)), {
          notice: {
            accountId: r.owner_id, kind: 'report_yank_requested', subjectKey: r.seed + '@' + r.version, stateKey: target,
            fields: { seed: r.seed, version: r.version, reason, signin_url: svc.settings.get('site_origin') + '/signin', date: dateOf(svc.now()) },
          },
        });
      break;
    case 'suspend':
      if (!r.owner_id) throw missing();
      await recordDecision(ctx, 'report.suspended_owner', target, [...close, ...suspendStatements(svc, r.owner_id)], { facts: { account: r.owner_id } });
      break;
    case 'yank': {
      const v = r.version_id && await versionSubject(svc, r.version_id);
      if (!v) throw invalid('A published version is required for an emergency yank.');
      await yank(ctx, v, false, close, { report: r.id });
      break;
    }
    default: throw missing();
  }
}

let adviceInProgress = false;
export async function runAdvice(ctx: ActionContext, tagId: number) {
  const { svc, actor } = ctx;
  const { db } = svc;
  const target = await releaseTarget(svc, tagId);
  if (!target) throw missing();
  if (adviceInProgress) throw new ApiError(429, 'rate_limited', 'A release check is already running. Human review is available.');
  adviceInProgress = true;
  try {
    await limitOrThrow(db, 'review:advice:' + actor.id, 60, 4, svc.now());
    const advice = await collectAdvice(svc, target, svc.deps.reviewModel);
    await recordDecision(ctx, 'review.advice_requested', `tag:${tagId}`, [
      releaseUnchanged(db, target),
      db.prepare('INSERT INTO release_advice (tag_id, recorded_at, actor_id, identity, evidence, model, note, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(tagId, svc.now(), actor.id, JSON.stringify(target), JSON.stringify(advice.evidence), advice.model, advice.note, advice.outcome),
    ], { facts: { outcome: advice.outcome } });
  } finally { adviceInProgress = false; }
}

export async function decideAdvice(ctx: ActionContext, id: number, disposition: string) {
  const { svc, actor, reason } = ctx;
  const { db } = svc;
  const advice = await db.prepare('SELECT id, tag_id, identity, outcome FROM release_advice WHERE id = ?').bind(id)
    .first<{ id: number; tag_id: number; identity: string; outcome: string }>();
  if (!advice) throw missing();
  if (!['uphold', 'override', 'independent'].includes(disposition) ||
      (disposition === 'independent' && advice.outcome !== 'unable_to_verify')) throw invalid('Choose a disposition for this advice.');
  const target = JSON.parse(advice.identity) as NonNullable<Awaited<ReturnType<typeof releaseTarget>>>;
  await recordDecision(ctx, 'review.' + disposition, `tag:${advice.tag_id}`, [
    releaseUnchanged(db, target),
    ...guarded(db, db.prepare(`UPDATE release_advice SET reviewed_at = ?, reviewed_by = ?, disposition = ?, reason = ?
      WHERE id = ? AND reviewed_at IS NULL AND id = (SELECT MAX(id) FROM release_advice WHERE tag_id = ?)`)
      .bind(svc.now(), actor.id, disposition, reason, id, advice.tag_id)),
  ], { facts: { advice: id, outcome: advice.outcome } });
  return advice.tag_id;
}
