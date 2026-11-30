// Usernames and seed names: the port of compiler/src/manifest.tom (`handle_problem`, `seed_name_problem`, `name_problem`) and
// compiler/src/index.tom (`owner_problem`, `full_name_problem`). The messages are the Tomato code's own words, so the vectors
// (test/vectors/names.json, made by the repository's own code) compare the whole answer, not only accept or refuse.
//
// The registry-only rules built on top (the skeleton, the reserved words, the std prefix rule, the one-edit flag) are in
// skeleton.ts and reserved.ts; their vectors come from a second, independent Tomato implementation in the generator script.
import { PLANNED_MODULES, STD_MODULES } from './reserved-std';

export const USERNAME_MIN = 2;
export const USERNAME_MAX = 32;
export const SEED_NAME_MAX = 64;

const isLower = (c: string): boolean => c >= 'a' && c <= 'z';
const isDigit = (c: string): boolean => c >= '0' && c <= '9';

/** Every name a seed or an owner cannot take: the modules std has and the ones it keeps. */
export function reservedModules(): readonly string[] {
  return [...STD_MODULES, ...PLANNED_MODULES];
}

/** Why `owner` is not a registry username, '' when it is (design 1.2): `[a-z][a-z0-9-]{1,31}`, not local, std, tomato or a std name. */
export function handleProblem(owner: string): string {
  if (owner.length < USERNAME_MIN || owner.length > USERNAME_MAX) return 'a username is 2 to 32 characters';
  for (let i = 0; i < owner.length; i++) {
    const c = owner[i] as string;
    if (i === 0 && !isLower(c)) return 'a username starts with a lowercase letter';
    if (!isLower(c) && !isDigit(c) && c !== '-') return 'a username has lowercase letters, digits and hyphens only (a dot would make it a domain)';
  }
  if (owner === 'local' || owner === 'std' || owner === 'tomato' || reservedModules().includes(owner)) return 'that name is reserved';
  return '';
}

/** The same with the dot rule of the index reader (`owner_problem`). */
export function ownerProblem(owner: string): string {
  if (owner.includes('.')) return 'a username has no dot: an owner is a registry username, not a domain';
  return handleProblem(owner);
}

/** Why `name` is not a seed's name, '' when it is: `[a-z][a-z0-9_-]{0,63}`. */
export function seedNameProblem(name: string): string {
  if (name === '' || name.length > SEED_NAME_MAX) return 'a seed name is 1 to 64 characters';
  if (!isLower(name[0] as string)) return 'a seed name starts with a lowercase letter';
  for (const c of name) {
    if (!isLower(c) && !isDigit(c) && c !== '_' && c !== '-') return 'a seed name has lowercase letters, digits, underscores and hyphens only';
  }
  return '';
}

/** The key two names of one owner are the same by (`json-5` and `json_5`). */
export function nameKey(name: string): string {
  return name.replaceAll('-', '_');
}

/** The manifest reader's extra rule: the module name (the name with `-` as `_`) is not one std keeps for later. */
export function plannedModuleProblem(name: string): string {
  const stem = nameKey(name);
  if (PLANNED_MODULES.includes(stem)) {
    return `the module name ${stem} is one the standard library keeps for a module it may add (std/reserved.txt), so a seed cannot provide it: choose another name, such as ${name}_x`;
  }
  return '';
}

/**
 * The registry's rule for a seed's name (design 1.2): the shape, and **no name that is a standard module** (`json`, `math`, ...) for any
 * owner, and nothing beginning `std_` or `builtin`, so today's imports never change meaning when a seed appears. (The compiler refuses a std
 * name where a seed's modules are read, E579, and a planned one in the manifest, E561; the registry refuses both at listing.)
 */
export type SeedNameVerdict = '' | 'shape' | 'planned' | 'std' | 'prefix';

/** Which of the registry's seed-name rules refuses `name`, or '' (the words of the vectors: test/vectors/seed-names.json). */
export function registrySeedNameVerdict(name: string): SeedNameVerdict {
  if (seedNameProblem(name) !== '') return 'shape';
  if (plannedModuleProblem(name) !== '') return 'planned';
  const stem = nameKey(name);
  if (STD_MODULES.includes(stem)) return 'std';
  if (stem.startsWith('std_') || stem.startsWith('builtin')) return 'prefix';
  return '';
}

export function registrySeedNameProblem(name: string): string {
  switch (registrySeedNameVerdict(name)) {
    case '':
      return '';
    case 'shape':
      return seedNameProblem(name);
    case 'planned':
      return plannedModuleProblem(name);
    case 'std':
      return `the module name ${nameKey(name)} is a module of the standard library, so a seed cannot be called that`;
    case 'prefix':
      return 'a seed name cannot begin std_ or builtin';
  }
}

/** The problem with a name `owner/name` of the index, '' when it is fine (`full_name_problem`). */
export function fullNameProblem(full: string): string {
  const parts = full.split('/');
  if (parts.length !== 2) return 'a seed name is owner/name with exactly one slash';
  const owner = parts[0] as string;
  const why = ownerProblem(owner);
  if (why !== '') return `the owner ${owner}: ${why}`;
  return seedNameProblem(parts[1] as string);
}
