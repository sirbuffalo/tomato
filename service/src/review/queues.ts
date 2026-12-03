import { recipientEmailHash } from '../auth/email';
import { cancelReviewerRecovery, completeReviewerRecovery, startReviewerRecovery } from '../auth/reviewer-recovery';
import type { Svc } from '../auth/svc';
import { base64url } from '../crypto/bytes';
import { accountEmailUnchanged, guardFailure, releaseUnchanged, reservedWordsUnchanged, reviewerStillAuthorized } from '../db/guard';
import { requestGenerate } from '../poll/generate';
import { dateOf } from '../poll/poll';
import { nameKey, registrySeedNameProblem, reservedModules, skeleton } from '../rules';
import { esc } from '../web/html';
import { type ActionContext, conflict, guarded, invalid, later, missing, recordDecision, suspendStatements, versionSubject, yank } from './actions';
import { releaseTarget } from './evidence';
import { back, date, fields, form, type FormToken, link, links, yankFields, yankKind } from './pages';

const DAY = 86_400;
const VERIFIED_HOW = ['profile', 'domain', 'email', 'call', 'id_seen', 'other'];
const revisionField = (revision: number | null) => `<input type="hidden" name="revision" value="${revision ?? 0}">`;
const actionForms = async (actions: Promise<string>[]) => (await Promise.all(actions)).join('');

function cursorList<T extends { id: number }>(queue: string, entries: T[], describe: (row: T) => string) {
  return back() + links(entries.slice(0, 50).map(r => link('/admin/' + queue + '/' + r.id, describe(r)))) +
    (entries.length > 50 ? back('/admin/' + queue + '?after=' + entries[49]!.id, 'Next page') : '');
}

interface Verification {
  id: number;
  account_id: number;
  username: string;
  status: string;
  evidence_kinds: string;
  evidence_text: string | null;
  links: string | null;
  created_at: number;
  account_created: number;
  seed_count: number;
  review_revision: number;
  note: string | null;
}
const verification = (svc: Svc, id: number) => svc.db.prepare(`SELECT v.id, v.account_id, a.username, v.status, v.evidence_kinds,
    v.evidence_text, v.links, v.created_at, a.created_at AS account_created, v.review_revision, v.note,
    (SELECT COUNT(*) FROM seeds WHERE owner_id = a.id) AS seed_count
  FROM verification_requests v JOIN accounts a ON a.id = v.account_id WHERE v.id = ?`).bind(id).first<Verification>();

export async function verificationList(svc: Svc, after: number) {
  const { results } = await svc.db.prepare(`SELECT v.id, a.username, v.status FROM verification_requests v JOIN accounts a ON a.id = v.account_id
    WHERE v.id > ? AND v.status IN ('open', 'needs_more') ORDER BY v.id LIMIT 51`).bind(after).all<{ id: number; username: string; status: string }>();
  return cursorList('verification', results, r => r.username + ' · ' + r.status.replaceAll('_', ' '));
}

export async function verificationPage(svc: Svc, id: number, token: FormToken) {
  const r = await verification(svc, id);
  if (!r) throw missing();
  const path = '/admin/verification/' + id;
  const revision = revisionField(r.review_revision);
  const method = '<label>Verified by <select name="how">' + VERIFIED_HOW.map(h => `<option value="${h}">${h.replaceAll('_', ' ')}</option>`).join('') + '</select></label>';
  return back('/admin/verification', 'Verification requests') + back('/admin/accounts/' + r.account_id, r.username) +
    '<p>Keep identity documents and numbers out of the registry. Record the method and a brief reason.</p>' +
    fields({ Request: date(r.created_at), 'Account created': date(r.account_created), Seeds: r.seed_count,
      Status: r.status, Methods: r.evidence_kinds, Evidence: r.evidence_text, Links: r.links, 'Last reason': r.note }) +
    (['open', 'needs_more'].includes(r.status) ? await actionForms([
      form(token, path + '/approve', 'Approve verification', revision + method),
      ...(r.status === 'open' ? [form(token, path + '/ask', 'Ask for more evidence', revision)] : []),
      form(token, path + '/decline', 'Decline verification', revision),
    ]) : '');
}

