import { esc } from '../html';
import { SEED_NAME_MAX, USERNAME_MAX } from '../../rules/names';
import { nextLink, seedPath, statusPath } from './layout';
import type { Catalog, MySeeds, SeedStatus } from './api';

export function catalogPage(result: Catalog, q: string): string {
  const entries = result.seeds.map((seed) => `<li class="seed-row">
<div class="row-head"><div class="inline"><h3><a href="${seedPath(seed.seed)}">${esc(seed.seed)}</a></h3>
${seed.short_name ? `<span class="pill">${esc(seed.short_name)}</span>` : ''}
${seed.owner.verified ? '<span class="pill pill-good">Verified owner</span>' : ''}
${seed.health === 'unreachable' ? '<span class="pill pill-warn">Repository unreachable</span>' : ''}</div>
<div class="inline">${seed.latest ? `<span class="pill">v${esc(seed.latest)}</span>` : ''}
${seed.license ? `<small>${esc(seed.license)}</small>` : ''}</div></div>
${seed.description ? `<p>${esc(seed.description)}</p>` : ''}</li>`).join('');
  return `<section class="intro"><h1>Tomato Seeds</h1>
<p class="lead">Find and share libraries for the Tomato programming language.</p>
<form class="search" action="/seeds" method="get" role="search">
<div><label for="q">Search seed names</label><input id="q" name="q" type="search" maxlength="${USERNAME_MAX + 1 + SEED_NAME_MAX}" value="${esc(q)}" placeholder="owner/name"></div>
<button type="submit">Search</button></form></section>
<section aria-labelledby="listed-seeds"><div class="section-head"><h2 id="listed-seeds">${q ? 'Search results' : 'Browse seeds'}</h2>
${q ? '<a href="/seeds">Clear search</a>' : ''}</div>
${entries ? `<ul class="seed-list" role="list">${entries}</ul>` : `<div class="panel empty">${q ? 'No seeds match this search.' : 'There are no listed seeds yet. <a href="/submit">Submit a seed</a> from your Git repository.'}</div>`}
${nextLink('/seeds', result.next, q ? { q } : {})}</section>`;
}

export function lifecycle(status: SeedStatus): string {
  switch (status) {
    case 'active': return 'Check publication status';
    case 'pending': return 'Pending verification or publication';
    case 'suspended': return 'Suspended';
    case 'withdrawn': return 'Withdrawn';
    case 'taken_down': return 'Taken down';
  }
}

export function mySeedsPage(result: MySeeds): string {
  const entries = result.seeds.map((seed) => `<li class="seed-row"><div class="row-head">
<h3><a href="${statusPath(seed.seed)}">${esc(seed.seed)}</a></h3><span class="pill">${lifecycle(seed.status)}</span></div></li>`).join('');
  return `<section class="intro"><p class="breadcrumbs"><a href="/account">Account</a></p><h1>Your seeds</h1>
<p class="lead">${esc(result.username)} has used ${result.cap.used} of ${result.cap.limit} seed slots.</p>
<div class="inline"><a class="button" href="/submit">Submit a seed</a><a href="/account/verification">Request manual verification</a></div></section>
${entries ? `<ul class="seed-list narrow" role="list">${entries}</ul>` : '<p class="panel narrow empty">Your submitted seeds will appear here.</p>'}
${nextLink('/account/seeds', result.next)}`;
}
