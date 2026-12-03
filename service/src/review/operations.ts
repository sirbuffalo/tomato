import { allProviderStatuses } from '../auth/providers';
import type { Svc } from '../auth/svc';
import { settingUnchanged, storageModeUnchanged } from '../db/guard';
import { setReadOnlyStatement } from '../db/storage';
import { ApiError } from '../errors';
import { isNoticeKind, kindDef } from '../notices/kinds';
import { nameKey, skeleton } from '../rules';
import { memorySettings, SETTING_DEFS, type SettingKey, Settings } from '../settings';
import { esc } from '../web/html';
import { type ActionContext, conflict, guarded, invalid, missing, recordDecision } from './actions';
import { back, date, fields, form, type FormToken, links, value } from './pages';

// Settings that control the origin's identity, egress, auth, delivery or
// compatibility are operated through deployment configuration.
const EDITABLE = [
  'package_cap', 'verified_cap', 'poll_floor_s', 'poll_hot_s', 'poll_warm_s', 'poll_overdue_s',
  'backfill_max_versions', 'verify_per_poll', 'health_warn_failures', 'health_warn_days',
  'notice_account_per_hour', 'evidence_retention_days', 'short_name_hold_days',
] satisfies SettingKey[];

export const denyAdmin = () => new ApiError(403, 'forbidden', 'This action needs an admin role.');

export async function settingsPage(svc: Svc, token: FormToken) {
  const path = '/admin/settings/change';
  const stored = await svc.db.prepare('SELECT key, value FROM settings ORDER BY key').all<{ key: string; value: string }>();
  const prior = new Map(stored.results.map(row => [row.key, row.value]));
  const csrf = esc(await token(path));
  const active = EDITABLE.map(key => `<li>${value(key)} · ${value(svc.settings.get(key))}
    <small>${value(SETTING_DEFS[key].about)}</small>
    <details><summary>Edit ${value(key)}</summary><form method="post" action="${path}">
    <input type="hidden" name="key" value="${key}"><input type="hidden" name="previous" value="${esc(prior.get(key) ?? '')}">
    <input type="hidden" name="csrf" value="${csrf}">
    <label>New value <input type="number" name="value" value="${value(svc.settings.get(key))}" required></label>
    <label>Reason <input name="reason" maxlength="500" required></label><button>Save setting</button></form></details></li>`);
  const state = await svc.db.prepare('SELECT read_only FROM service_state WHERE id = 1').first<number>('read_only');
  const readOnly = state === 1 || svc.settings.get('service.read_only');
  return back() + '<p>These operational settings apply to subsequent requests.</p>' +
    `<ul>${active.join('')}</ul>` +
    '<h2>Storage protection</h2>' + fields({ 'Read-only mode': readOnly ? 'On' : 'Off' }) +
    await form(token, '/admin/settings/storage', 'Set storage protection',
      `<input type="hidden" name="previous" value="${state ?? 0}">
       <label>Mode <select name="value"><option value="1">Read only</option><option value="0">Read and write</option></select></label>`);
}