export async function decideVerification(ctx: ActionContext, id: number, action: string) {
  const { svc, actor, reason, form: input } = ctx;
  const { db } = svc;
  const r = await verification(svc, id);
  if (!r) throw missing();
  if (input.get('revision') !== String(r.review_revision) || !['open', 'needs_more'].includes(r.status) ||
      (action === 'ask' && r.status !== 'open')) throw conflict();
  const status = action === 'approve' ? 'approved' : action === 'ask' ? 'needs_more' : action === 'decline' ? 'declined' : null;
  if (!status) throw missing();
  const how = input.get('how');
  if (status === 'approved' && (!how || !VERIFIED_HOW.includes(how))) throw invalid('Choose how you verified this account.');
  const now = svc.now();
  const revision = r.review_revision + 1;
  const replyId = status === 'needs_more' ? base64url(svc.deps.random.bytes(16)) : null;
  const steps = guarded(db, db.prepare(`UPDATE verification_requests SET status = ?, decided_at = ?, decided_by = ?, decided_how = ?, note = ?,
    public_id = COALESCE(public_id, ?), review_revision = ?
    WHERE id = ? AND status = ? AND review_revision = ?`)
    .bind(status, now, actor.id, status === 'approved' ? how : null, reason, replyId, revision, id, r.status, r.review_revision));
  if (status === 'approved') steps.push(...guarded(db, db.prepare(`UPDATE accounts SET verified_at = ?, verified_by = ?, verified_how = ?, verified_note = ?
    WHERE id = ? AND status = 'active'`).bind(now, actor.id, how, reason, r.account_id)));
  await recordDecision(ctx, 'verification.' + status, 'verification:' + id, steps, {
    facts: { account: r.account_id, ...(status === 'approved' ? { how } : {}) },
    notice: { accountId: r.account_id, kind: 'verification_decided', subjectKey: 'verification:' + id, stateKey: status + ':' + revision,
      fields: { outcome: status.replaceAll('_', ' '), date: dateOf(now), reason, signin_url: svc.settings.get('site_origin') + '/account/verification' } },
  });
}

interface ShortName {
  id: number;
  seed_id: number;
  seed: string;
  name: string;
  name_key: string;
  status: string;
  reason: string | null;
  owner_id: number;
  requested_by: number | null;
  owner_since: number;
  listed_at: number | null;
  read_url: string;
  versions: number;
  latest_tag: number | null;
  asked_at: number | null;
}
const shortName = (svc: Svc, id: number) => svc.db.prepare(`SELECT n.id, n.seed_id, n.status, n.name, n.reason, n.requested_by, n.asked_at, s.name_key,
    a.username || '/' || s.name AS seed, s.owner_id, a.created_at AS owner_since, s.first_listed_at AS listed_at, s.read_url,
    (SELECT COUNT(*) FROM versions WHERE seed_id = s.id) AS versions,
    (SELECT v.tag_id FROM versions v JOIN registry_version_order o ON o.id = v.id WHERE v.seed_id = s.id ORDER BY o.rank DESC LIMIT 1) AS latest_tag
  FROM short_name_requests n JOIN seeds s ON s.id = n.seed_id JOIN accounts a ON a.id = s.owner_id WHERE n.id = ?`).bind(id).first<ShortName>();

export async function namesList(svc: Svc, after: number) {
  const { results } = await svc.db.prepare(`SELECT n.id, n.name, a.username FROM short_name_requests n JOIN seeds s ON s.id = n.seed_id
    JOIN accounts a ON a.id = s.owner_id WHERE n.id > ? AND n.status = 'open' ORDER BY n.id LIMIT 51`).bind(after)
    .all<{ id: number; name: string; username: string }>();
  return cursorList('names', results, r => r.name + ' · ' + r.username);
}

