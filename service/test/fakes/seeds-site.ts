// A local Stage 7 contract fixture. Only tests and the offline browser preview import this module.
import type { AppContext } from '../../src/app';
import { ApiError, json } from '../../src/errors';
import type { Router } from '../../src/router';
import { mountRoutes, type Req } from '../../src/routes/guard';
import type { Catalog, Dependents, MySeeds, SeedDetail, SeedSummary, Version } from '../../src/web/seeds/api';

export const EXAMPLE_SEED = 'garden-labs/pathmatch';
const AT = 1_795_996_800;
const OWNER = { username: 'garden-labs', verified: true, created_at: AT - 86_400 };
const GIT = 'https://git.example.org/garden-labs/pathmatch';
const DESCRIPTION = 'Match file paths with glob patterns. Supports recursive matching and literal paths.';

function sampleVersion(version: string, text: string): Version {
  return {
    version, status: 'listed', pre: false, yanked: false, yank: null, tag_moved: false,
    published_at: AT, listed_at: AT, index_serial: 42, tag: 'v' + version,
    commit: '91fb681d3bf9da62173dc07421348be534af2088',
    tree: 'git-sha1:dc0e45b87ecc7134b5cdc3cefdf89b11bbb9b736',
    modules: ['pathmatch'], tomato_min: '1.0.0', license: 'MIT', targets: null, description: DESCRIPTION,
    notes: 'Improve recursive matching in nested directories.', notes_source: 'CHANGELOG.md',
    requires: {}, requires_test: { 'garden-labs/spellgrid': '1.0.0' },
    page_text: { source: version === '1.0.0' ? 'README.md' : 'SEED.md', markdown: text, truncated: false },
  };
}

const versions = [
  sampleVersion('1.4.2', "## Match a path\n\nUse **pathmatch** to filter a directory tree before reading files.\n\n```tomato\nimport pathmatch\n```\n\n### Patterns\n\n- `*.tom` matches files in the current directory.\n- `src/**/*.tom` also matches files in subdirectories."),
  sampleVersion('1.2.0', '## Intermediate release\n\nThis is the text for 1.2.0.'),
  sampleVersion('1.0.0', '## First release\n\nThis is the original README.'),
];

const staticSeeds: SeedSummary[] = [
  { seed: EXAMPLE_SEED, owner: OWNER, latest: '1.4.2', short_name: 'pathmatch', description: DESCRIPTION, license: 'MIT', health: 'ok' },
  { seed: 'garden-labs/spellgrid', owner: OWNER, latest: '1.0.0', short_name: null, description: 'Build and test word grids with a small set of reusable functions.', license: 'MIT', health: 'ok' },
  { seed: 'kite-tools/termgrid', owner: { username: 'kite-tools', verified: false }, latest: '0.9.1', short_name: null, description: 'Lay out columns and tables in a terminal, including wide characters.', license: 'Apache-2.0', health: 'ok' },
  { seed: 'orchard-tools/grove', owner: { username: 'orchard-tools', verified: false }, latest: '2.0.0', short_name: null, description: 'Read and write tree-shaped data with typed helpers.', license: 'MIT', health: 'ok' },
];