export async function changeSetting(ctx: ActionContext, action: string) {
  const { svc, actor, form: input } = ctx;
  if (actor.role !== 'admin') throw denyAdmin();
  const { db } = svc;
  if (action === 'storage') {
    const raw = input.get('value');
    const previous = input.get('previous');
    if ((raw !== '0' && raw !== '1') || (previous !== '0' && previous !== '1')) throw invalid('Choose a storage mode.');
    if (raw === previous) throw invalid('Choose a different storage mode.');
    if (raw === '0' && svc.settings.get('service.read_only')) throw invalid('The deployment still enforces read-only mode.');
    await recordDecision(ctx, 'settings.storage_changed', 'service-state', [
      storageModeUnchanged(db, Number(previous)),
      setReadOnlyStatement(db, raw === '1', svc.now()),
    ], { facts: { old: previous === '1', new: raw === '1' } });
    return;
  }
  if (action !== 'change') throw missing();
  const name = input.get('key');
  const key = EDITABLE.find(setting => setting === name);
  if (!key) throw invalid('Choose an editable setting.');
  const raw = input.get('value') ?? '';
  if (!/^\d{1,10}$/.test(raw)) throw invalid('Enter a whole number in range.');
  const next = Number(raw);
  if ((await Settings.load(memorySettings({ [key]: next }))).rejected.length) throw invalid('Enter a whole number in range.');
  const old = (await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<string>('value'));
  if (input.get('previous') !== (old ?? '')) throw conflict();
  await recordDecision(ctx, 'settings.changed', 'setting:' + key, [
    settingUnchanged(db, key, old),
    db.prepare(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
      .bind(key, JSON.stringify(next), 'reviewer:' + actor.id, svc.now()),
  ], { facts: { old: svc.settings.get(key), new: next } });
}

export async function listControls(svc: Svc, token: FormToken, admin: boolean) {
  const [words, domains] = await Promise.all([
    svc.db.prepare('SELECT word FROM reserved_words ORDER BY word LIMIT 101').all<{ word: string }>(),
    svc.db.prepare('SELECT domain FROM disposable_domains ORDER BY domain LIMIT 101').all<{ domain: string }>(),
  ]);
  const show = (entries: string[]) => links(entries.slice(0, 100).map(value)) + (entries.length > 100 ? '<p>Showing the first 100 entries.</p>' : '');
  const controls = (kind: string) => Promise.all(['add', 'remove'].map(action => form(token,
    '/admin/lists/' + action + '-' + kind, (action === 'add' ? 'Add ' : 'Remove ') + kind,
    '<label>Entry <input name="entry" maxlength="253" required></label>'))).then(forms => forms.join(''));
  return back() + '<h2>Reserved words</h2>' + show(words.results.map(row => row.word)) + (admin ? await controls('word') : '') +
    '<h2>Disposable domains</h2>' + show(domains.results.map(row => row.domain)) + (admin ? await controls('domain') : '');
}

export async function changeList(ctx: ActionContext, action: string) {
  const { svc, actor, reason, form: input } = ctx;
  if (actor.role !== 'admin') throw denyAdmin();
  const { db } = svc;
  const entry = input.get('entry')?.trim().toLowerCase() ?? '';
  let step: D1PreparedStatement;
  if (action === 'add-word' || action === 'remove-word') {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(entry) || reason.length > 256) throw invalid('Enter a valid word and a reason of at most 256 characters.');
    if (action === 'add-word') {
      const key = skeleton(nameKey(entry));
      const names = await db.prepare(`SELECT name FROM short_names WHERE status = 'active' AND (skeleton = ? OR name_key = ?) LIMIT 1`).bind(key, nameKey(entry)).first();
      if (names) throw invalid('An active short name already uses this word.');
      step = db.prepare(`INSERT INTO reserved_words (word, added_by, reason, created_at)
        SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS
        (SELECT 1 FROM short_names WHERE status = 'active' AND (skeleton = ?5 OR name_key = ?6))
        ON CONFLICT(word) DO NOTHING`).bind(entry, actor.id, reason, svc.now(), key, nameKey(entry));
    } else step = db.prepare('DELETE FROM reserved_words WHERE word = ?').bind(entry);
  } else if (action === 'add-domain' || action === 'remove-domain') {
    if (entry.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(entry)) throw invalid('Enter a domain name.');
    step = action === 'add-domain'
      ? db.prepare('INSERT INTO disposable_domains (domain, added_by, created_at) VALUES (?, ?, ?) ON CONFLICT(domain) DO NOTHING').bind(entry, actor.id, svc.now())
      : db.prepare('DELETE FROM disposable_domains WHERE domain = ?').bind(entry);
  } else throw missing();
  await recordDecision(ctx, 'settings.list_changed', 'registry-lists', guarded(db, step), { facts: { action, entry } });
}