export async function namePage(svc: Svc, id: number, token: FormToken) {
  const r = await shortName(svc, id);
  if (!r) throw missing();
  const path = '/admin/names/' + id;
  const similar = await svc.db.prepare(`SELECT a.username || '/' || s.name AS seed FROM seeds s JOIN accounts a ON a.id = s.owner_id
    WHERE s.id <> ? AND (s.name_key = ? OR s.name = ?) ORDER BY s.id LIMIT 20`).bind(r.seed_id, r.name_key, r.name).all<{ seed: string }>();
  return back('/admin/names', 'Short-name requests') + fields({ Seed: r.seed, Name: r.name, Repository: r.read_url,
    'Owner since': date(r.owner_since), 'Listed since': r.listed_at === null ? null : date(r.listed_at), Versions: r.versions,
    'Same-name seeds': similar.results.map(row => row.seed).join(', '), Status: r.status, Reason: r.reason }) +
    (r.latest_tag === null ? '' : back('/admin/releases/' + r.latest_tag, 'Review the latest recorded release')) +
    (r.status === 'open' ? await actionForms([
      form(token, path + '/approve', 'Grant short name', '', 'Public reason'),
      ...(r.asked_at === null ? [form(token, path + '/ask', 'Ask the owner', '', 'Question for the owner')] : []),
      form(token, path + '/refuse', 'Decline short name'),
    ]) : '');
}

export async function decideName(ctx: ActionContext, id: number, action: string) {
  const { svc, actor, reason } = ctx;
  const { db, settings } = svc;
  const r = await shortName(svc, id);
  if (!r) throw missing();
  if (r.status !== 'open') throw conflict();
  if (!['approve', 'refuse', 'ask'].includes(action)) throw missing();
  const now = svc.now();
  const status = action === 'approve' ? 'approved' : action === 'ask' ? 'asked' : 'refused';
  const steps = guarded(db, action === 'ask'
    ? db.prepare("UPDATE short_name_requests SET asked_at = ?, reason = ? WHERE id = ? AND status = 'open' AND asked_at IS NULL").bind(now, reason, id)
    : db.prepare("UPDATE short_name_requests SET status = ?, decided_at = ?, decided_by = ?, reason = ? WHERE id = ? AND status = 'open'")
      .bind(status, now, actor.id, reason, id));
  if (action === 'approve') {
    const key = nameKey(r.name);
    const sk = skeleton(key);
    if (r.requested_by !== r.owner_id || key !== r.name_key || registrySeedNameProblem(r.name) || reservedModules().some(word => skeleton(word) === sk)) {
      throw invalid('The short name must be the listed seed’s own eligible name.');
    }
    // SQLite protects the rule check against concurrent edits to the reserved list.
    const reserved = await db.prepare('SELECT word FROM reserved_words ORDER BY word').all<{ word: string }>();
    if (reserved.results.some(({ word }) => skeleton(nameKey(word)) === sk)) throw invalid('This short name is reserved.');
    steps.push(reservedWordsUnchanged(db, reserved.results.map(row => row.word)));
    steps.push(...guarded(db, db.prepare(`INSERT INTO short_names (seed_id, name, name_key, skeleton, decided_by, reason, created_at)
      SELECT s.id, ?2, ?3, ?4, ?5, ?6, ?7 FROM seeds s JOIN accounts a ON a.id = s.owner_id
      WHERE s.id = ?1 AND s.status = 'active' AND a.status = 'active' AND s.owner_id = ?9
        AND EXISTS (SELECT 1 FROM log_entries l JOIN index_state i ON i.id = 1
          WHERE l.seed_id = s.id AND l.kind = 'version' AND l.idx < i.log_size)
        AND NOT EXISTS (SELECT 1 FROM short_names sn WHERE
          (sn.status = 'active' OR (sn.released_at > ?8 AND sn.seed_id <> ?1))
          AND (sn.name_key = ?3 OR sn.skeleton = ?4 OR sn.seed_id = ?1))
      ON CONFLICT(name_key) DO UPDATE SET seed_id = excluded.seed_id, name = excluded.name, skeleton = excluded.skeleton,
        status = 'active', decided_by = excluded.decided_by, reason = excluded.reason, created_at = excluded.created_at, released_at = NULL
      WHERE short_names.status = 'released' AND (short_names.seed_id = ?1 OR short_names.released_at <= ?8)`)
      .bind(r.seed_id, r.name, key, sk, actor.id, reason, now, now - settings.get('short_name_hold_days') * DAY, r.owner_id)));
  }
  await recordDecision(ctx, 'short_name.' + status, 'short-name:' + id, steps, {
    publish: action === 'approve', facts: { seed: r.seed, name: r.name },
    notice: { accountId: r.owner_id, kind: 'short_name_decided', subjectKey: r.seed, stateKey: id + ':' + status,
      fields: { seed: r.seed, short_name: r.name, outcome: status, date: dateOf(now), reason, signin_url: svc.settings.get('site_origin') + '/signin' } },
  });
}

