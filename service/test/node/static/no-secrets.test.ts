// S5 (architecture 25.2 rule 5): no secret in the repository. The guard passes on the project, and FAILS when each forbidden thing is
// added (acceptance 8 of the stage 0 brief): a private-key block, a .p8 file, a token-shaped string, a secret-looking assignment.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error plain JavaScript module without types
import { checkNoSecrets, isTestKey } from '../../../tools/no-secrets.mjs';

const ROOT = path.resolve(import.meta.dirname, '../../..');
const check = checkNoSecrets as (root: string) => string[];

let work: string;
let n = 0;
beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'no-secrets-'));
});
afterAll(() => {
  fs.rmSync(work, { recursive: true, force: true });
});

function withFile(rel: string, text: string): string[] {
  const dir = path.join(work, `case${++n}`);
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
  return check(dir);
}

const PEM = '-----BEGIN ' + 'PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA\n-----END ' + 'PRIVATE KEY-----\n';

describe('no-secrets guard', () => {
  it('passes on the project as it is', () => {
    expect(check(ROOT)).toEqual([]);
  });

  it('fails on a private-key block, in any text file', () => {
    expect(withFile('src/x.ts', `const k = \`${PEM}\`;`)).toEqual([expect.stringContaining('[private-key-block]')]);
    expect(withFile('notes.md', PEM).length).toBeGreaterThan(0);
    expect(withFile('src/y.ts', '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----').length).toBeGreaterThan(0);
  });

  it.each(['AuthKey_ABC123.p8', 'src/signing.pem', 'id_ed25519.key', 'apple.p12'])('fails on a key file named %s', (name) => {
    expect(withFile(name, 'x')).toEqual([expect.stringContaining('a key file')]);
  });

  it('fails on a token-shaped string', () => {
    expect(withFile('src/x.ts', "const t = 'tsd_" + 'Ab1Cd2Ef3Gh4Ij5Kl6' + "';")).toEqual([expect.stringContaining('[token-shaped]')]);
    expect(withFile('src/x.ts', "headers: { authorization: 'Bearer " + 'abcdefghijklmnopqrstuvwxyz0123' + "' }").length).toBeGreaterThan(0);
    expect(withFile('src/x.ts', "const k = '" + 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fG3hJ5kL7nP9rS1' + "';")).toEqual([expect.stringContaining('[long-opaque]')]);
  });

  it('fails on a secret-looking assignment', () => {
    expect(withFile('src/x.ts', "const client_secret = 'hunter2hunter2hunter2';")).toEqual([expect.stringContaining('[assignment]')]);
    expect(withFile('wrangler.toml', 'TURNSTILE_SECRET = "0x4AAAAAAAdummyvalue123"').length).toBeGreaterThan(0);
    expect(withFile('src/x.ts', 'password: "correct-horse-battery"').length).toBeGreaterThan(0);
  });

  it('allows a committed TEST key, which says so in its name and is public', () => {
    expect(isTestKey('test/keys/registry-test-key.pem')).toBe(true);
    expect(isTestKey('test/keys/registry.pem')).toBe(false);
    expect(isTestKey('src/registry-test-key.pem')).toBe(false);
    expect(withFile('test/keys/registry-test-key.pem', PEM)).toEqual([]);
    expect(withFile('test/keys/registry.pem', PEM).length).toBeGreaterThan(0);
  });

  it('does not flag what is public: hashes, commits, the names of secrets, the placeholder ids', () => {
    expect(withFile('src/x.ts', "const h = 'sha256:" + 'ab12'.repeat(16) + "'; // a content hash\nconst c = '" + '9f2c1d' + '0'.repeat(34) + "';")).toEqual([]);
    expect(withFile('src/env.ts', 'TURNSTILE_SECRET?: string; // a name, never a value\nconst password = userPassword;')).toEqual([]);
  });
});
