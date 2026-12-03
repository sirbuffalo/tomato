import { ApiError } from '../errors';
import { SCOPES, type TokenInfo } from '../auth/tokens';
import { parseNoticePreferences, turnOffableKinds } from '../auth/preferences';
import { auditStatement } from '../db/audit';
import { NOTICE_KINDS, isSafetyKind } from '../notices/kinds';
import { SEED_NAME_MAX } from '../rules/names';
import { csrfField, esc, turnstileWidget } from '../web/html';
import { dateLabel, seedPage } from '../web/seeds/layout';
import type { seedsApi } from '../web/seeds/api';
import { REGISTRY_CHANGE } from './api-registry';
import type { Req, RouteSpec } from './guard';
import { changedNothing, commit, mutationApplied, randomId } from './registry-input';
import { verificationEvidence } from './registry-people';
import { requireHuman, requireWritable } from './registry-seeds';
import { redirect } from './respond';

type PageApi = ReturnType<typeof seedsApi>;

const kindChoices = [
  ['profile', 'Public profile'],
  ['domain', 'Control of a domain'],
  ['email', 'Email'],
  ['call', 'Call'],
  ['id_offered', 'Discuss identity verification with a reviewer'],
] as const;
const reportChoices = [['malware', 'Malware'], ['secret', 'Exposed secret'], ['lookalike', 'Lookalike name'], ['legal', 'Legal issue'], ['other', 'Other']] as const;
const verification = '/account/verification';
const replyPath = verification + '/reply';

function field(r: Req, key: string): string {
  const value = r.body[key];
  return typeof value === 'string' ? value.trim() : '';
}

function optional(r: Req, key: string): Record<string, string> {
  const value = field(r, key);
  return value === '' ? {} : { [key]: value };
}

function checks(choices: readonly (readonly [string, string])[], marked: readonly string[] = []): string {
  return choices.map(([key, label]) => `<label><input type="checkbox" name="${key}" value="yes"${marked.includes(key) ? ' checked' : ''}> ${esc(label)}</label>`).join('');
}

function selected(r: Req, choices: readonly (readonly [string, string])[]): string[] {
  return choices.filter(([key]) => r.body[key] === 'yes').map(([key]) => key);
}

function pageForm(r: Req, args: { title: string; path: string; introduction: string; fields: string; button: string; human?: 'verify_request' | 'report' }, c = r.csrf()): Response {
  const siteKey = r.svc.settings.get('turnstile.site_key');
  const html = `<section class="panel narrow"><h1>${esc(args.title)}</h1>${args.introduction}
${args.human && siteKey === '' ? '<p>The human check is temporarily unavailable. Please try again later.</p>' : `<form method="post" action="${args.path}">
${csrfField(c.value)}${args.fields}${args.human ? turnstileWidget(r.nonce, siteKey, args.human) : ''}
${args.human ? '<noscript><p class="err">Enable JavaScript to complete the human check.</p></noscript>' : ''}
<button type="submit">${esc(args.button)}</button></form>`}</section>`;
  return seedPage(r, args.title, html, {
    status: args.human && siteKey === '' ? 503 : 200,
    cookies: c.cookie === null ? [] : [c.cookie],
  });
}

function get(pattern: string, auth: 'none' | 'session', handler: RouteSpec['handler']): RouteSpec {
  return { method: 'GET', pattern, kind: 'page', auth, stateChanging: false, csrf: 'none', rate: [], handler };
}

function post(pattern: string, auth: 'none' | 'session', bodyMax: NonNullable<RouteSpec['bodyMax']>, handler: RouteSpec['handler']): RouteSpec {
  return {
    method: 'POST', pattern, kind: 'page', auth, stateChanging: true, csrf: auth === 'session' ? 'session' : 'anon',
    rate: [], rateWhyNot: 'dispatches to the in-process API route, which applies its existing write limits',
    bodyMax, handler,
  };
}

type VerificationReply = {
  id: number; status: string; review_revision: number; note: string | null; evidence_kinds: string;
  evidence_text: string | null; links: string | null; domain_challenge: string | null;
};

async function verificationReply(r: Req) {
  const id = r.params.id ?? '';
  if (!r.svc.deps.verificationFollowups || !/^[A-Za-z0-9_-]{22}$/.test(id)) throw new ApiError(404, 'not_found', 'Verification request not found.');
  const row = await r.svc.db.prepare(`SELECT id, status, review_revision, note, evidence_kinds, evidence_text, links, domain_challenge
    FROM verification_requests WHERE public_id = ? AND account_id = ?`).bind(id, r.session!.accountId).first<VerificationReply>();
  if (!row) throw new ApiError(404, 'not_found', 'Verification request not found.');
  return row;
}