interface TagEvent {
  id: number;
  tag_id: number;
  seed: string;
  tag: string;
  kind: string;
  old_commit: string | null;
  new_commit: string | null;
  first_hash: string | null;
  version_id: number | null;
  review: string;
  at: number;
  note: string | null;
}
const tagEvent = (svc: Svc, id: number) => svc.db.prepare(`SELECT e.id, t.id AS tag_id, a.username || '/' || s.name AS seed,
    e.tag, e.kind, e.old_commit, e.new_commit, v.content_hash AS first_hash, v.id AS version_id, e.review, e.at, e.note
  FROM tag_events e JOIN tags t ON t.seed_id = e.seed_id AND t.tag = e.tag
  JOIN seeds s ON s.id = e.seed_id JOIN accounts a ON a.id = s.owner_id
  LEFT JOIN versions v ON v.seed_id = s.id AND v.version = t.version AND v.commit_oid = e.old_commit
  WHERE e.id = ?`).bind(id).first<TagEvent>();

export async function tagsList(svc: Svc, after: number, rejectedAfter: number) {
  const { results } = await svc.db.prepare(`SELECT e.id, a.username || '/' || s.name AS seed, e.tag, e.kind
    FROM tag_events e JOIN seeds s ON s.id = e.seed_id JOIN accounts a ON a.id = s.owner_id
    WHERE e.id > ? AND e.review = 'open' ORDER BY e.id LIMIT 51`).bind(after).all<{ id: number; seed: string; tag: string; kind: string }>();
  const rejected = await svc.db.prepare(`SELECT t.id, a.username || '/' || s.name AS seed, t.tag FROM tags t
    JOIN seeds s ON s.id = t.seed_id JOIN accounts a ON a.id = s.owner_id WHERE t.state = 'rejected' AND t.id > ? ORDER BY t.id LIMIT 51`)
    .bind(rejectedAfter).all<{ id: number; seed: string; tag: string }>();
  return '<h2>Tag events</h2>' + cursorList('tags', results, e => e.seed + ' · ' + e.tag + ' · ' + e.kind) +
    '<h2>Rejected tags</h2>' + links(rejected.results.slice(0, 50).map(t => link('/admin/releases/' + t.id, t.seed + ' · ' + t.tag))) +
    (rejected.results.length > 50 ? back('/admin/tags?rejectedAfter=' + rejected.results[49]!.id, 'Next rejected tags') : '');
}

