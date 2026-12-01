import type { Req } from '../../routes/guard';
import { SEED_NAME_MAX } from '../../rules/names';
import { csrfField, esc, turnstileWidget } from '../html';
import { includedInIndex, seedApiPath, type SeedDetail, type Tag } from './api';
import { lifecycle } from './catalog';
import { dateLabel, externalGit, MANIFEST_GUIDE, REGISTRY_GUIDE, seedPath, statusPath } from './layout';

export const SUBMIT_SCRIPT = `
(() => {
  const form = document.getElementById('seed-submission');
  if (!form) return;
  const button = form.querySelector('button[type="submit"]');
  const error = document.getElementById('submit-error');
  const showError = (message) => {
    error.textContent = message;
    error.hidden = false;
    error.focus();
  };
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    error.hidden = true;
    const data = new FormData(form);
    const payload = {
      name: String(data.get('name') || '').trim(),
      git: String(data.get('git') || '').trim(),
      'cf-turnstile-response': String(data.get('cf-turnstile-response') || ''),
    };
    for (const key of ['subdir', 'read']) {
      const value = String(data.get(key) || '').trim();
      if (value) payload[key] = value;
    }
    if (!payload['cf-turnstile-response']) {
      showError('Complete the human check before submitting.');
      return;
    }
    button.disabled = true;
    button.textContent = 'Submitting…';
    try {
      const response = await window.fetch('/api/v1/seeds', {
        method: 'POST',
        credentials: 'same-origin',
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': String(data.get('csrf') || '') },
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      const seed = form.dataset.owner + '/' + payload.name;
      const expected = '/api/v1/seeds/' + seed.split('/').map(encodeURIComponent).join('/');
      if (response.status === 202 && result.seed === seed && result.status === 'pending' && result.status_url === expected) {
        location.assign('/account' + expected.slice('/api/v1'.length));
        return;
      }
      if (result.error === 'seed_exists') {
        showError('This seed already exists. Open Your seeds to check its status.');
      } else if (response.status === 401) {
        showError('Your session expired. Sign in again before submitting.');
      } else {
        showError(typeof result.message === 'string' ? result.message : 'The registry could not confirm this submission. Check Your seeds before retrying.');
      }
    } catch {
      showError('The registry could not confirm this submission. Check Your seeds before retrying.');
    }
    button.disabled = false;
    button.textContent = 'Submit seed';
    window.turnstile?.reset();
  });
})();
`;

export const STATUS_SCRIPT = `
(() => {
  const panel = document.querySelector('[data-status-url]');
  if (!panel) return;
  const interval = Number(panel.dataset.pollMs);
  let timeLeft = Number(panel.dataset.pollForMs);
  const retry = document.getElementById('status-refresh-note');
  const initial = panel.dataset.snapshot;
  function snapshot(result) {
    return JSON.stringify([
      result.status,
      result.index_serial ?? null,
      (result.tags || []).map(({ tag, state, reason }) => [tag, state, reason ?? null]),
      result.flags || [],
      result.health ?? null,
    ]);
  }
  function schedule() {
    if (timeLeft >= interval) {
      timeLeft -= interval;
      setTimeout(check, interval);
    } else {
      retry.textContent = 'Automatic checks paused. Use Check status to get the latest result.';
    }
  }
  async function check() {
    if (document.hidden) return schedule();
    try {
      const response = await window.fetch(panel.dataset.statusUrl, {
        credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.timeout(interval),
      });
      if (response.status === 429) {
        retry.textContent = 'Status checks are temporarily limited. Try Check status in a moment.';
        return;
      }
      if (response.ok) {
        const result = await response.json();
        if (result.seed === panel.dataset.seed && snapshot(result) !== initial) {
          location.reload();
          return;
        }
      }
    } catch {
      // Keep displaying the last server-rendered status if a check times out.
    }
    schedule();
  }
  schedule();
})();
`;