function verificationChanged(r: Req) {
  const title = 'Verification request changed';
  return seedPage(r, title, `<section class="panel narrow"><h1>${title}</h1>
<p>Open verification to see what still needs a response.</p>
<a href="${verification}">Back to verification</a></section>`, { status: 409 });
}

async function replyPage(r: Req) {
  const row = await verificationReply(r);
  if (row.status !== 'needs_more') return verificationChanged(r);
  const kinds: string[] = JSON.parse(row.evidence_kinds);
  const links: string[] = JSON.parse(row.links ?? '[]');
  return pageForm(r, {
    title: 'Respond to verification request', path: replyPath + '/' + r.params.id, button: 'Send updated evidence', human: 'verify_request',
    introduction: `<p><a href="${verification}">Back to verification</a></p>
<p>The reviewer asked for more evidence. Update what you shared below. Leave out ID numbers, images and scans.</p>
${row.note ? `<p><strong>Reviewer message</strong> ${esc(row.note)}</p>` : ''}`,
    fields: `<input type="hidden" name="revision" value="${row.review_revision}">
<fieldset class="field-group"><legend>Ways a reviewer can verify you</legend>${checks(kindChoices, kinds)}</fieldset>
<label for="links">Public evidence links <small>(one HTTPS address per line)</small></label><textarea id="links" name="links" rows="2" maxlength="${r.svc.settings.get('verification_links_max_bytes')}">${esc(links.join('\n'))}</textarea>
<label for="text">What should the reviewer know?</label><textarea id="text" name="text" rows="4" maxlength="${r.svc.settings.get('verification_text_max_bytes')}">${esc(row.evidence_text ?? '')}</textarea>`,
  });
}

async function submitVerificationReply(r: Req) {
  const row = await verificationReply(r);
  if (row.status !== 'needs_more' || r.body.revision !== String(row.review_revision)) return verificationChanged(r);
  const rawLinks = field(r, 'links').split('\n').map(link => link.trim()).filter(Boolean);
  const { kinds, evidence, links } = verificationEvidence(r, selected(r, kindChoices), field(r, 'text'), rawLinks.length ? rawLinks : undefined);
  await requireWritable(r);
  await requireHuman(r, 'verify_request');
  const { db } = r.svc;
  const accountId = r.session!.accountId;
  const domain = kinds.includes('domain') ? row.domain_challenge ?? randomId(r) : null;
  try {
    await commit(r, { status: 'open' }, 202, [
      db.prepare(`UPDATE verification_requests SET status = 'open', review_revision = review_revision + 1,
        evidence_kinds = ?, evidence_text = ?, links = ?, domain_challenge = ?, decided_at = NULL
        WHERE id = ? AND account_id = ? AND status = 'needs_more' AND review_revision = ?`)
        .bind(JSON.stringify(kinds), evidence, links, domain, row.id, accountId, row.review_revision),
      mutationApplied(db),
      auditStatement(db, { at: r.svc.now(), actorKind: 'account', actorId: accountId, action: 'verification.resubmitted', target: 'verification:' + row.id }),
    ]);
  } catch (error) {
    if (changedNothing(error)) return verificationChanged(r);
    throw error;
  }
  return verificationReceived(r, domain, true);
}

function verificationReceived(r: Req, domain: string | null, updated = false) {
  const title = updated ? 'Verification evidence sent' : 'Verification requested';
  return seedPage(r, title, `<section class="panel narrow"><h1>${title}</h1>
<p>A reviewer will consider your request.</p>
${domain ? `<p>Place this value at <code>/.well-known/tomato-seeds-verification</code> on the domain you offered.</p><pre><code>${esc(domain)}</code></pre>` : ''}
<a href="/account/seeds">Your seeds</a></section>`, { status: 202 });
}