export async function tagPage(svc: Svc, id: number, token: FormToken) {
  const e = await tagEvent(svc, id);
  if (!e) throw missing();
  const v = e.version_id === null ? null : await versionSubject(svc, e.version_id);
  const path = '/admin/tags/' + id;
  return back('/admin/tags', 'Tag events') + fields({ Seed: e.seed, Tag: e.tag, Event: e.kind, Date: date(e.at),
    'First commit': e.old_commit, 'First recorded hash': e.first_hash, 'Observed commit': e.new_commit, Decision: e.review, Note: e.note }) +
    back('/admin/releases/' + e.tag_id, 'Review exact tag and advice') + (e.review === 'open' ? await actionForms([
      ...(e.kind === 'moved' || e.kind === 'conflict' ? [form(token, path + '/keep', 'Keep the first commit')] : []),
      ...(v && v.active_yank === null ? [form(token, path + '/yank', 'Emergency yank the recorded version', yankFields(v.last_yank) + yankKind, 'Public reason')] : []),
      form(token, path + '/note', 'Record note and close'),
    ]) : '');
}

export async function decideTag(ctx: ActionContext, id: number, action: string) {
  const { svc, actor, reason } = ctx;
  const { db } = svc;
  const e = await tagEvent(svc, id);
  if (!e) throw missing();
  if (e.review !== 'open') throw conflict();
  const status = action === 'keep' && ['moved', 'conflict'].includes(e.kind) ? 'kept_first' :
    action === 'note' ? 'noted' : action === 'yank' ? 'yanked' : null;
  if (!status) throw missing();
  const close = guarded(db, db.prepare("UPDATE tag_events SET review = ?, reviewer_id = ?, note = ? WHERE id = ? AND review = 'open'")
    .bind(status, actor.id, reason, id));
  if (action === 'yank') {
    const v = e.version_id && await versionSubject(svc, e.version_id);
    if (!v) throw invalid('A published version is required for an emergency yank.');
    await yank(ctx, v, false, close, { tag_event: id });
  } else {
    await recordDecision(ctx, 'tag.' + status, 'tag-event:' + id, close, { facts: { seed: e.seed, tag: e.tag } });
  }
}

export async function rearmTag(ctx: ActionContext, id: number) {
  const { svc } = ctx;
  const { db } = svc;
  const target = await releaseTarget(svc, id);
  if (!target) throw missing();
  if (target.state !== 'rejected' || target.gone_at !== null || target.moved_commit_oid !== null ||
      ctx.form.get('revision') !== String(target.verification_finished ?? 0)) throw conflict();
  // The existing retry sweep leases and queues this row, even if the origin restarts.
  await recordDecision(ctx, 'tag.re_armed', 'tag:' + id, [
    releaseUnchanged(db, target),
    ...guarded(db, db.prepare(`UPDATE tags SET state = 'retry', attempts = 0, next_attempt_at = ?
      WHERE id = ? AND state = 'rejected' AND NOT EXISTS (SELECT 1 FROM versions WHERE tag_id = tags.id)`).bind(svc.now(), id)),
  ], { facts: { seed: target.seed, tag: target.tag, commit: target.commit_oid } });
}

interface Account {
  id: number;
  username: string;
  email: string | null;
  status: string;
  similar_to: string | null;
  lookalike_reviewed_at: number | null;
  moderation_revision: number;
  created_at: number;
  package_cap_override: number | null;
  verified_at: number | null;
  verified_by: number | null;
  verified_how: string | null;
  verified_note: string | null;
}
const account = (svc: Svc, id: number) => svc.db.prepare(`SELECT id, username, email, status, similar_to, lookalike_reviewed_at, moderation_revision,
    created_at, package_cap_override, verified_at, verified_by, verified_how, verified_note FROM accounts WHERE id = ?`).bind(id).first<Account>();

export async function lookalikesList(svc: Svc, after: number) {
  const { results } = await svc.db.prepare(`SELECT id, username, similar_to FROM accounts WHERE id > ? AND similar_to IS NOT NULL
    AND lookalike_reviewed_at IS NULL AND status = 'active' ORDER BY id LIMIT 51`).bind(after)
    .all<{ id: number; username: string; similar_to: string }>();
  return back() + links(results.slice(0, 50).map(a => link('/admin/accounts/' + a.id, a.username + ' resembles ' + a.similar_to))) +
    (results.length > 50 ? back('/admin/lookalikes?after=' + results[49]!.id, 'Next flagged accounts') : '');
}

