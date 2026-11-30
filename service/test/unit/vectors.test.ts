// The TypeScript rules against the vectors that tools/make-vectors.mjs made from the repository's own Tomato code
// (compiler/src/manifest.tom, index.tom, modnames.tom) and from the independent Tomato implementations named in each file's `made_by`.
// Both directions: every accepted case must be accepted, every refused case refused (with the Tomato code's own message where it has one).
import { describe, expect, it } from 'vitest';
import fullNames from '../vectors/full-names.json';
import oneEdit from '../vectors/one-edit.json';
import seedNames from '../vectors/seed-names.json';
import skeletons from '../vectors/skeleton.json';
import tags from '../vectors/tags.json';
import usernames from '../vectors/usernames.json';
import versionOrder from '../vectors/version-order.json';
import versions from '../vectors/versions.json';
import { compareVersions, fullNameProblem, handleProblem, oneEditApart, ownerProblem, parseTag, plannedModuleProblem, registrySeedNameVerdict, sameLine, seedNameProblem, skeleton, versionProblem } from '../../src/rules';

describe('vector files', () => {
  it.each([
    ['usernames', usernames],
    ['seed names', seedNames],
    ['versions', versions],
    ['tags', tags],
    ['skeleton', skeletons],
  ])('%s has at least 200 cases', (_n, f) => {
    expect(f.cases.length).toBeGreaterThanOrEqual(200);
    expect(f.count).toBe(f.cases.length);
    expect(f.made_by.length).toBeGreaterThan(10);
  });
  it('has both accepted and refused cases in each', () => {
    expect(usernames.cases.some((c) => c.handle_problem === '')).toBe(true);
    expect(usernames.cases.some((c) => c.handle_problem !== '')).toBe(true);
    expect(seedNames.cases.some((c) => c.registry === '')).toBe(true);
    expect(seedNames.cases.some((c) => c.registry !== '')).toBe(true);
    expect(tags.cases.some((c) => c.counts)).toBe(true);
    expect(tags.cases.some((c) => !c.counts)).toBe(true);
  });
});

describe('usernames (compiler/src/manifest.tom handle_problem, index.tom owner_problem)', () => {
  it.each(usernames.cases.map((c) => [JSON.stringify(c.name), c] as const))('%s', (_n, c) => {
    expect(handleProblem(c.name)).toBe(c.handle_problem);
    expect(ownerProblem(c.name)).toBe(c.owner_problem);
  });
});

describe('seed names', () => {
  it.each(seedNames.cases.map((c) => [JSON.stringify(c.name), c] as const))('%s', (_n, c) => {
    expect(seedNameProblem(c.name)).toBe(c.seed_name_problem);
    // the manifest reader's name_problem: refused exactly when the shape or the planned-module rule refuses
    const planned = c.seed_name_problem === '' ? plannedModuleProblem(c.name) : '';
    expect(c.manifest_name_problem === '').toBe(c.seed_name_problem === '' && planned === '');
    if (c.seed_name_problem === '' && planned !== '') expect(planned).toBe(c.manifest_name_problem);
    expect(registrySeedNameVerdict(c.name)).toBe(c.registry);
  });
});

describe('full names (index.tom full_name_problem)', () => {
  it.each(fullNames.cases.map((c) => [JSON.stringify(c.full), c] as const))('%s', (_n, c) => {
    expect(fullNameProblem(c.full)).toBe(c.full_name_problem);
  });
});

describe('versions (manifest.tom version_problem)', () => {
  it.each(versions.cases.map((c) => [`${JSON.stringify(c.text)} full=${c.full}`, c] as const))('%s', (_n, c) => {
    expect(versionProblem(c.text, c.full)).toBe(c.problem);
  });
});

describe('version order (manifest.tom compare_versions and same_line)', () => {
  it('agrees on every pair', () => {
    const wrong: string[] = [];
    for (const c of versionOrder.cases) {
      if (compareVersions(c.a, c.b) !== c.cmp || sameLine(c.a, c.b) !== c.same_line) wrong.push(`${c.a} ${c.b}`);
    }
    expect(wrong).toEqual([]);
    expect(versionOrder.cases.length).toBeGreaterThan(1000);
  });
});

describe('tag grammar (architecture 4.2)', () => {
  it.each(tags.cases.map((c) => [JSON.stringify(c.tag), c] as const))('%s', (_n, c) => {
    const parsed = parseTag(c.tag);
    expect(parsed !== null).toBe(c.counts);
    if (parsed !== null) {
      expect(parsed.version.version).toBe(c.version);
      expect(parsed.version.pre !== null).toBe(c.pre);
    }
  });
  it('v1.2.0 and 1.2.0 are the same version; -rc.1, +b, v01.2.0 and 1.2 are ignored', () => {
    expect(parseTag('v1.2.0')?.version.version).toBe('1.2.0');
    expect(parseTag('1.2.0')?.version.version).toBe('1.2.0');
    expect(parseTag('v1.2.0-pre.3')?.version.pre).toBe(3);
    for (const t of ['v1.2.0-rc.1', 'v1.2.0+b', 'v01.2.0', '1.2', 'latest']) expect(parseTag(t)).toBeNull();
  });
});

describe('skeleton (design 1.2)', () => {
  it.each(skeletons.cases.map((c) => [JSON.stringify(c.name), c] as const))('%s', (_n, c) => {
    expect(skeleton(c.name)).toBe(c.skeleton);
  });
});

describe('one edit apart', () => {
  it('agrees with the edit-distance table on every pair', () => {
    const wrong: string[] = [];
    for (const c of oneEdit.cases) if (oneEditApart(c.a, c.b) !== c.one_edit) wrong.push(`${c.a} ${c.b}`);
    expect(wrong).toEqual([]);
  });
});
