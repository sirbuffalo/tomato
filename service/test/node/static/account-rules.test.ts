// Rules of stage 5 that are about WHERE code lives, checked by reading src/: only the outbox sender calls the Mailer; every call to a sign-in provider goes
// through one function; each Worker secret is read by the module that owns it; no code compares a credential with `===`.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(import.meta.dirname, '../../../src');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}
const FILES = walk(SRC).map((p) => ({ rel: path.relative(SRC, p).replaceAll(path.sep, '/'), text: fs.readFileSync(p, 'utf8') }));
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/(^|[^:'"`\\])\/\/.*$/, '$1')).join('\n');
const using = (re: RegExp, allowed: string[]): string[] => FILES.filter((f) => re.test(code(f.text)) && !allowed.includes(f.rel)).map((f) => f.rel);

describe('where things live (S5, S10, acceptance 9)', () => {
  it('only the outbox sender calls the Mailer (and the adapter implements it)', () => {
    expect(using(/\bmailer\.send\s*\(/, ['mail/outbox.ts'])).toEqual([]);
  });

  it('every call to a sign-in provider goes through providerCall (one function: a timeout and a size limit)', () => {
    expect(using(/\bdeps\.providerHttp\b|\.providerHttp\s*\(/, ['auth/providers/http.ts', 'deps.ts'])).toEqual([]);
  });

  it('each Worker secret is read by the module that owns it', () => {
    expect(using(/\.INDEX_SIGNING_KEY(?:_NEXT)?\b/, ['registry/sign.ts'])).toEqual([]);
    const signer = FILES.find(({ rel }) => rel === 'registry/sign.ts')?.text;
    expect(signer).toMatch(/signHead\(/);
    expect(signer).toMatch(/signCheckpoint\(/);
    expect(using(/\.SEAL_KEY\b/, ['auth/svc.ts'])).toEqual([]);
    expect(using(/\.EMAIL_HMAC_KEY\b/, ['auth/email.ts', 'auth/links.ts', 'auth/provider-flow.ts', 'mail/events.ts', 'routes/auth.ts'])).toEqual([]);
    expect(using(/\.IP_HMAC_KEY\b/, ['routes/guard.ts'])).toEqual([]);
    expect(using(/\.APPLE_PRIVATE_KEY\b/, ['auth/providers/index.ts'])).toEqual([]);
    expect(using(/\.OAUTH_[A-Z]+_CLIENT_SECRET\b/, ['auth/providers/index.ts'])).toEqual([]);
  });

  it('only the verifier module imports the WebAuthn library (its certificate-revocation code fetches URLs a client chose: only `none` attestation may reach it)', () => {
    expect(using(/@simplewebauthn\//, ['webauthn/verify.ts'])).toEqual([]);
    const verifier = FILES.find((f) => f.rel === 'webauthn/verify.ts')!.text;
    // the format check comes BEFORE the library runs
    expect(verifier.indexOf("decoded.get('fmt') !== 'none'")).toBeGreaterThan(0);
    expect(verifier.indexOf("decoded.get('fmt') !== 'none'")).toBeLessThan(verifier.indexOf('await verifyRegistrationResponse('));
  });

  it('the guards are written once, as literal statements, in src/db/guard.ts: no other file inserts into `guards`', () => {
    expect(using(/INSERT INTO guards/, ['db/guard.ts'])).toEqual([]);
  });

  it('a credential is never compared with === or !==: the hash is looked up, and a held value is compared in constant time', () => {
    const offenders: string[] = [];
    for (const f of FILES) {
      code(f.text).split('\n').forEach((line, i) => {
        if (/\b(token|csrf|state|nonce|secret|verifier)(Hash)?\s*(===|!==)\s*[a-zA-Z]/.test(line) && !/typeof|null|undefined/.test(line)) offenders.push(`${f.rel}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('no file builds a Date or reads time itself, and none draws randomness itself (the seams): the lint rules cover src/, and the new files are in it', () => {
    expect(FILES.some((f) => f.rel === 'auth/session.ts')).toBe(true);
    expect(using(/Math\.random|crypto\.getRandomValues|new Date\(/, ['adapters/system-random.ts', 'adapters/system-clock.ts'])).toEqual([]);
  });
});
