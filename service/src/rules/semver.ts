// Versions: the port of compiler/src/manifest.tom `version_problem` and `compare_versions` (SemVer 2.0 precedence), which the
// vectors of test/vectors/versions.json are made from. The registry lists `MAJOR.MINOR.PATCH` and `-pre.N` only (architecture 4.2);
// the manifest reader accepts any pre-release word, so `versionProblem` is the manifest's rule and `parseRegistryVersion` the registry's.

const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const isLetter = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
const allDigits = (s: string): boolean => s !== '' && [...s].every(isDigit);

function splitVersion(text: string): [string, string] {
  const at = text.indexOf('-');
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
}

/** Why `text` is not a version, '' when it is (the manifest's rule; `full`: MAJOR.MINOR.PATCH is required). Same words as the Tomato code. */
export function versionProblem(text: string, full: boolean): string {
  if (text.includes('+')) return 'there is no +build part: only the numbers and a -pre-release count';
  const [core, pre] = splitVersion(text);
  const nums = core.split('.');
  if (nums.length < 2 || nums.length > 3 || (full && nums.length !== 3)) {
    return full ? 'it needs three numbers, MAJOR.MINOR.PATCH, such as 1.2.0' : 'it needs MAJOR.MINOR or MAJOR.MINOR.PATCH, such as 1.0 or 1.2.0';
  }
  for (const n of nums) {
    if (!allDigits(n) || (n.length > 1 && n[0] === '0')) return 'MAJOR, MINOR and PATCH are whole numbers without a leading zero';
  }
  if (text.includes('-') && pre === '') return 'a pre-release after the hyphen is needed, such as 1.0.0-rc.1';
  if (pre !== '') {
    for (const ident of pre.split('.')) {
      if (ident === '') return 'a pre-release has no empty part';
      for (const c of ident) {
        if (!(isLetter(c) || isDigit(c)) && c !== '-') return 'a pre-release has letters, digits, hyphens and dots only';
      }
      if (allDigits(ident) && ident.length > 1 && ident[0] === '0') return 'a number in a pre-release has no leading zero';
    }
  }
  return '';
}

const part = (nums: string[], i: number): bigint => (i < nums.length ? BigInt(nums[i] as string) : 0n);

/** SemVer 2.0 precedence: -1, 0 or 1. A missing part is 0, a pre-release is below the release, identifiers are compared in turn. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const [ca, pa] = splitVersion(a);
  const [cb, pb] = splitVersion(b);
  const na = ca.split('.');
  const nb = cb.split('.');
  for (let i = 0; i < 3; i++) {
    const x = part(na, i);
    const y = part(nb, i);
    if (x !== y) return x < y ? -1 : 1;
  }
  if (pa === pb) return 0;
  if (pa === '') return 1;
  if (pb === '') return -1;
  const ia = pa.split('.');
  const ib = pb.split('.');
  for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
    const xs = ia[i] as string;
    const ys = ib[i] as string;
    if (xs === ys) continue;
    const xn = allDigits(xs);
    const yn = allDigits(ys);
    if (xn && yn) return BigInt(xs) < BigInt(ys) ? -1 : 1;
    if (xn !== yn) return xn ? -1 : 1;
    return xs < ys ? -1 : 1;
  }
  if (ia.length === ib.length) return 0;
  return ia.length < ib.length ? -1 : 1;
}

/** Do two versions lie on one compatible line (design section 4): from 1.0.0 the major number, for 0.y.z it is 0.y. */
export function sameLine(a: string, b: string): boolean {
  const na = splitVersion(a)[0].split('.');
  const nb = splitVersion(b)[0].split('.');
  if (part(na, 0) !== part(nb, 0)) return false;
  if (part(na, 0) === 0n) return part(na, 1) === part(nb, 1);
  return true;
}

export interface RegistryVersion {
  readonly version: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  /** The N of `-pre.N`, or null for a release. */
  readonly pre: number | null;
}

/** The most digits a number of a registry version may have (so it fits an integer; architecture 29.5). */
export const MAX_NUMBER_DIGITS = 9;
/** The longest version or tag name (architecture 29.5; a CHECK in the schema). */
export const MAX_VERSION_CHARS = 64;

const REGISTRY_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-pre\.(0|[1-9][0-9]*))?$/;

/** A version the registry lists: MAJOR.MINOR.PATCH or MAJOR.MINOR.PATCH-pre.N, nothing else. null when it is not one. */
export function parseRegistryVersion(text: string): RegistryVersion | null {
  if (text.length > MAX_VERSION_CHARS) return null;
  const m = REGISTRY_VERSION.exec(text);
  if (m === null) return null;
  const [, a, b, c, n] = m as unknown as [string, string, string, string, string | undefined];
  if ([a, b, c, n ?? ''].some((d) => d.length > MAX_NUMBER_DIGITS)) return null;
  return { version: text, major: Number(a), minor: Number(b), patch: Number(c), pre: n === undefined ? null : Number(n) };
}

/** Sort comparator over registry versions (oldest first). */
export function compareRegistryVersions(a: RegistryVersion, b: RegistryVersion): -1 | 0 | 1 {
  return compareVersions(a.version, b.version);
}
