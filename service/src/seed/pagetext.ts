// The seed page's data (architecture 28.2): the page text of a version (`SEED.md` or else `README.md`, from the seed's own folder), the release
// notes (the annotated tag's message, or the CHANGELOG section for the version), cleaned. Pure. Nothing here parses or runs a `.tom` file.
//
//   - a file that is not valid UTF-8 text, or has a NUL byte, is NOT USED (and the other one is tried); with neither there is no page text;
//   - the page text is cut at `page_text_max_bytes` (on a character boundary) and says so (`truncated`);
//   - notes: the tag's message with a trailing PGP or SSH signature block cut off, and anything shaped like an email address replaced by
//     `[address removed]`; never the tagger's name or email (the tagger line is never read: objects.ts); capped at `notes_max_bytes`.
import { decodeStrict, sha256Hex, utf8 } from '../git/bytes';

export interface PageText {
  /** The file name used: `SEED.md`, `README.md` or the configured name. */
  source: string;
  text: Uint8Array;
  sha256: string;
  /** The size of what is stored (after the cut). */
  size: number;
  truncated: boolean;
}

/** The text of a file the page may show: valid UTF-8, no NUL. Null when it is not text. */
export function usableText(bytes: Uint8Array): string | null {
  const text = decodeStrict(bytes);
  return text === null || text.includes('\u0000') ? null : text;
}

/** Cuts text to at most `maxBytes` of UTF-8 without splitting a character. */
export function cutUtf8(text: string, maxBytes: number): { text: string; cut: boolean } {
  const all = utf8.encode(text);
  if (all.length <= maxBytes) return { text, cut: false };
  let end = maxBytes;
  while (end > 0 && ((all[end] as number) & 0xc0) === 0x80) end--; // back off to the start of a character
  return { text: new TextDecoder().decode(all.subarray(0, end)), cut: true };
}

export async function buildPageText(source: string, bytes: Uint8Array, maxBytes: number): Promise<PageText | null> {
  const text = usableText(bytes);
  if (text === null) return null;
  const cut = cutUtf8(text, maxBytes);
  const stored = utf8.encode(cut.text);
  return { source, text: stored, sha256: await sha256Hex(stored), size: stored.length, truncated: cut.cut };
}

const LOCAL = /[A-Za-z0-9._%+\-]/;
const DOMAIN = /[A-Za-z0-9.\-]/;

/** Replaces anything shaped like an email address by `[address removed]`. A linear scan around each `@` (no regular expression to backtrack). */
export function removeAddresses(text: string): string {
  if (!text.includes('@')) return text;
  let out = '';
  let last = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf('@', from);
    if (at < 0) break;
    let l = at;
    while (l > last && LOCAL.test(text[l - 1] as string)) l--;
    let r = at + 1;
    while (r < text.length && DOMAIN.test(text[r] as string)) r++;
    const domain = text.slice(at + 1, r).replace(/\.+$/, '');
    // an address has something before the @, and a domain with a dot and a last label of letters
    if (l < at && /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(domain)) {
      out += text.slice(last, l) + '[address removed]';
      last = at + 1 + domain.length;
      from = last;
    } else {
      from = at + 1;
    }
  }
  return out + text.slice(last);
}

const SIGNATURES = ['-----BEGIN PGP SIGNATURE-----', '-----BEGIN SSH SIGNATURE-----', '-----BEGIN PGP MESSAGE-----', '-----BEGIN SIGNED MESSAGE-----'];

/** The message with a signature block cut off. */
export function cutSignature(message: string): string {
  let at = message.length;
  for (const marker of SIGNATURES) {
    const i = message.indexOf(marker);
    if (i >= 0 && i < at) at = i;
  }
  return message.slice(0, at);
}

export function cleanNotes(raw: string, maxBytes: number): string {
  // bound the work before the scan: the result is cut to maxBytes anyway, and an address removed only shortens the text
  const bounded = cutUtf8(raw, maxBytes * 4 + 1024).text;
  const cleaned = removeAddresses(cutSignature(bounded)).replace(/\r\n?/g, '\n').trim();
  return cutUtf8(cleaned, maxBytes).text;
}

/** The section of a CHANGELOG for `version`: from the heading `## 1.2.0` or `## [1.2.0]` (a leading `v`, a date or a link after it are fine) to the next `##` heading. */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const head = new RegExp(`^##[ \\t]+\\[?v?${esc}\\]?(?:[ \\t]|$|-[ \\t])`);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (start < 0) {
      if (head.test(lines[i] as string)) start = i + 1;
    } else if (/^#{1,2}[ \t]/.test(lines[i] as string)) {
      return lines.slice(start, i).join('\n');
    }
  }
  return start < 0 ? null : lines.slice(start).join('\n');
}
