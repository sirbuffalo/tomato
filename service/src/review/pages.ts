import type { Svc } from '../auth/svc';
import { RELEASE_RULES, type ReleaseRule } from '../rules/review';
import { formatTime } from '../translog/leaf';
import { csrfField, esc } from '../web/html';
import { missing, report, versionSubject } from './actions';
import { releaseTarget, type Check, type ReleaseTarget } from './evidence';

export type FormToken = (path: string) => Promise<string>;
export const link = (path: string, label: string) => `<a href="${esc(path)}">${esc(label)}</a>`;
export const date = (at: number) => formatTime(at).slice(0, 16).replace('T', ' ') + ' UTC';
export const value = (entry: unknown) => esc(entry === null || entry === '' || entry === undefined ? '—' : String(entry));
export const fields = (items: Record<string, unknown>) => `<dl>${Object.entries(items).map(([label, entry]) => `<dt>${esc(label)}</dt><dd>${value(entry)}</dd>`).join('')}</dl>`;
export const links = (items: string[]) => items.length ? `<ul>${items.map(item => `<li>${item}</li>`).join('')}</ul>` : '<p>The queue is empty.</p>';
export const back = (href = '/admin', name = 'Review queues') => '<p>' + link(href, name) + '</p>';
export const yankKind = '<label>Kind <select name="kind"><option value="security">Security</option><option value="malware">Malware</option></select></label>';

export async function form(token: FormToken, path: string, label: string, extra = '', caption = 'Reason') {
  return `<details><summary>${esc(label)}</summary><form method="post" action="${esc(path)}">
    ${csrfField(await token(path))}${extra}
    <label>${esc(caption)}<input type="text" name="reason" required maxlength="500" autocomplete="off"></label>
    <button type="submit">${esc(label)}</button></form></details>`;
}

export async function reportPage(svc: Svc, id: number, token: FormToken) {
  const r = await report(svc, id);
  if (!r) throw missing();
  const path = '/admin/reports/' + id;
  const published = r.version_id !== null && await versionSubject(svc, r.version_id);
  const summary = back('/admin/reports', 'Reports') + fields({
    Seed: r.seed, Version: r.version, Kind: r.kind, Status: r.status, Report: r.text, 'Private contact': r.contact,
    'Owner contacted': r.owner_asked_at === null ? null : date(r.owner_asked_at), 'Resolution reason': r.decided_reason,
  });
  const related = [
    r.tag_id === null ? '' : link('/admin/releases/' + r.tag_id, 'Review exact release and advice'),
    published ? link('/admin/versions/' + published.id, 'Emergency yank and unyank') : '',
  ].filter(Boolean);
  if (r.status !== 'open') return summary + (related.length ? links(related) : '');
  const actions = [
    ...(published && published.active_yank === null ? [form(token, path + '/yank', 'Emergency yank and close', yankFields(published.last_yank) + yankKind, 'Public reason')] : []),
    ...(published && !r.owner_asked_at ? [form(token, path + '/ask-owner', 'Ask owner to yank', '', 'Reason shared with the owner')] : []),
    ...(r.owner_id ? [form(token, path + '/suspend', 'Suspend account and close')] : []),
    form(token, path + '/close', 'Close report'),
  ];
  return summary + (related.length ? links(related) : '') + '<h2>Resolve report</h2>' + (await Promise.all(actions)).join('');
}

export async function reportsPage(svc: Svc, cursor: number) {
  const { results } = await svc.db.prepare(`SELECT r.id, r.kind, r.status, r.version, a.username || '/' || s.name AS seed
    FROM reports r LEFT JOIN seeds s ON s.id = r.seed_id LEFT JOIN accounts a ON a.id = s.owner_id
    WHERE r.id > ? AND r.status = 'open' ORDER BY r.id LIMIT 51`).bind(cursor)
    .all<{ id: number; kind: string; version: string | null; seed: string | null }>();
  return back() + links(results.slice(0, 50).map(r => link('/admin/reports/' + r.id, `${r.seed ?? 'Report'} ${r.version ?? ''} · ${r.kind}`))) +
    (results.length > 50 ? back('/admin/reports?after=' + results[49]!.id, 'Next reports') : '');
}

export async function versionPage(svc: Svc, id: number, token: FormToken) {
  const v = await versionSubject(svc, id);
  if (!v) throw missing();
  const undo = v.active_yank !== null;
  const extra = yankFields(v.last_yank) + (undo ? '' : yankKind);
  return back('/admin/versions', 'Find a version') + fields({ Seed: v.seed, Version: v.version, 'Emergency yank': undo ? 'Active' : 'None' }) +
    back('/admin/releases/' + v.tag_id, 'Review exact release and advice') +
    await form(token, `/admin/versions/${id}/${undo ? 'unyank' : 'yank'}`, undo ? 'Undo emergency yank' : 'Emergency yank', extra, 'Public reason');
}

export async function versionsPage(svc: Svc, url: URL) {
  const search = '<form method="get"><label>Seed name <input name="seed" placeholder="owner/name" maxlength="129" required></label><label>Version <input name="version" maxlength="64"></label><button>Find releases</button></form>';
  const seed = url.searchParams.get('seed');
  const version = url.searchParams.get('version') ?? '';
  if (!seed || seed.length > 129 || version.length > 64) return back() + search;
  const { results } = await svc.db.prepare(`SELECT t.id, v.id AS version_id, t.tag, t.state, t.version FROM tags t
    JOIN seeds s ON s.id = t.seed_id JOIN accounts a ON a.id = s.owner_id
    LEFT JOIN versions v ON v.tag_id = t.id AND EXISTS (SELECT 1 FROM log_entries l JOIN index_state i ON i.id = 1
      WHERE l.seed_id = s.id AND l.version = v.version AND l.kind = 'version' AND l.idx < i.log_size)
    WHERE a.username || '/' || s.name = ?1 AND (?2 = '' OR t.version = ?2) ORDER BY t.id DESC LIMIT 50`)
    .bind(seed, version).all<{ id: number; version_id: number | null; tag: string; state: string }>();
  return back() + search + links(results.map(r => link('/admin/releases/' + r.id, r.tag + ' · ' + r.state) +
    (r.version_id === null ? '' : ' · ' + link('/admin/versions/' + r.version_id, 'Yank controls'))));
}