export function mountSeedFixtures(router: Router<AppContext>) {
  const submitted = new Map<string, SeedDetail>();
  const captured: { path: string; body: unknown; csrf: string | null }[] = [];
  const storedSeed = (seed: string) => {
    const draft = submitted.get(seed);
    if (draft !== undefined) return draft;
    const summary = staticSeeds.find((candidate) => candidate.seed === seed);
    if (summary === undefined) throw new ApiError(404, 'not_found', 'No such seed.');
    const rich = seed === EXAMPLE_SEED ? versions : [sampleVersion(summary.latest ?? '1.0.0', 'Documentation for this seed.')];
    const latest = rich[0] as Version;
    return {
      ...summary, status: 'active', git: seed === EXAMPLE_SEED ? GIT : 'https://git.example.org/' + seed,
      subdir: null, first_listed_at: AT, last_ok_poll_at: AT, index_serial: 42,
      latest_version: latest, versions: rich, page_text: latest.page_text ?? null,
      dependents_count: seed === EXAMPLE_SEED ? 1 : 0, test_only_count: 0,
    } satisfies SeedDetail;
  };
  const full = (r: Req) => r.params.owner + '/' + r.params.name;

  const read = (pattern: string, handle: (r: Req) => unknown) => ({
    method: 'GET' as const, pattern, kind: 'api' as const, auth: 'none' as const, stateChanging: false, csrf: 'none' as const, rate: [],
    handler: async (r: Req) => json(handle(r)),
  });

  mountRoutes(router, [
    read('/api/v1/seeds', (r): Catalog => {
      const q = (r.url.searchParams.get('q') ?? '').toLowerCase();
      const after = r.url.searchParams.get('after') ?? '';
      const published = [...submitted.values()].filter((d) => d.index_serial != null).map((d): SeedSummary => ({
        seed: d.seed, owner: d.owner ?? OWNER, description: d.description ?? null, latest: d.latest ?? null,
        short_name: null, health: 'ok', license: d.license ?? null,
      }));
      const matches = [...staticSeeds, ...published].filter((d) => d.seed > after && d.seed.includes(q)).sort((a, b) => a.seed.localeCompare(b.seed));
      const page = matches.slice(0, 4);
      return { seeds: page, next: matches.length > page.length ? page.at(-1)?.seed ?? null : null };
    }),
    read('/api/v1/seeds/:owner/:name', (r): SeedDetail => {
      const seed = storedSeed(full(r));
      if (r.session?.username === r.params.owner) return seed;
      const { tags: _tags, notices: _notices, flags: _flags, ...publicSeed } = seed;
      return seed.index_serial == null ? { seed: seed.seed, status: seed.status, index_serial: null } : publicSeed;
    }),
    read('/api/v1/seeds/:owner/:name/versions/:version', (r): Version => {
      const version = storedSeed(full(r)).versions?.find((v) => v.version === r.params.version);
      if (version === undefined) throw new ApiError(404, 'not_found', 'No such version.');
      return version;
    }),
    read('/api/v1/seeds/:owner/:name/dependents', (r): Dependents => ({
      seed: full(r), count: 1, test_only_count: 0, dependents: [{ seed: 'garden-labs/spellgrid', version: '1.0.0', kind: 'seeds' }], next: null,
    })),
    {
      ...read('/api/v1/me', (r): MySeeds => ({
        username: r.session?.username ?? '',
        cap: { used: submitted.size, limit: 25 },
        seeds: [...submitted.values()].filter((d) => d.owner?.username === r.session?.username).map((d) => ({ seed: d.seed, status: d.status, flags: d.flags ?? [] })),
        next: null,
      })),
      auth: 'session',
    },
    read('/api/v1/names', () => ({ names: [] })),
    {
      method: 'POST', pattern: '/api/v1/seeds/:owner/:name/refresh', kind: 'api', auth: 'session', stateChanging: true, csrf: 'session',
      rate: [{ setting: 'rate.list_seed_per_account_per_day', per: 'account', windowS: 86_400 }],
      async handler(r) {
        if (r.session?.username !== r.params.owner) throw new ApiError(404, 'not_found', 'No such seed.');
        const seed = storedSeed(full(r));
        return json({ seed: seed.seed, status: 'pending', status_url: '/api/v1/seeds/' + seed.seed }, 202);
      },
    },
    {
      method: 'POST', pattern: '/api/v1/seeds', kind: 'api', auth: 'session', stateChanging: true, csrf: 'session',
      rate: [{ setting: 'rate.list_seed_per_account_per_day', per: 'account', windowS: 86_400 }],
      bodyMax: 'body_max.seeds',
      async handler(r) {
        const owner = r.session?.username ?? '';
        const { name, git } = r.body;
        if (typeof name !== 'string' || typeof git !== 'string' ||
            r.request.headers.get('content-type') !== 'application/json' ||
            r.body['cf-turnstile-response'] !== 'local-human-check') {
          throw new ApiError(400, 'bad_request', 'Expected JSON seed submission with a local human check.');
        }
        const seed = owner + '/' + name;
        if (submitted.has(seed)) throw new ApiError(409, 'seed_exists', 'This seed already exists.');
        captured.push({ path: r.url.pathname, body: r.body, csrf: r.request.headers.get('x-csrf-token') });
        submitted.set(seed, { seed, status: 'pending', git, index_serial: null,
          owner: { username: owner, verified: false, created_at: AT }, tags: [] });
        return json({ seed, status: 'pending', status_url: '/api/v1/seeds/' + seed }, 202);
      },
    },
  ]);
  return {
    captured,
    record(seed: string) {
      const draft = submitted.get(seed);
      if (draft === undefined) throw new Error('Submit first.');
      const version = draft.tags?.length ? '1.0.1' : '1.0.0';
      draft.status = 'active';
      draft.tags = [...(draft.tags ?? []), { tag: 'v' + version, version, state: 'recorded', reason: null }];
    },
    publish(seed: string) {
      const draft = submitted.get(seed);
      if (draft === undefined || draft.status !== 'active') throw new Error('Record first.');
      draft.index_serial = 43;
      draft.latest = draft.tags?.at(-1)?.version ?? '1.0.0';
      draft.latest_version = { ...sampleVersion(draft.latest, 'A new seed from this local submission.'), index_serial: 43 };
      draft.versions = [draft.latest_version];
    },
    delayReason(seed: string) {
      const draft = submitted.get(seed);
      if (draft === undefined) throw new Error('Submit first.');
      draft.tags = [{ tag: 'v1.0.0', version: '1.0.0', state: 'rejected', reason: 'manifest_name_mismatch' }];
    },
  };
}