export function seedFormRoutes(api: PageApi): RouteSpec[] {
  const names = '/account/names';
  const report = '/report';
  const tokens = '/account/tokens';

  return [
    get('/account/notices', 'session', async (r) => {
      const account = await r.svc.db.prepare('SELECT notify_off FROM accounts WHERE id = ?')
        .bind(r.session?.accountId).first<{ notify_off: string }>();
      const off = new Set(parseNoticePreferences(account?.notify_off ?? '[]'));
      const label = (kind: string) => esc(kind.replaceAll('_', ' '));
      const optionalKinds = turnOffableKinds().map((kind) => `<label><input type="checkbox" name="off_${kind}" value="yes"${off.has(kind) ? ' checked' : ''}> ${label(kind)}</label>`).join('');
      const safetyKinds = NOTICE_KINDS.filter(isSafetyKind).map((kind) => `<li>${label(kind)}</li>`).join('');
      return pageForm(r, {
        title: 'Notice preferences', path: '/account/notices', button: 'Save preferences',
        introduction: `<p><a href="/account">Back to account</a></p>
${r.url.searchParams.get('saved') === 'yes' ? '<p role="status">Preferences saved.</p>' : ''}
<h2>Safety notices</h2><p>The registry always sends these notices.</p><ul class="compact">${safetyKinds}</ul>`,
        fields: `<input type="hidden" name="preferences_page" value="yes"><fieldset class="field-group"><legend>Turn off selected notices</legend><div class="checkbox-list">${optionalKinds}</div></fieldset>`,
      });
    }),
    get(verification, 'session', async (r) => {
      const pending = r.svc.deps.verificationFollowups ? (await r.svc.db.prepare(`SELECT public_id, created_at FROM verification_requests
        WHERE account_id = ? AND status = 'needs_more' AND public_id IS NOT NULL ORDER BY id DESC`)
        .bind(r.session!.accountId).all<{ public_id: string; created_at: number }>()).results : [];
      if (pending.length > 0) {
        const links = pending.map(({ public_id, created_at }) => `<li><a href="${replyPath}/${encodeURIComponent(public_id)}">Respond to verification request</a>
<small>Requested ${dateLabel(created_at)}</small></li>`);
        return seedPage(r, 'Verification requests', `<section class="panel narrow"><h1>Verification requests</h1>
<p>A reviewer asked you for more evidence.</p><ul>${links.join('')}</ul></section>`);
      }
      return pageForm(r, {
        title: 'Request manual verification', path: verification, button: 'Send verification request', human: 'verify_request',
        introduction: '<p>Offer a way for a reviewer to verify your account if you need more seed slots. IDs are never uploaded here. Leave out ID numbers, images and scans.</p>',
        fields: `<fieldset class="field-group"><legend>Ways a reviewer can verify you</legend>${checks(kindChoices)}</fieldset>
<label for="links">Public evidence link <small>(optional)</small></label><input id="links" name="link" type="url" maxlength="${r.svc.settings.get('verification_links_max_bytes')}">
<label for="text">What should the reviewer know? <small>(optional)</small></label><textarea id="text" name="text" rows="4" maxlength="${r.svc.settings.get('verification_text_max_bytes')}"></textarea>`,
      });
    }),
    get(replyPath + '/:id', 'session', replyPage),
    { method: 'POST', pattern: replyPath + '/:id', kind: 'page', auth: 'session', stateChanging: true, csrf: 'session',
      rate: [REGISTRY_CHANGE], bodyMax: 'body_max.verification', handler: submitVerificationReply },
    post(verification, 'session', 'body_max.verification', async (r) => {
      const links = field(r, 'link');
      const result = await api<{ domain_challenge?: string }>(r, '/api/v1/verification', { method: 'POST', body: {
        kinds: selected(r, kindChoices), ...(links ? { links: [links] } : {}),
        ...optional(r, 'text'), ...optional(r, 'cf-turnstile-response'),
      } });
      return verificationReceived(r, result.domain_challenge ?? null);
    }),
    get(report, 'none', async (r) => pageForm(r, {
      title: 'Report a seed', path: report, button: 'Send report', human: 'report',
      introduction: '<p>Tell the registry reviewers about a problem. Contact details are optional and shared with reviewers.</p>',
      fields: `<label for="seed">Seed name</label><input id="seed" name="seed" required maxlength="97" value="${esc(r.url.searchParams.get('seed')?.slice(0, 97) ?? '')}" placeholder="owner/name">
<label for="version">Version <small>(optional)</small></label><input id="version" name="version" maxlength="64" value="${esc(r.url.searchParams.get('version')?.slice(0, 64) ?? '')}">
<label for="kind">What kind of problem?</label><select id="kind" name="kind" required><option value="">Select a category</option>${reportChoices.map(([kind, label]) => `<option value="${kind}">${label}</option>`).join('')}</select>
<label for="text">Describe the problem</label><textarea id="text" name="text" rows="5" required maxlength="${r.svc.settings.get('report_text_max_bytes')}"></textarea>
<label for="contact">Contact details <small>(optional)</small></label><input id="contact" name="contact" maxlength="${r.svc.settings.get('report_contact_max_chars')}">`,
    })),
    post(report, 'none', 'body_max.reports', async (r) => {
      await api(r, '/api/v1/reports', { method: 'POST', body: {
        seed: field(r, 'seed'), kind: field(r, 'kind'), text: field(r, 'text'),
        ...optional(r, 'version'), ...optional(r, 'contact'), ...optional(r, 'cf-turnstile-response'),
      } });
      return seedPage(r, 'Report received', '<section class="panel narrow"><h1>Report received</h1><p>The registry reviewers have your report.</p><a href="/seeds">Browse seeds</a></section>', { status: 202 });
    }),
    get(names, 'session', async (r) => {
      const { names: requests } = await api<{ names: { seed: string; name: string; status: string; reason: string | null }[] }>(r, '/api/v1/names');
      const rows = requests.map((name) => `<li><strong>${esc(name.name)}</strong> for ${esc(name.seed)} · ${esc(name.status)}${name.reason ? ' · ' + esc(name.reason) : ''}</li>`).join('');
      return pageForm(r, {
        title: 'Request a short name', path: names, button: 'Request name',
        introduction: `<p>A reviewer can grant a short name for a seed you own once it is listed.</p>${rows ? `<ul class="compact">${rows}</ul>` : ''}`,
        fields: `<label for="seed">Listed seed</label><input id="seed" name="seed" required maxlength="97" value="${esc(r.url.searchParams.get('seed')?.slice(0, 97) ?? '')}" placeholder="owner/name">
<label for="short-name">Short name</label><input id="short-name" name="name" required maxlength="${SEED_NAME_MAX}" spellcheck="false" autocapitalize="none">`,
      });
    }),
    post(names, 'session', 'body_max.names', async (r) => {
      await api(r, '/api/v1/names', { method: 'POST', body: { seed: field(r, 'seed'), name: field(r, 'name') } });
      return redirect(names);
    }),
    get(tokens, 'session', async (r) => {
      const { tokens: items } = await api<{ tokens: TokenInfo[] }>(r, '/api/v1/tokens');
      const c = r.csrf();
      const rows = items.map((token) => `<li class="seed-row"><div class="row-head"><strong>${esc(token.label)}</strong> <code>${esc(token.prefix)}</code></div>
<p>${esc(token.scopes.join(', '))} · Last used ${dateLabel(token.last_used_at)}</p>
<form method="post" action="${tokens}/revoke">${csrfField(c.value)}<input type="hidden" name="id" value="${esc(token.id)}"><button class="danger" type="submit">Revoke <span> ${esc(token.label)}</span></button></form></li>`).join('');
      return pageForm(r, {
        title: 'API tokens', path: tokens, button: 'Create token',
        introduction: `<p>Use an API token for automation. For an interactive Tomato CLI, run <code>tomato seed login</code>.</p>${rows ? `<ul class="seed-list" role="list">${rows}</ul>` : '<p class="note">This account has no API tokens.</p>'}`,
        fields: `<label for="label">Token label</label><input id="label" name="label" required maxlength="${r.svc.settings.get('token_label_max_chars')}">
<fieldset class="field-group"><legend>Permissions</legend><div class="checkbox-list">${checks(SCOPES.map((scope) => [scope, scope]))}</div></fieldset>`,
      }, c);
    }),
    post(tokens, 'session', 'body_max.tokens', async (r) => {
      const result = await api<{ token: string }>(r, '/api/v1/tokens', { method: 'POST', body: {
        label: field(r, 'label'), scopes: SCOPES.filter((scope) => r.body[scope] === 'yes'),
      } });
      if (typeof result.token !== 'string') throw new ApiError(503, 'service_unavailable', 'The registry could not confirm token creation.');
      return seedPage(r, 'Token created', `<section class="panel narrow"><h1>Token created</h1>
<p>Copy the token now. The registry only shows it once.</p><pre><code>${esc(result.token)}</code></pre>
<a href="${tokens}">Back to API tokens</a></section>`, { status: 201 });
    }),
    post(tokens + '/revoke', 'session', 'body_max.tokens', async (r) => {
      const id = field(r, 'id');
      if (!id) throw new ApiError(400, 'bad_request', 'Choose a token to revoke.');
      await api(r, '/api/v1/tokens?id=' + encodeURIComponent(id), { method: 'DELETE' });
      return redirect(tokens);
    }),
  ];
}