export function submitPage(r: Req): { body: string; cookie?: string; script?: string; status?: number } {
  if (r.session === null) {
    return { body: `<section class="panel narrow"><h1>Submit a seed</h1>
<p class="lead">Publish a Tomato library from your Git repository. A free account with a verified email address is required.</p>
<div class="inline"><a class="button" href="/signup">Create an account</a><a class="button secondary" href="/signin">Sign in</a></div></section>` };
  }
  const username = esc(r.session.username);
  const siteKey = r.svc.settings.get('turnstile.site_key');
  if (siteKey === '') {
    return { body: '<section class="panel narrow"><h1>Submit a seed</h1><p>The human check is temporarily unavailable. Please try again later.</p></section>', status: 503 };
  }
  const csrf = r.csrf();
  const gitMax = r.svc.settings.get('git_url_max_chars');
  const subdirMax = r.svc.settings.get('subdir_max_chars');
  return {
    ...(csrf.cookie === null ? {} : { cookie: csrf.cookie }),
    script: SUBMIT_SCRIPT,
    body: `<section class="detail-heading"><p class="breadcrumbs"><a href="/account/seeds">Your seeds</a></p>
<h1>Submit a seed</h1><p class="lead">Register your Git repository once. The registry checks your release tags and lists verified versions.</p></section>
<div class="submit-grid"><section class="panel" aria-label="Seed submission">
<form id="seed-submission" method="post" action="/api/v1/seeds" data-owner="${username}">
${csrfField(csrf.value)}
<label for="name">Seed name</label><input id="name" name="name" required maxlength="${SEED_NAME_MAX}" pattern="[a-z][a-z0-9_\\-]*" spellcheck="false" autocapitalize="none" aria-describedby="name-help" placeholder="my_library">
<small id="name-help" class="note">Your manifest must use <code>${username}/SEED_NAME</code> in <code>[seed]</code>. Use lowercase letters, digits, hyphens or underscores, starting with a letter.</small>
<label for="git">Git repository URL</label><input id="git" name="git" required maxlength="${gitMax}" spellcheck="false" autocapitalize="none" aria-describedby="git-help" placeholder="https://git.example.org/${username}/my-library">
<small id="git-help" class="note">Use a public Git repository the registry can read over HTTPS.</small>
<details><summary>Repository options</summary>
<label for="subdir">Seed directory <small>(optional)</small></label><input id="subdir" name="subdir" maxlength="${subdirMax}" aria-describedby="subdir-help" placeholder="packages/my-library">
<small id="subdir-help" class="note">A relative path to the directory containing <code>tomato.toml</code>. Leave blank if it is at the root.</small>
<label for="read">HTTPS read URL <small>(optional)</small></label><input id="read" name="read" type="url" maxlength="${gitMax}" aria-describedby="read-help">
<small id="read-help" class="note">Provide this if the Git URL your users clone differs from the public HTTPS URL the registry reads.</small></details>
${turnstileWidget(r.nonce, siteKey, 'list_seed')}
<noscript><p class="err">Enable JavaScript to complete the human check and submit a seed.</p></noscript>
<p class="err form-error" id="submit-error" role="alert" tabindex="-1" hidden></p>
<button type="submit">Submit seed</button>
</form></section>
<aside class="panel" aria-labelledby="first-release"><h2 id="first-release">Prepare your first release</h2>
<ol class="compact">
<li>Set the seed name and version in <code>tomato.toml</code>.</li>
<li>Push a matching Git tag, such as <code>v1.0.0</code> for version <code>1.0.0</code>.</li>
<li>Submit the repository and check its status. It appears in Browse when a version is in the signed index.</li>
</ol><p><a href="${MANIFEST_GUIDE}">Manifest reference</a> · <a href="${REGISTRY_GUIDE}">Registry guide</a></p></aside></div>`,
  };
}

const TAG_REASONS = new Map([
  ['manifest_name_mismatch', 'The name in tomato.toml differs from the registered seed name.'],
  ['manifest_version_mismatch', 'The version in tomato.toml differs from the Git tag.'],
  ['not_a_seed', 'The tag has no usable seed manifest in the selected directory.'],
  ['host_unavailable', 'The registry could not read the Git repository.'],
  ['host_unsupported', 'The Git host did not support the registry’s read protocol.'],
  ['conflict', 'Two tags for the same version point to different commits.'],
]);

