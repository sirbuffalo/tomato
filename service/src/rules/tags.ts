// The tag grammar of architecture 4.2: `^v?MAJOR.MINOR.PATCH(-pre.N)?$`. Every other tag name is IGNORED (counted, nothing more):
// `latest`, `release-3`, `v1.2.0-rc.1`, `v1.2`, `v1.2.0+b`, `v01.2.0`. `v1.2.0` and `1.2.0` both mean version 1.2.0.
import { type RegistryVersion, parseRegistryVersion } from './semver';

export interface ParsedTag {
  /** The tag as written. */
  readonly tag: string;
  /** True when the tag had the leading `v`. */
  readonly hadV: boolean;
  readonly version: RegistryVersion;
}

/** The version a tag names, or null when the tag does not count. Not trimmed, not lowercased: a tag is compared as bytes. */
export function parseTag(tag: string): ParsedTag | null {
  const hadV = tag.startsWith('v');
  const version = parseRegistryVersion(hadV ? tag.slice(1) : tag);
  return version === null ? null : { tag, hadV, version };
}

export function isCountedTag(tag: string): boolean {
  return parseTag(tag) !== null;
}