export async function auditPage(svc: Svc, url: URL) {
  const raw = url.searchParams.get('action') || '';
  const action = /^[a-z0-9_.]{1,64}$/.test(raw) ? raw : '';
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const { results } = await svc.db.prepare(`SELECT id, at, actor_kind, actor_id, action, target, detail, public FROM audit_log
    WHERE id < ?1 AND (?2 = '' OR action = ?2) ORDER BY id DESC LIMIT 51`).bind(before, action)
    .all<{ id: number; at: number; actor_kind: string; actor_id: number | null; action: string; target: string | null; detail: string; public: number }>();
  const filter = `<form method="get"><label>Audit action <input name="action" maxlength="64" value="${esc(action)}"></label><button>Filter</button></form>`;
  return back() + filter + links(results.slice(0, 50).map(r => `<strong>${value(r.action)}</strong> · ${date(r.at)}` +
    fields({ Target: r.target, Actor: r.actor_kind + (r.actor_id === null ? '' : ' ' + r.actor_id),
      'Public effect': r.public ? 'Yes' : 'No', Details: r.detail }))) +
    (results.length > 50 ? back('/admin/audit?before=' + results[49]!.id + '&action=' + encodeURIComponent(action), 'Older audit entries') : '');
}

export async function healthPage(svc: Svc) {
  const { db, settings } = svc;
  const now = svc.now();
  const [lag, jobs, failing, notices, storage] = await db.batch([
    db.prepare(`SELECT host, COUNT(*) AS n, MIN(next_poll_at) AS oldest FROM seeds
      WHERE status IN ('pending', 'active') AND next_poll_at < ? GROUP BY host ORDER BY oldest LIMIT 50`).bind(now - settings.get('poll_overdue_s')),
    db.prepare('SELECT kind, state, count(*) AS n FROM origin_jobs GROUP BY kind, state ORDER BY state, kind'),
    db.prepare(`SELECT s.health, s.host, s.last_failure_kind, a.username || '/' || s.name AS seed
      FROM seeds s JOIN accounts a ON a.id = s.owner_id WHERE s.health IN ('warned', 'unreachable', 'failing')
      ORDER BY s.health = 'unreachable' DESC, s.last_failure_at DESC LIMIT 50`),
    db.prepare("SELECT kind, COUNT(*) AS n FROM notices WHERE status = 'sent' AND last_sent_at >= ? GROUP BY kind").bind(now - now % 86400),
    db.prepare('SELECT read_only, alert_level, d1_bytes, r2_bytes FROM service_state WHERE id = 1'),
  ]);
  const counts = { safety: 0, ordinary: 0 };
  for (const row of notices?.results ?? []) {
    const { kind, n } = row as { kind: string; n: number };
    if (isNoticeKind(kind)) counts[kindDef(kind).class] += n;
  }
  const block = (title: string, rows: string[]) => `<h2>${title}</h2>${rows.length ? links(rows) : '<p>None.</p>'}`;
  return back() + block('Poll lag by host', (lag?.results ?? []).map(r => {
    const row = r as { host: string; n: number; oldest: number };
    return fields({ Host: row.host, 'Overdue seeds': row.n, 'Oldest due': date(row.oldest), 'Lag (hours)': Math.floor((now - row.oldest) / 3600) });
  })) + block('Pending, running and dead-letter jobs', (jobs?.results ?? []).map(r => fields(r as Record<string, unknown>))) +
    block('Failing, warned and unreachable seeds', (failing?.results ?? []).map(r => fields(r as Record<string, unknown>))) +
    '<h2>Notice budgets today</h2>' + fields({
      Ordinary: counts.ordinary + ' / ' + settings.get('notice_global_per_day'),
      Safety: counts.safety + ' / ' + settings.get('notice_safety_global_per_day'),
    }) + '<h2>Sign-in providers</h2>' + fields(allProviderStatuses(svc.env, settings)) +
    '<h2>Storage</h2>' + fields((storage?.results[0] ?? {}) as Record<string, unknown>) + back('/admin/settings', 'Operational settings');
}
