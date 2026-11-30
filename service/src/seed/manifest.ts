// The checks of architecture 4.3 on `tomato.toml` at the tag's commit: parsed with a TOML 1.0 library (smol-toml) under a size cap, read
// as DATA only (nothing in it is run). The rules are the compiler's own (docs/manifest.md): `[seed]` and no `[project]`; the keys of `[seed]`
// are `name`, `version`, `tomato`, `description`, `license`, `modules`; the tables are `[seeds]`, `[test-seeds]` (plain `"owner/name" = "1.2.0"`
// forms only: a `git` or `path` form is for a project), `[build]` and `[seed-store]` (checked as tables and ignored). The `.tom` files are NOT
// parsed. Every string is length-capped (section 29): a cap reached is a rejection with its own code, never a cut.
import { parse as parseToml } from 'smol-toml';
import { decodeStrict } from '../git/bytes';
import type { ErrorCode } from '../error-codes';
import { fullNameProblem, nameKey, plannedModuleProblem, registrySeedNameProblem, versionProblem } from '../rules';
import { STD_MODULES, PLANNED_MODULES } from '../rules/reserved-std';

export interface ManifestLimits {
  maxBytes: number;
  descriptionMaxChars: number;
  licenseMaxChars: number;
  stringMaxChars: number;
  depsMax: number;
  modulesMax: number;
  targetsMax: number;
  acceptTargets: boolean;
}

export interface Requirement {
  /** The name as written, `owner/name`. */
  name: string;
  /** The name key: `owner/name` with `-` of the name read as `_` (the index of "used by", section 28). */
  key: string;
  min: string;
}

export interface ParsedManifest {
  name: string;
  version: string;
  tomatoMin: string;
  description: string | null;
  license: string | null;
  modules: string[];
  requires: Requirement[];
  requiresTest: Requirement[];
  targets: string[] | null;
}

export type ManifestResult = { ok: true; manifest: ParsedManifest } | { ok: false; reason: ErrorCode; detail: string };

const TABLES = new Set(['seed', 'seeds', 'test-seeds', 'build', 'seed-store']);
const SEED_KEYS = new Set(['name', 'version', 'tomato', 'description', 'license', 'modules']);
const TARGETS = ['native', 'wasm', 'browser'];

const isTable = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);
const chars = (s: string): number => Array.from(s).length;

export interface ManifestContext {
  /** `owner/name` of the listed seed. */
  seedName: string;
  /** The version the tag names (`1.2.0` for `v1.2.0`). */
  tagVersion: string;
  /** The paths of the files of the seed's folder (for the module check). */
  paths: ReadonlySet<string>;
}

function requirements(table: unknown, where: string, lim: ManifestLimits): { ok: true; list: Requirement[] } | { ok: false; reason: ErrorCode; detail: string } {
  if (table === undefined) return { ok: true, list: [] };
  if (!isTable(table)) return { ok: false, reason: 'manifest_invalid', detail: `[${where}] is a table` };
  const keys = Object.keys(table);
  if (keys.length > lim.depsMax) return { ok: false, reason: 'too_many_dependencies', detail: `[${where}] has more than ${lim.depsMax} entries` };
  const list: Requirement[] = [];
  for (const key of keys) {
    const value = table[key];
    if (chars(key) > lim.stringMaxChars || (typeof value === 'string' && chars(value) > lim.stringMaxChars)) return { ok: false, reason: 'manifest_field_too_long', detail: `a name or version in [${where}] is too long` };
    // a `git` or `path` form is a table: for a project's own use, never for a published seed
    if (isTable(value)) {
      return 'git' in value || 'path' in value
        ? { ok: false, reason: 'unregistered_dependency', detail: `[${where}] uses a git or path form` }
        : { ok: false, reason: 'manifest_invalid', detail: `a requirement in [${where}] is a version string, and [${where}.x] tables are not defined` };
    }
    if (typeof value !== 'string') return { ok: false, reason: 'manifest_invalid', detail: `a requirement in [${where}] is a version string` };
    if (fullNameProblem(key) !== '' || registrySeedNameProblem(key.slice(key.indexOf('/') + 1)) !== '') return { ok: false, reason: 'manifest_invalid', detail: `[${where}] names a seed that no registry lists` };
    if (versionProblem(value, true) !== '') return { ok: false, reason: 'manifest_invalid', detail: `a minimum version in [${where}] is not MAJOR.MINOR.PATCH` };
    const slash = key.indexOf('/');
    list.push({ name: key, key: `${key.slice(0, slash)}/${nameKey(key.slice(slash + 1))}`, min: value });
  }
  list.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { ok: true, list };
}