export async function accountsList(svc: Svc, token: FormToken, search?: string) {
  const path = '/admin/accounts/search';
  const searchForm = `<form method="post" action="${path}"><input type="hidden" name="csrf" value="${esc(await token(path))}">
    <label>Username or email <input name="query" maxlength="254" required autocomplete="off"></label><button>Find account</button></form>`;
  if (!search) return back() + searchForm;
  const hash = search.includes('@') ? await recipientEmailHash(svc.env, svc.settings, search) : null;
  const row = hash
    ? await svc.db.prepare('SELECT id, username FROM accounts WHERE email_hash = ?').bind(hash).first<{ id: number; username: string }>()
    : !search.includes('@') && await svc.db.prepare('SELECT id, username FROM accounts WHERE username = ?').bind(search).first<{ id: number; username: string }>();
  return back() + searchForm + (row ? back('/admin/accounts/' + row.id, row.username) : '<p>No matching account.</p>');
}

export async function accountPage(svc: Svc, id: number, token: FormToken, revealed?: string) {
  const a = await account(svc, id);
  if (!a) throw missing();
  const path = '/admin/accounts/' + id;
  const rev = revisionField(a.moderation_revision);
  const cap = '<label>Seed cap <input name="cap" type="number" min="0" max="1000000" placeholder="Use default"></label>';
  const pending = await svc.db.prepare('SELECT id, effective_at, new_hash IS NULL OR confirmed_at IS NOT NULL AS confirmed FROM recoveries WHERE account_id = ?')
    .bind(id).first<{ id: number; effective_at: number; confirmed: number }>();
  const similar = a.similar_to && await svc.db.prepare('SELECT id FROM accounts WHERE username = ?').bind(a.similar_to).first<{ id: number }>();
  return back('/admin/accounts', 'Find an account') + fields({ Username: a.username, Status: a.status,
    Email: revealed ?? (a.email ? a.email.split('@')[0]!.slice(0, 1) + '•••@' + a.email.split('@')[1] : null),
    'Created at': date(a.created_at), 'Resembles': a.similar_to, 'Seed cap override': a.package_cap_override,
    'Verified at': a.verified_at ? date(a.verified_at) : null, 'Verified by': a.verified_by, Method: a.verified_how, 'Verification note': a.verified_note,
    'Pending recovery eligible at': pending ? date(pending.effective_at) : null,
    'Replacement mailbox proved': pending ? pending.confirmed ? 'Yes or same mailbox' : 'Awaiting confirmation' : null }) +
    (similar ? back('/admin/accounts/' + similar.id, 'Open the older account') : '') +
    (a.status === 'deleted' ? '' : await actionForms([
      ...(a.email && !revealed ? [form(token, path + '/reveal', 'Reveal email', rev)] : []),
      form(token, path + (a.status === 'active' ? '/suspend' : '/reinstate'), a.status === 'active' ? 'Suspend account' : 'Reinstate account', rev),
      ...(a.status === 'active' && a.similar_to && a.lookalike_reviewed_at === null
        ? [form(token, path + '/allow-lookalike', 'Allow flagged signup', rev), form(token, path + '/suspend-lookalike', 'Suspend flagged signup', rev)] : []),
      form(token, path + '/cap', 'Set seed cap', rev + cap),
      ...(!pending ? [form(token, path + '/recovery', 'Start same-holder recovery',
            rev + '<label>Replacement mailbox <input name="mailbox" type="email" maxlength="254" autocomplete="off"></label>')] : [
        form(token, path + '/cancel-recovery', 'Cancel recovery', rev + recoveryField(pending.id)),
        ...(pending.effective_at <= svc.now() && pending.confirmed
          ? [form(token, path + '/complete-recovery', 'Complete recovery', rev + recoveryField(pending.id))] : []),
      ]),
    ]));
}

