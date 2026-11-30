// Seed hash v1 (design section 6; docs/registry.md): `sha256:` + the sha256 of the lines
//     <sha256 of the file's raw bytes, lowercase hex>  <mode>  <path>\n
// for every file of the seed's folder, sorted bytewise by path, mode `755` for an executable file and `644` for any other, a top-level
// `builds/` left out. The definition is the client's and is NOT changed by the registry (D177a); this is a second implementation of it,
// tested against `tomato seed hash` and an independent `sha256sum` loop (test/node/integration/hash-crosscheck.test.ts).
import { compareBytes, concat, sha256Hex, utf8 } from '../git/bytes';

export interface HashInput {
  path: string;
  executable: boolean;
  content: Uint8Array;
}

export async function seedHashV1(files: readonly HashInput[]): Promise<string> {
  const sorted = files.map((f) => ({ f, key: utf8.encode(f.path) })).sort((a, b) => compareBytes(a.key, b.key));
  const lines: Uint8Array[] = [];
  for (const { f } of sorted) {
    lines.push(utf8.encode(`${await sha256Hex(f.content)}  ${f.executable ? '755' : '644'}  ${f.path}\n`));
  }
  return `sha256:${await sha256Hex(concat(lines))}`;
}