export function checkManifest(bytes: Uint8Array, ctx: ManifestContext, lim: ManifestLimits): ManifestResult {
  const bad = (reason: ErrorCode, detail: string): ManifestResult => ({ ok: false, reason, detail });
  if (bytes.length > lim.maxBytes) return bad('manifest_too_large', 'tomato.toml is over the size limit');
  const text = decodeStrict(bytes);
  if (text === null || text.includes('\u0000')) return bad('not_text', 'tomato.toml is not valid UTF-8 text');
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(text) as Record<string, unknown>;
  } catch {
    // smol-toml throws a TomlError for bad input; a hostile nesting may throw a RangeError: both are a bad manifest
    return bad('manifest_invalid', 'tomato.toml is not valid TOML');
  }
  const hasProject = 'project' in doc;
  const seed = doc.seed;
  if (seed === undefined) return bad('not_a_seed', hasProject ? 'tomato.toml describes a project, not a seed' : 'tomato.toml has no [seed] table');
  if (hasProject) return bad('manifest_invalid', 'a folder has [project] or [seed], never both');
  for (const key of Object.keys(doc)) if (!TABLES.has(key)) return bad('manifest_invalid', 'tomato.toml has a table or key the manifest does not define');
  if (!isTable(seed)) return bad('manifest_invalid', '[seed] is a table');
  for (const key of Object.keys(seed)) {
    if (!SEED_KEYS.has(key) && !(key === 'targets' && lim.acceptTargets)) return bad('manifest_invalid', `[seed] has a key the manifest does not define`);
  }
  const { name, version, tomato, description, license, modules, targets } = seed as Record<string, unknown>;
  if (typeof name !== 'string' || typeof version !== 'string' || typeof tomato !== 'string') return bad('manifest_invalid', '[seed] needs name, version and tomato as text');
  if (name !== ctx.seedName) return bad('manifest_name_mismatch', 'tomato.toml names another seed than the one listed');
  if (version !== ctx.tagVersion) return bad('manifest_version_mismatch', 'tomato.toml names another version than the tag');
  for (const s of [name, version, tomato]) if (chars(s) > lim.stringMaxChars) return bad('manifest_field_too_long', 'a field of [seed] is too long');
  if (versionProblem(version, true) !== '') return bad('manifest_invalid', 'the version is not MAJOR.MINOR.PATCH');
  if (versionProblem(tomato, false) !== '') return bad('manifest_invalid', 'the tomato minimum is not MAJOR.MINOR or MAJOR.MINOR.PATCH');
  if (description !== undefined && typeof description !== 'string') return bad('manifest_invalid', 'description is text');
  if (license !== undefined && typeof license !== 'string') return bad('manifest_invalid', 'license is text');
  if (typeof description === 'string' && chars(description) > lim.descriptionMaxChars) return bad('manifest_field_too_long', 'the description is too long');
  if (typeof license === 'string' && chars(license) > lim.licenseMaxChars) return bad('manifest_field_too_long', 'the license is too long');

  // modules: the listed ones, else every src/*.tom; each is `stem.tom` or `stem_*.tom` and must exist, and is no std name
  const stem = nameKey(name.slice(name.indexOf('/') + 1));
  let mods: string[];
  if (modules !== undefined) {
    if (!Array.isArray(modules) || modules.some((m) => typeof m !== 'string')) return bad('manifest_invalid', 'modules is a list of text');
    if (modules.length > lim.modulesMax) return bad('too_many_modules', 'more modules than the limit');
    if (modules.some((m) => chars(m as string) > lim.stringMaxChars)) return bad('manifest_field_too_long', 'a module name is too long');
    mods = [...new Set(modules as string[])].sort();
  } else {
    mods = [];
    for (const p of ctx.paths) if (p.startsWith('src/') && p.endsWith('.tom') && !p.slice(4).includes('/')) mods.push(p.slice(4, -4));
    mods.sort();
    if (mods.length > lim.modulesMax) return bad('too_many_modules', 'more modules than the limit');
  }
  if (mods.length === 0) return bad('bad_modules', 'the seed has no modules');
  for (const m of mods) {
    if (m !== stem && !m.startsWith(`${stem}_`)) return bad('bad_modules', 'a module does not fit the seed name: a seed may contain only STEM.tom and STEM_*.tom');
    if (!ctx.paths.has(`src/${m}.tom`)) return bad('bad_modules', 'a listed module has no file');
    if (STD_MODULES.includes(m) || PLANNED_MODULES.includes(m) || plannedModuleProblem(m) !== '') return bad('bad_modules', 'a module has the name of a standard module');
  }

  const seeds = requirements(doc.seeds, 'seeds', lim);
  if (!seeds.ok) return seeds;
  const testSeeds = requirements(doc['test-seeds'], 'test-seeds', lim);
  if (!testSeeds.ok) return testSeeds;
  for (const t of ['build', 'seed-store'] as const) if (doc[t] !== undefined && !isTable(doc[t])) return bad('manifest_invalid', `[${t}] is a table`);

  let targetList: string[] | null = null;
  if (targets !== undefined) {
    if (!Array.isArray(targets) || targets.some((t) => typeof t !== 'string' || !TARGETS.includes(t))) return bad('manifest_invalid', 'targets lists native, wasm or browser');
    if (targets.length > lim.targetsMax) return bad('too_many_targets', 'more targets than the limit');
    targetList = [...new Set(targets as string[])].sort();
  }
  return {
    ok: true,
    manifest: {
      name,
      version,
      tomatoMin: tomato,
      description: typeof description === 'string' ? description : null,
      license: typeof license === 'string' ? license : null,
      modules: mods,
      requires: seeds.list,
      requiresTest: testSeeds.list,
      targets: targetList,
    },
  };
}