function recoveryField(id: number) {
  return `<input type="hidden" name="recovery" value="${id}">`;
}

export async function decideAccount(ctx: ActionContext, id: number, action: string): Promise<string | undefined> {
  const { svc, actor, reason, form: input } = ctx;
  const { db } = svc;
  const a = await account(svc, id);
  if (!a) throw missing();
  if (a.status === 'deleted' || input.get('revision') !== String(a.moderation_revision)) throw conflict();
  const target = 'account:' + id;
  const bump = guarded(db, db.prepare("UPDATE accounts SET moderation_revision = moderation_revision + 1 WHERE id = ? AND moderation_revision = ? AND status = ?")
    .bind(id, a.moderation_revision, a.status));
  if (action === 'reveal') {
    if (!a.email) throw missing();
    await recordDecision(ctx, 'account.email_revealed', target, [accountEmailUnchanged(db, id, a.email)]);
    return a.email;
  }
  if (action === 'recovery' || action === 'cancel-recovery' || action === 'complete-recovery') {
    const reviewer = { id: actor.id, reason, roleGuard: reviewerStillAuthorized(db, actor.id, actor.role) };
    try {
      if (action === 'recovery') {
        const mailbox = input.get('mailbox')?.trim();
        await startReviewerRecovery(svc, reviewer, id, { kind: 'same_holder', ...(mailbox ? { newAddress: mailbox } : {}) });
      } else {
        const raw = input.get('recovery') ?? '';
        if (!/^[1-9][0-9]{0,15}$/.test(raw)) throw invalid('Reopen the pending recovery.');
        const recovery = Number(raw);
        if (!Number.isSafeInteger(recovery)) throw invalid('Reopen the pending recovery.');
        if (action === 'cancel-recovery') {
          if (!await cancelReviewerRecovery(svc, id, { reviewer }, recovery)) throw conflict();
        } else {
          if (await completeReviewerRecovery(svc, reviewer, id, recovery) !== 'completed') throw conflict();
          later(ctx, requestGenerate(svc.deps, db));
        }
      }
    } catch (error) {
      if (guardFailure(error) === 'mutation') throw conflict();
      throw error;
    }
    return undefined;
  }
  if (action === 'cap') {
    const raw = input.get('cap');
    if (raw === null || (raw !== '' && (!/^\d{1,7}$/.test(raw) || Number(raw) > 1_000_000))) throw invalid('Enter a cap from 0 to 1000000, or leave it empty to use the default.');
    const cap = raw === '' ? null : Number(raw);
    await recordDecision(ctx, 'account.cap_changed', target, [...bump, db.prepare("UPDATE accounts SET package_cap_override = ? WHERE id = ?").bind(cap, id)],
      { facts: { old: a.package_cap_override, new: cap } });
    return;
  }
  const mark = guarded(db, db.prepare('UPDATE accounts SET lookalike_reviewed_at = ? WHERE id = ? AND similar_to IS NOT NULL AND lookalike_reviewed_at IS NULL')
    .bind(svc.now(), id));
  if (action === 'allow-lookalike') {
    if (a.status !== 'active') throw conflict();
    await recordDecision(ctx, 'account.lookalike_allowed', target, [...bump, ...mark]);
  } else if (action === 'suspend' || action === 'suspend-lookalike') {
    await recordDecision(ctx, 'account.suspended', target, [...bump, ...suspendStatements(svc, id), ...(action === 'suspend-lookalike' ? mark : [])]);
  } else if (action === 'reinstate') {
    await recordDecision(ctx, 'account.reinstated', target, [...bump, ...guarded(db,
      db.prepare("UPDATE accounts SET status = 'active' WHERE id = ? AND status = 'suspended'").bind(id))]);
  } else throw missing();
  return undefined;
}
