import { fullNameProblem } from '../../rules/names';
import { esc } from '../html';
import { includedInIndex, withQuery, type Dependents, type PageText, type SeedDetail, type Version } from './api';
import { lifecycle } from './catalog';
import { dateLabel, externalGit, nextLink, seedPath, statusPath, versionPath } from './layout';
import { renderMarkdown } from './markdown';

function badge(label: string, tone = ''): string {
  return `<span class="pill${tone ? ' pill-' + tone : ''}">${esc(label)}</span>`;
}

function item(label: string, value: string): string {
  return `<div><dt>${esc(label)}</dt><dd>${value}</dd></div>`;
}

function hash(value: string): string {
  return `<code>${esc(value)}</code>`;
}

function panel(title: string, body: string): string {
  return `<section class="panel"><h2>${esc(title)}</h2>${body}</section>`;
}

export function seedLink(seed: string): string {
  return fullNameProblem(seed) === '' ? `<a href="${seedPath(seed)}">${esc(seed)}</a>` : esc(seed);
}

function requires(name: string, deps: Record<string, string> | undefined): string {
  const entries = Object.entries(deps ?? {});
  return `<h3>${esc(name)}</h3>${entries.length === 0 ? '<p class="note">None</p>' : `<ul class="compact">${entries.map(([seed, min]) => `<li>${seedLink(seed)} <code>≥ ${esc(min)}</code></li>`).join('')}</ul>`}`;
}

function docs(page: PageText | null | undefined): string {
  if (page == null) return panel('Documentation', '<p class="empty">This version has no page text.</p>');
  return panel('Documentation', `<p class="note">From <code>${esc(page.source)}</code>${page.truncated ? ' · shortened by the registry' : ''}</p><div class="prose">${renderMarkdown(page.markdown)}</div>`);
}

function versionBadges(v: Version): string {
  return [
    v.pre === true ? badge('Pre-release') : '',
    v.yanked ? badge(v.yank ? 'Yanked · ' + v.yank.kind : 'Yanked', 'warn') : '',
    v.tag_moved ? badge('Tag moved', 'warn') : '',
    v.index_serial == null ? badge('Awaiting index') : '',
  ].join('');
}

function versionHistory(d: SeedDetail): string {
  const rows = (d.versions ?? []).filter((v) => v.index_serial != null).map((version) => `<li class="seed-row"><div class="row-head">
<h3><a href="${versionPath(d.seed, version.version)}">v${esc(version.version)}</a></h3>
<div class="inline">${versionBadges(version)}<small>${dateLabel(version.published_at)}</small></div></div></li>`).join('');
  const next = d.versions_next ? `<p><a rel="next" href="${esc(withQuery(seedPath(d.seed), { versions_after: d.versions_next }))}#versions">More versions →</a></p>` : '';
  return `<section class="panel" id="versions"><h2>Versions</h2>${rows ? `<ul class="seed-list" role="list">${rows}</ul>` : '<p class="empty">No published versions on this page.</p>'}${next}</section>`;
}

function metadata(d: SeedDetail, v: Version | undefined): string {
  const owner = d.owner;
  return panel('Seed information', `<dl>
${owner ? item('Owner', esc(owner.username) + (owner.verified ? ' ' + badge('Verified', 'good') : '')) : ''}
${owner?.created_at == null ? '' : item('Owner joined', dateLabel(owner.created_at))}
${d.git ? item('Repository', externalGit(d.git)) : ''}
${d.subdir ? item('Seed directory', hash(d.subdir)) : ''}
${v?.commit ? item('Repository agrees', `Manifest at ${hash(v.commit)} names ${hash(d.seed)} and version ${hash(v.version)}.`) : ''}
${(v?.license ?? d.license) ? item('License', esc(v?.license ?? d.license ?? '')) : ''}
${v?.tomato_min ? item('Minimum Tomato version', hash(v.tomato_min)) : ''}
${v ? item('Targets', v.targets?.length ? esc(v.targets.join(', ')) : 'Not stated') : ''}
${v?.published_at == null ? '' : item('Commit date', dateLabel(v.published_at))}
${v?.listed_at == null ? '' : item('Listed on', dateLabel(v.listed_at))}
${d.last_ok_poll_at == null ? '' : item('Last successful repository check', dateLabel(d.last_ok_poll_at))}
${d.unreachable_since == null ? '' : item('Unreachable since', dateLabel(d.unreachable_since))}
${v?.commit ? item('Commit', hash(v.commit)) : ''}
${v?.tree ? item('Git tree', hash(v.tree)) : ''}
${v?.hash ? item('Seed hash', hash(v.hash)) : ''}
</dl>`);
}