interface Advice {
  id: number;
  recorded_at: number;
  identity: string;
  evidence: string;
  outcome: string;
  model: string | null;
  note: string | null;
  reviewed_at: number | null;
  reviewed_by: number | null;
  disposition: string | null;
  reason: string | null;
}

function exact(t: ReleaseTarget) {
  return fields({
    Seed: t.seed, Version: t.version, Repository: t.read_url, Folder: t.subdir || 'Repository root',
    Tag: t.tag, 'Tag object': t.tag_oid, 'First commit': t.commit_oid, 'Moved commit': t.moved_commit_oid,
    'Recorded tree': t.tree_oid, 'Recorded content hash': t.content_hash,
    'Verifier state': t.verified ?? t.state, 'Verifier result': t.verifier_reason, 'In signed index': t.published ? 'Yes' : 'No',
  });
}

function adviceEntry(a: Advice, current: boolean, token: FormToken) {
  const { checks, objective, run, citedRule } = JSON.parse(a.evidence) as {
    checks: Check[]; objective: string; run: string; citedRule?: ReleaseRule | null;
  };
  const fallback = run === 'invalid_output' || run === 'invalid_outcome' ? 'The model returned an unsupported claim or invalid response.' :
    run === 'timeout' ? 'The model timed out.' :
    run === 'not_configured' ? 'No review model is configured.' : 'No AI-written note is available.';
  const advisory = a.note !== null && citedRule
    ? '<h4>AI-written note</h4><p>' + value(a.note) + '</p><p>Cited rule ' + link('/policy#' + citedRule, citedRule) + '</p>' +
      fields({ 'AI outcome': label(a.outcome), 'Model revision': a.model })
    : '<h4>Verifier-only fallback</h4><p>' + value(fallback) + ' Review the deterministic checks below.</p>' +
      fields({ 'Advisory outcome': label(a.outcome) }) +
      (a.note === null ? '' : fields({ 'Earlier verifier summary': a.note }));
  const evidence = links(checks.map(check => link('/policy#' + check.rule, check.rule) +
    ' · ' + value(check.status) + ' · ' + value(check.fact === 'full_tree_checked' ? 'source files scanned' :
      check.fact === 'full_tree_not_read' ? 'source file scan incomplete' : label(check.fact)) +
    '<br>' + value(RELEASE_RULES[check.rule as ReleaseRule])));
  const human = fields({ Decision: a.disposition, Reviewer: a.reviewed_by, Reason: a.reason,
    'Decided at': a.reviewed_at === null ? null : date(a.reviewed_at) });
  const path = '/admin/advice/' + a.id;
  const actions = current && a.reviewed_at === null
    ? a.outcome === 'unable_to_verify'
      ? [form(token, path + '/independent', 'Record independent review'), form(token, path + '/override', 'Override AI advice')]
      : [form(token, path + '/uphold', 'Uphold AI advice'), form(token, path + '/override', 'Override AI advice')]
    : [];
  return Promise.all(actions).then(formHtml => `<article><h3>Advice from ${date(a.recorded_at)}</h3>${advisory}
    <h4>Deterministic checks</h4>${fields({ Result: label(objective) })}${evidence}
    <details><summary>Exact reviewed identity</summary>${exact(JSON.parse(a.identity) as ReleaseTarget)}</details>
    <h4>Human review</h4>${human}
    ${formHtml.join('')}</article>`);
}

export async function releasePage(svc: Svc, id: number, token: FormToken, before?: number) {
  const target = await releaseTarget(svc, id);
  if (!target) throw missing();
  const { results } = await svc.db.prepare('SELECT * FROM release_advice WHERE tag_id = ?1 AND (?2 IS NULL OR id < ?2) ORDER BY id DESC LIMIT 21')
    .bind(id, before ?? null).all<Advice>();
  const path = '/admin/releases/' + id;
  const entries = await Promise.all(results.slice(0, 20).map((a, index) =>
    adviceEntry(a, !before && index === 0 && JSON.stringify(target) === a.identity, token)));
  const rearm = target.state === 'rejected' && target.gone_at === null && target.moved_commit_oid === null
    ? await form(token, path + '/rearm', 'Re-arm rejected tag', `<input type="hidden" name="revision" value="${target.verification_finished ?? 0}">`, 'Reason for retrying at the owner’s request')
    : '';
  return back('/admin/versions', 'Find a version') + exact(target) + rearm + '<h2>Advisory review</h2>' +
    '<p>Automated evidence is advisory. Use the moderation controls for registry actions.</p>' +
    await form(token, path + '/check', 'Check this release') +
    (entries.length ? entries.join('') : '<p>No advice has been recorded.</p>') +
    (results.length > 20 ? back(path + '?before=' + results[19]!.id, 'Older advice') : '');
}

function label(status: string): string {
  return status.replaceAll('_', ' ');
}

export function yankFields(revision: number | null) {
  return `<input type="hidden" name="revision" value="${revision ?? 0}">`;
}