function tagRow(tag: Tag): string {
  const reason = tag.reason ? TAG_REASONS.get(tag.reason) ?? tag.reason : '';
  return `<tr><th scope="row"><code>${esc(tag.tag)}</code></th><td>${esc(tag.state.replaceAll('_', ' '))}</td><td>${reason ? esc(reason) : '—'}</td></tr>`;
}

export function authorStatusPage(d: SeedDetail, pollMs: number, pollForMs: number, csrf: string): { body: string; script?: string } {
  const indexed = includedInIndex(d);
  const waiting = !indexed && (d.status === 'pending' || d.status === 'active');
  const tags = d.tags ?? [];
  const snapshot = [d.status, d.index_serial ?? null, tags.map(({ tag, state, reason }) => [tag, state, reason ?? null]), d.flags ?? [], d.health ?? null];
  const poll = waiting ? ` data-status-url="${seedApiPath(d.seed)}" data-seed="${esc(d.seed)}" data-poll-ms="${pollMs}" data-poll-for-ms="${pollForMs}" data-snapshot="${esc(JSON.stringify(snapshot))}"` : '';
  const state = indexed ? 'In the signed index' : d.status === 'active' ? 'Awaiting index publication' : lifecycle(d.status);
  const advice = tags.some((tag) => tag.state === 'rejected' || tag.state === 'conflict')
    ? '<p>Check the tag reasons below. For a rejected tag, correct the manifest and push a new version tag.</p>'
    : tags.length === 0 && waiting ? '<p>Push a tag such as <code>v1.0.0</code> with the same version and seed name in <code>tomato.toml</code>.</p>' : '';
  return {
    ...(waiting ? { script: STATUS_SCRIPT } : {}),
    body: `<section class="detail-heading"><p class="breadcrumbs"><a href="/account/seeds">Your seeds</a></p>
<h1>${esc(d.seed)}</h1><p class="lead">Submission status</p></section>
<div class="stack narrow"><section class="panel"${poll}>
<h2>${state}</h2>
${indexed ? `<p>Published in index serial <code>${d.index_serial}</code>.</p><p><a class="button" href="${seedPath(d.seed)}">View public seed</a></p>` : ''}
${d.git ? `<p>Repository ${externalGit(d.git)}</p>` : ''}
${d.last_poll_at == null ? '' : `<p>Last repository check ${dateLabel(d.last_poll_at)}</p>`}
${d.health === 'failing' || d.health === 'warned' ? '<p>The last repository check failed. The registry will retry.</p>' : ''}
${advice}
${(waiting || indexed) ? `<div class="inline status-actions">
<a class="button secondary" href="${statusPath(d.seed)}">Check status</a>
<form method="post" action="${statusPath(d.seed)}/refresh">${csrfField(csrf)}<button class="secondary" type="submit">Check repository for new tags</button></form></div>` : ''}
${waiting ? '<p class="note" id="status-refresh-note" role="status"></p>' : ''}
</section>
${d.flags?.length ? `<section class="panel"><h2>Repository checks</h2><ul class="compact">${d.flags.map((flag) => `<li>${esc(TAG_REASONS.get(flag) ?? flag.replaceAll('_', ' '))}</li>`).join('')}</ul></section>` : ''}
<section class="panel"><h2>Release tags</h2>${tags.length === 0 ? '<p class="empty">No release tags have been found yet.</p>' : `<div class="table-scroll"><table><thead><tr><th scope="col">Tag</th><th scope="col">State</th><th scope="col">Reason</th></tr></thead><tbody>${tags.map(tagRow).join('')}</tbody></table></div>`}</section>
${d.notices?.length ? `<section class="panel"><h2>Owner notices</h2><ul class="compact">${d.notices.map((notice) => `<li>${esc(notice.kind.replaceAll('_', ' '))} · ${esc(notice.status)} · ${dateLabel(notice.last_sent_at)}</li>`).join('')}</ul></section>` : ''}
${indexed && d.latest ? `<p><a href="/account/names?seed=${encodeURIComponent(d.seed)}">Request a short name</a></p>` : ''}</div>`,
  };
}