function install(d: SeedDetail, v: Version, pinned: boolean): string {
  const cmd = 'tomato seed add ' + d.seed + (pinned ? '@' + v.version : '');
  const modules = (v.modules ?? []).map((mod) => `import ${mod}`).join('\n');
  return panel('Install', `<pre><code>${esc(cmd)}</code></pre>
${modules === '' ? '' : `<h3>Modules</h3><pre><code>${esc(modules)}</code></pre>`}`);
}

function usedBy(d: SeedDetail): string {
  return panel('Used by', `<p>${d.dependents_count ?? 0} runtime · ${d.test_only_count ?? 0} test-only</p>
${(d.dependents_count ?? 0) + (d.test_only_count ?? 0) > 0 ? `<a href="${seedPath(d.seed)}/dependents">See dependents</a>` : ''}`);
}

export function detailPage(d: SeedDetail, owner: boolean, selected?: Version): string {
  const seed = esc(d.seed);
  const breadcrumbs = `<p class="breadcrumbs"><a href="/seeds">Browse</a>${selected === undefined ? '' : ` / ${seedLink(d.seed)}`}</p>`;
  if (d.status === 'taken_down') {
    return `${breadcrumbs}<h1>${seed}</h1>${panel('Taken down', d.kind ? `<p>${esc(d.kind === 'legal' ? 'Legal' : 'Abuse')}</p>` : '')}`;
  }
  if (!includedInIndex(d)) {
    return `${breadcrumbs}<h1>${seed}</h1>${panel(d.status === 'active' ? 'Awaiting index publication' : lifecycle(d.status),
      owner ? `<p><a href="${statusPath(d.seed)}">View submission status</a></p>` : '')}`;
  }
  const latest = d.latest_version?.index_serial != null && !d.latest_version.yanked
    ? d.latest_version
    : (d.versions ?? []).find((item) => item.version === d.latest && item.index_serial != null && !item.yanked);
  const v = selected ?? latest;
  const pendingVersion = selected !== undefined && (selected.status !== 'listed' || selected.index_serial == null);
  const description = selected === undefined ? latest?.description ?? (latest ? d.description : null) : selected.description;
  const title = selected === undefined ? seed : `${seed} <small>v${esc(selected.version)}</small>`;
  const heading = `<div class="detail-heading">${breadcrumbs}<h1>${title}</h1>
<div class="inline">${d.short_name ? badge(d.short_name) : ''}
${v ? versionBadges(v) : ''}${d.health === 'unreachable' ? badge('Repository unreachable', 'warn') : ''}
${selected === undefined && latest ? badge('Latest v' + latest.version) : ''}</div>
${description ? `<p class="lead">${esc(description)}</p>` : ''}</div>`;
  if (pendingVersion) {
    const rejected = selected.status === 'rejected';
    return heading + panel(rejected ? 'Version rejected' : 'Version awaiting publication', rejected && owner && selected.reason ? `<p>${hash(selected.reason)}</p>` : '');
  }
  const pageText = selected === undefined ? latest?.page_text ?? (latest ? d.page_text : null) : selected.page_text;
  const reportQuery = { seed: d.seed, version: selected?.version ?? null };
  return `${heading}<div class="details-grid"><div class="stack">
${v?.yanked ? panel('This version was yanked', v.yank?.reason ? `<p>${esc(v.yank.reason)}</p>` : '') : ''}
${docs(pageText)}
${v?.notes ? panel('Release notes', `${v.notes_source ? `<p class="note">From ${esc(v.notes_source)}</p>` : ''}<pre><code>${esc(v.notes)}</code></pre>`) : ''}
${v ? panel('Dependencies', requires('Runtime dependencies', v.requires) + requires('Test dependencies', v.requires_test)) : ''}
${versionHistory(d)}</div><aside class="stack" aria-label="Seed metadata">
${v && !v.yanked && v.index_serial != null ? install(d, v, selected !== undefined || v.pre === true) : ''}
${metadata(d, v)}${usedBy(d)}
<div class="inline">${owner ? `<a href="${statusPath(d.seed)}">Manage this seed</a>` : ''}<a href="${esc(withQuery('/report', reportQuery))}">Report a problem</a></div>
</aside></div>`;
}

export function dependentsPage(result: Dependents): string {
  const results = result.dependents.map((d) => `<li class="seed-row"><div class="row-head">
<h3><a href="${versionPath(d.seed, d.version)}">${esc(d.seed)}</a></h3><span class="pill">${d.kind === 'test' ? 'Tests' : 'Runtime'}</span></div></li>`).join('');
  return `<section class="intro"><p class="breadcrumbs">${seedLink(result.seed)}</p><h1>Used by</h1>
<p class="lead">${result.count} runtime · ${result.test_only_count} test-only</p></section>
${results ? `<ul class="seed-list narrow" role="list">${results}</ul>` : '<p class="panel narrow empty">No dependents on this page.</p>'}
${nextLink(seedPath(result.seed) + '/dependents', result.next)}`;
}
