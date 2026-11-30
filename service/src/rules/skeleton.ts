// The lookalike rule (design 1.2). Two usernames have the same SKELETON when they are equal after lowercasing, `0`->`o`, `1`->`l`,
// `rn`->`m`, `vv`->`w` and dropping hyphens. A sign-up whose skeleton is an existing username's (or a reserved word's) is refused; a
// sign-up one edit away from an older username is allowed and flagged for a reviewer.
//
// Decisions the document leaves open, taken here and recorded in NOTES.md:
//  - hyphens are dropped FIRST, so `r-n` and `rn` and `m` share a skeleton (a hyphen cannot be used to slip past `rn`);
//  - the replacements are ONE left-to-right pass over the text (`rn` and `vv` are read as pairs, the first pair wins), not repeated until
//    nothing changes; `vvv` is `wv`;
//  - only the letters the document names are folded (no `i`/`l`, no `5`/`s`): freeze less than more.

export function skeleton(username: string): string {
  const s = username.toLowerCase().replaceAll('-', '');
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i] as string;
    const pair = s.slice(i, i + 2);
    if (pair === 'rn') {
      out += 'm';
      i++;
    } else if (pair === 'vv') {
      out += 'w';
      i++;
    } else if (c === '0') out += 'o';
    else if (c === '1') out += 'l';
    else out += c;
  }
  return out;
}

/** True when `a` and `b` differ by one insertion, deletion or substitution (not a transposition, which is two edits). */
export function oneEditApart(a: string, b: string): boolean {
  if (a === b) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (long.length - short.length > 1) return false;
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  if (short.length === long.length) return short.slice(i + 1) === long.slice(i + 1);
  return short.slice(i) === long.slice(i + 1);
}
