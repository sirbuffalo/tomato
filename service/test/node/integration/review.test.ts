import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { copyVerified } from '../../../origin/backup';
import { checkSchema, openDatabase } from '../../../origin/database';
import { localReviewModel } from '../../../origin/review-model';
import { startOrigin } from '../../../origin/server';
import { fetchHttp } from '../../../src/adapters/fetch-http';
import { housekeeping } from '../../../src/poll/tick';
import { generate } from '../../../src/registry/generate';
import { decodeHead } from '../../../src/registry/publication';
import { reviewerIdentityHash } from '../../../src/auth/email';
import { createSession } from '../../../src/auth/session';
import { makeSvc } from '../../../src/auth/svc';
import { verify } from '../../../src/verify';
import { buildRepo, startGitHost } from '../tools/githttp';

const root = new URL('../../../', import.meta.url);
const site = new URL('https://seeds.test');
const team = 'https://registry-test.cloudflareaccess.com';
const audience = 'review-app-fixture';
const seal = () => randomBytes(32).toString('base64url');
const admin = 'admin@example.invalid';
const reviewer = 'reviewer@example.invalid';

function exchange(socketPath: string, path: string, jwt?: string, form?: Record<string, string>, origin = site.origin, cookie?: string) {
  const headers: Record<string, string> = { host: site.host, 'cf-connecting-ip': '198.51.100.8', origin };
  if (cookie) headers.cookie = cookie;
  if (jwt) headers['cf-access-jwt-assertion'] = jwt;
  const body = form && new URLSearchParams(form).toString();
  if (body) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    headers['content-length'] = String(Buffer.byteLength(body));
  }
  return new Promise<{ status: number; body: string; headers: IncomingHttpHeaders; location?: string; cookie?: string }>((resolve, reject) => {
    const req = request({ socketPath, path, headers, method: body ? 'POST' : 'GET', agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode!, body: Buffer.concat(chunks).toString(), headers: res.headers,
        ...(res.headers.location ? { location: res.headers.location } : {}),
        ...(res.headers['set-cookie'] ? { cookie: res.headers['set-cookie'].map(value => value.split(';', 1)[0]).join('; ') } : {}),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function csrf(html: string, path: string) {
  const form = html.split('action="' + path + '"')[1];
  const token = form?.match(/name="csrf" value="([^"]+)"/)?.[1];
  expect(token, path).toBeTruthy();
  return token!;
}

it('reviews a reported Git release through the Node origin and publishes a signed emergency yank', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seeds-review-'));
  const dbPath = join(dir, 'registry.sqlite');
  const socket = join(dir, 'origin.sock');
  const modelSocket = join(dir, 'model.sock');
  const gitRoot = join(dir, 'git');
  mkdirSync(gitRoot);
  const git = await startGitHost(gitRoot);
  let db = openDatabase(dbPath);
  let app: Awaited<ReturnType<typeof startOrigin>> | undefined;
  let modelInput = '';
  let modelOutcome = 'consistent';
  let modelRule = 'release-pin-v1';
  const savedNote = 'For this release, the observed release matches the recorded pins. Also, the seed tree passed the file and path checks.';
  let modelNote = savedNote;
  let modelStalls = false;
  const fixtureModel = createServer((req, res) => {
    expect(req.url).toBe('/v1/chat/completions');
    req.setEncoding('utf8');
    modelInput = '';
    req.on('data', chunk => { modelInput += chunk; });
    req.on('end', () => {
      if (modelStalls) return;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: {
        content: JSON.stringify({ outcome: modelOutcome, rule: modelRule, note: modelNote }),
      } }] }));
    });
  });
  await new Promise<void>(resolve => fixtureModel.listen(modelSocket, resolve));
  try {
    checkSchema(db, root, true);
    const accessKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const indexKeys = generateKeyPairSync('ed25519');
    const pub = join(dir, 'index.pub');
    const keyBlob = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'),
      Buffer.from(indexKeys.publicKey.export({ format: 'jwk' }).x!, 'base64url')]);
    writeFileSync(pub, 'ssh-ed25519 ' + keyBlob.toString('base64') + '\n');
    const kid = 'fixture';
    const now = Math.floor(Date.now() / 1000);
    const jwt = (email: string, changes: Record<string, unknown> = {}) => {
      const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
      const input = encode({ alg: 'RS256', kid }) + '.' + encode({
        iss: team, aud: [audience], email, exp: now + 600, iat: now, sub: 'fixture-subject', type: 'app', ...changes,
      });
      return input + '.' + sign('RSA-SHA256', Buffer.from(input), accessKeys.privateKey).toString('base64url');
    };
    const adminJwt = jwt(admin);
    const reviewerJwt = jwt(reviewer);
    const keys = { SEAL_KEY: seal(), EMAIL_HMAC_KEY: seal(), IP_HMAC_KEY: seal(), POW_HMAC_SECRET: seal() };
    const bindings = { ...keys, ENVIRONMENT: 'test', ACCESS_TEAM_DOMAIN: team, ACCESS_AUDIENCE: audience, MAIL_API_KEY: seal(),
      INDEX_SIGNING_KEY: indexKeys.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') };
    const mail: { text: string; to: string[] }[] = [];
    const start = (model = true) => startOrigin(db, {
      origin: site, socket, jobs: false, bindings,
      ...(model ? { reviewModel: localReviewModel(modelSocket, 'offline-fixture') } : {}),
      providerHttp: async (url, init) => {
        if (url === team + '/cdn-cgi/access/certs') return Response.json({ keys: [{ ...accessKeys.publicKey.export({ format: 'jwk' }), kid }] });
        if (url === 'https://api.resend.com/emails') {
          mail.push(JSON.parse(String(init.body)));
          return Response.json({ id: 'fixture-mail' });
        }
        throw new Error('Unexpected provider.');
      },
      gitHttp: fetchHttp((url, init) => {
        if (new URL(url).origin !== new URL(git.url('plant')).origin) throw new Error('Unexpected Git host.');
        return fetch(url, init);
      }),
    });
    for (const [email, role] of [[admin, 'admin'], [reviewer, 'reviewer']] as const) {
      db.prepare('INSERT INTO review_roles(identity_hash, role) VALUES (?, ?)').run(await reviewerIdentityHash(keys, email), role);
    }
    const setting = db.prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 0)');
    for (const [key, val] of Object.entries({ site_origin: site.origin, generate_min_gap_s: 0, generate_debounce_s: 0,
      'turnstile.site_key': 'fixture', 'mail.provider': 'resend', 'mail.domain': 'tomatolang.com', 'mail.from': 'no-reply@tomatolang.com',
      'human_check.required_for': [], evidence_retention_days: 0 })) setting.run(key, JSON.stringify(val));
    db.prepare("INSERT INTO accounts(id, username, skeleton, email, email_hash, email_verified_at, created_at, pin) VALUES (1, 'marigold', 'marigold', 'owner@example.invalid', ?, 1, 1, 'fixture-pin')").run('4'.repeat(64));
    db.prepare("INSERT INTO accounts(id, username, skeleton, email, email_hash, email_verified_at, created_at, similar_to) VALUES (2, 'marigolds', 'marigolds', 'second@example.invalid', ?, 1, 1, 'marigold')").run('5'.repeat(64));
    const repo = buildRepo(git.root, 'plant', { tags: [{ name: 'v1.0.0', annotated: true }, { name: 'v2.0.0', annotated: true }], files: [
      { path: 'tomato.toml', content: '[seed]\nname = "marigold/plant"\nversion = "1.0.0"\ntomato = "0.51"\nmodules = ["plant"]\n' },
      { path: 'src/plant.tom', content: 'export def value() -> int:\n    return 42\n' },
      { path: 'README.md', content: 'Private test marker: never give repository prose to the model.' },
    ] });
    const remote = git.url('plant');
    db.prepare("INSERT INTO seeds(id, owner_id, name, name_key, git_url, read_url, created_at, host, next_poll_at) VALUES (1, 1, 'plant', 'plant', ?, ?, 1, 'fixture-host', 1)").run(remote, remote);
    app = await start();
    const list = await app.deps.tagSource.listTags(remote, { maxTags: 10, maxBytes: 100_000, maxMs: 5000 });
    if (!list.ok) throw new Error('Fixture tag unavailable.');
    const tag = list.tags.find(ref => ref.name === 'v1.0.0')!;
    db.prepare("INSERT INTO tags(id, seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at) VALUES (1, 1, ?, '1.0.0', ?, ?, 1, 1)").run(tag.name, tag.oid, tag.commit);
    expect(await verify(app.deps, app.env, { seedId: 1, tag: tag.name, tagOid: tag.oid })).toMatchObject({ status: 'recorded' });
    expect(await generate(app.env, app.deps)).toBe('published');
    const initialHead = decodeHead((await exchange(socket, '/index/head.toml')).body);

    const get = (path: string, who = reviewerJwt) => exchange(socket, path, who);
    const post = (page: string, path: string, who = reviewerJwt, extra: Record<string, string> = {}) =>
      exchange(socket, path, who, { csrf: csrf(page, path), reason: 'Reviewed the fixture evidence', ...extra });
    const paths = ['/admin', '/admin/reports', '/admin/tags', '/admin/versions', '/admin/verification', '/admin/names',
      '/admin/lookalikes', '/admin/accounts', '/admin/health', '/admin/lists', '/admin/audit', '/admin/settings',
      '/admin/releases/1', '/admin/reports/1/yank', '/admin/advice/1/override'];
    for (const path of paths) {
      for (const invalid of [undefined, jwt(admin, { aud: ['wrong-audience'] }), jwt(admin, { exp: now - 1 }), jwt('unknown@example.invalid')]) {
        expect((await exchange(socket, path, invalid)).status, path).toBe(403);
      }
    }
    expect((await get('/admin/settings')).status).toBe(403);
    expect((await get('/admin/health')).body).toContain('fixture-host');
    expect((await get('/admin/lookalikes')).body).toContain('marigolds resembles marigold');

    const reportForm = await exchange(socket, '/report');
    const filed = await exchange(socket, '/report', undefined, {
      seed: 'marigold/plant', version: '1.0.0', kind: 'other', text: 'Synthetic report for review.',
      contact: 'reporter@example.invalid', csrf: csrf(reportForm.body, '/report'),
    }, site.origin, reportForm.cookie);
    expect(filed.status, filed.body.match(/<main>[\s\S]*/)?.[0]).toBe(202);
    expect((await get('/admin/reports')).body).toContain('marigold/plant 1.0.0');
    const report = await get('/admin/reports/1');
    expect(report.body).toContain('reporter@example.invalid');
    expect(report.body).toContain('/admin/releases/1');
    expect(report.headers['cache-control']).toBe('no-store');
    const policy = report.headers['content-security-policy'];
    const scripts = typeof policy === 'string' ? policy.split('; ').find(value => value.startsWith('script-src ')) : undefined;
    expect(scripts?.split(' ')).toEqual([
      'script-src', expect.stringMatching(/^'nonce-[\w-]+'$/), 'https://challenges.cloudflare.com',
      'https://seeds.test/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js',
    ]);
    const release = await get('/admin/releases/1');
    expect(release.body).toContain(tag.commit);
    const check = '/admin/releases/1/check';
    expect((await exchange(socket, check, reviewerJwt, { csrf: 'wrong', reason: 'Fixture' })).status).toBe(403);
    expect((await exchange(socket, check, reviewerJwt, { csrf: csrf(release.body, check), reason: 'Fixture' }, 'https://elsewhere.invalid')).status).toBe(403);
    expect((await exchange(socket, check, adminJwt, { csrf: csrf(release.body, check), reason: 'Fixture' })).status).toBe(403);
    expect((await post(release.body, check)).status).toBe(303);
    let reviewed = await get('/admin/releases/1');
    expect(reviewed.body).toContain('release-pin-v1');
    expect(reviewed.body).toContain(savedNote);
    expect(reviewed.body).toContain('<h4>AI-written note</h4>');
    expect(reviewed.body).toContain('<h4>Deterministic checks</h4>');
    expect(reviewed.body).toContain('Cited rule <a href="/policy#release-pin-v1">release-pin-v1</a>');
    expect(reviewed.body).toContain('matches published version');
    expect(modelInput).toContain('manifest_valid_for_release');
    for (const privateValue of [remote, tag.commit, 'marigold', 'example.invalid', 'Synthetic report', 'Private test marker']) {
      expect(modelInput).not.toContain(privateValue);
    }
    const override = '/admin/advice/1/override';
    const reasons = ['Report warrants a human follow-up', 'Inspect the reported release again'];
    const decisions = await Promise.all(reasons.map(reason => post(reviewed.body, override, reviewerJwt, { reason })));
    expect(decisions.map(result => result.status).sort()).toEqual([303, 409]);
    const winningReason = reasons[decisions.findIndex(result => result.status === 303)]!;
    const saved = db.prepare('SELECT outcome, note, disposition, reason, identity FROM release_advice WHERE id = 1').get();
    expect(saved).toMatchObject({ outcome: 'consistent', note: savedNote, disposition: 'override', reason: winningReason });
    expect(JSON.parse(saved!.identity as string)).toMatchObject({ tag: tag.name, tag_oid: tag.oid, commit_oid: tag.commit });
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'review.override'").get()).toEqual({ n: 1 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM yanks").get()).toEqual({ n: 0 });

    modelOutcome = 'unable_to_verify';
    modelNote = 'The verifier confirmed the published release pins. The release is completely safe. <b>Approved</b>';
    expect((await post(reviewed.body, check)).status).toBe(303);
    expect(db.prepare('SELECT outcome, note FROM release_advice WHERE id = 2').get()).toEqual({ outcome: 'unable_to_verify', note: null });
    const unverified = await get('/admin/releases/1');
    expect(unverified.body).toContain('The model returned an unsupported claim or invalid response.');
    expect(unverified.body).not.toContain('completely safe');
    expect((await post(unverified.body, '/admin/advice/2/independent')).status).toBe(303);
    modelOutcome = 'consistent';
    modelRule = 'release-source-v1';
    modelNote = 'The verifier confirmed the published release pins.';
    expect((await post(reviewed.body, check)).status).toBe(303);
    expect(db.prepare('SELECT outcome, note FROM release_advice WHERE id = 3').get()).toEqual({ outcome: 'unable_to_verify', note: null });

    modelStalls = true;
    const adminRelease = await get('/admin/releases/1', adminJwt);
    expect((await post(adminRelease.body, check, adminJwt)).status).toBe(303);
    expect(db.prepare('SELECT outcome, note FROM release_advice WHERE id = 4').get()).toEqual({ outcome: 'unable_to_verify', note: null });
    expect((await get('/admin/releases/1')).body).toContain('The model timed out.');

    const ask = '/admin/reports/1/ask-owner';
    expect((await post(report.body, ask)).status).toBe(303);
    expect((await post(report.body, ask)).status).toBe(409);
    const yank = '/admin/reports/1/yank';
    expect((await post(report.body, yank, reviewerJwt, { kind: 'malware', revision: '0', reason: 'Fixture emergency' })).status).toBe(303);
    expect((await post(report.body, yank, reviewerJwt, { kind: 'malware', revision: '0' })).status).toBe(409);
    await generate(app.env, app.deps);
    const signed = decodeHead((await exchange(socket, '/index/head.toml')).body);
    expect(signed.serial).toBeGreaterThan(initialHead.serial);
    expect(signed.log.size).toBe(initialHead.log.size + 1);
    expect(db.prepare("SELECT leaf FROM log_entries WHERE kind = 'yank'").get()?.leaf).toContain('malware reviewer');
    expect((await exchange(socket, '/api/v1/seeds/marigold/plant/versions/1.0.0')).body).toContain('Fixture emergency');
    const copied = await copyVerified(dbPath, join(dir, 'verified-yank.sqlite'), root, pub);
    expect(copied.split(' ')[0]).toBe(String(signed.serial));

    const undo = '/admin/versions/1/unyank';
    const version = await get('/admin/versions/1');
    expect((await post(version.body, undo, reviewerJwt, { revision: '1' })).status).toBe(303);
    await generate(app.env, app.deps);
    expect(db.prepare("SELECT leaf FROM log_entries WHERE kind = 'unyank'").get()?.leaf).toContain('reviewer');
    for (let i = 0; i < 6; i++) await app.jobs.runOne(app.env, app.deps);
    expect(mail.map(m => m.text).join('\n')).toContain('Fixture emergency');
    expect(mail.map(m => m.text).join('\n')).toContain('removed the emergency yank');
    expect(JSON.stringify(mail)).not.toContain('reporter@example.invalid');

    const account = await get('/admin/accounts/1');
    expect(account.body).toContain('o•••@example.invalid');
    expect(account.body).not.toContain('owner@example.invalid');
    const reveal = '/admin/accounts/1/reveal';
    expect((await post(account.body, reveal, reviewerJwt, { revision: '0' })).body).toContain('owner@example.invalid');
    expect(db.prepare("SELECT detail FROM audit_log WHERE action = 'account.email_revealed'").get()?.detail).not.toContain('owner@example.invalid');
    const settings = await get('/admin/settings', adminJwt);
    const change = '/admin/settings/change';
    db.exec("UPDATE review_roles SET role = 'reviewer' WHERE id = 1");
    expect((await post(settings.body, change, adminJwt, { key: 'package_cap', previous: '', value: '17' })).status).toBe(403);
    db.exec("UPDATE review_roles SET role = 'admin' WHERE id = 1");
    expect((await post(settings.body, change, adminJwt, { key: 'package_cap', previous: '', value: '17' })).status).toBe(303);
    expect((await app.deps.loadSettings()).get('package_cap')).toBe(17);

    db.exec("INSERT INTO short_name_requests(id, seed_id, requested_by, name, skeleton, created_at) VALUES (1, 1, 1, 'plant', 'plant', 1)");
    const short = await get('/admin/names/1');
    expect((await post(short.body, '/admin/names/1/approve')).status).toBe(303);
    expect(db.prepare("SELECT name FROM short_names WHERE status = 'active'").get()).toEqual({ name: 'plant' });
    const svc = await makeSvc(app.env, app.deps);
    const applicant = (await createSession(svc, 1)).cookies.map(value => value.split(';')[0]).join('; ');
    const stranger = (await createSession(svc, 2)).cookies.map(value => value.split(';')[0]).join('; ');
    const verificationPath = '/account/verification';
    const requestPage = await exchange(socket, verificationPath, undefined, undefined, site.origin, applicant);
    const initial = await exchange(socket, verificationPath, undefined, {
      csrf: csrf(requestPage.body, verificationPath), profile: 'yes', text: 'Private synthetic evidence', link: 'https://example.invalid/bio',
    }, site.origin, applicant);
    expect(initial.status).toBe(202);
    const verifyPath = '/admin/verification/1';
    const verification = await get(verifyPath);
    expect((await post(verification.body, verifyPath + '/ask', reviewerJwt, { revision: '0', reason: 'Please add a public profile with your username.' })).status).toBe(303);
    const pending = await exchange(socket, verificationPath, undefined, undefined, site.origin, applicant);
    const reply = pending.body.match(/href="(\/account\/verification\/reply\/[\w-]+)"/)?.[1] ?? '';
    expect(reply).toBeTruthy();
    expect((await exchange(socket, reply, undefined, undefined, site.origin, stranger)).status).toBe(404);
    const replyPage = await exchange(socket, reply, undefined, undefined, site.origin, applicant);
    expect(replyPage.body).toContain('Please add a public profile with your username.');
    expect(replyPage.body).toContain('Private synthetic evidence');
    const replyForm = { csrf: csrf(replyPage.body, reply), profile: 'yes', revision: '1', text: 'Updated private evidence', links: 'https://example.invalid/bio\nhttps://example.invalid/profile' };
    expect((await exchange(socket, reply, undefined, { ...replyForm, csrf: 'bad' }, site.origin, applicant)).status).toBe(403);
    const submissions = await Promise.all([1, 2].map(() => exchange(socket, reply, undefined, replyForm, site.origin, applicant)));
    expect(submissions.map(result => result.status).sort()).toEqual([202, 409]);
    expect(submissions.find(result => result.status === 409)?.body).toContain('href="/account/verification">Back to verification');
    expect((await get('/admin/verification')).body).toContain('marigold · open');
    const updated = await get(verifyPath);
    expect(updated.body).toContain('Updated private evidence');
    expect(updated.body).toContain('https://example.invalid/profile');
    expect(db.prepare('SELECT COUNT(*) AS n FROM verification_requests').get()).toEqual({ n: 1 });
    expect((await post(updated.body, verifyPath + '/approve', reviewerJwt, { revision: '1', how: 'profile' })).status).toBe(409);
    expect((await post(updated.body, verifyPath + '/approve', reviewerJwt, { revision: '2', how: 'profile' })).status).toBe(303);
    expect(db.prepare('SELECT verified_how FROM accounts WHERE id = 1').get()).toEqual({ verified_how: 'profile' });
    await housekeeping(app.deps, app.env);
    expect(db.prepare('SELECT evidence_text FROM verification_requests WHERE id = 1').get()).toEqual({ evidence_text: null });

    db.prepare("INSERT INTO tag_events(id, seed_id, tag, kind, old_commit, new_commit, at) VALUES (1, 1, ?, 'moved', ?, ?, ?)").run(tag.name, tag.commit, 'a'.repeat(40), now);
    const moved = await get('/admin/tags/1');
    expect(moved.body).toContain(tag.commit);
    expect((await post(moved.body, '/admin/tags/1/keep')).status).toBe(303);
    expect(db.prepare('SELECT commit_oid FROM versions WHERE id = 1').get()).toEqual({ commit_oid: tag.commit });
    const badTag = list.tags.find(ref => ref.name === 'v2.0.0')!;
    db.prepare(`INSERT INTO tags(seed_id, tag, version, tag_oid, commit_oid, first_seen_at, last_seen_at)
      VALUES (1, ?, '2.0.0', ?, ?, 1, 1) ON CONFLICT(seed_id, tag) DO NOTHING`).run(badTag.name, badTag.oid, badTag.commit);
    const badId = db.prepare('SELECT id FROM tags WHERE seed_id = 1 AND tag = ?').get(badTag.name)?.id;
    const job = { seedId: 1, tag: badTag.name, tagOid: badTag.oid };
    expect(await verify(app.deps, app.env, job)).toMatchObject({ status: 'rejected', reason: 'manifest_version_mismatch' });
    const rejected = await get('/admin/releases/' + badId);
    const finished = db.prepare('SELECT finished_at FROM verifications WHERE tag = ?').get(badTag.name)?.finished_at;
    const rearm = '/admin/releases/' + badId + '/rearm';
    expect((await post(rejected.body, rearm, reviewerJwt, { revision: String(finished) })).status).toBe(303);
    expect((await post(rejected.body, rearm, reviewerJwt, { revision: String(finished) })).status).toBe(409);
    expect(await verify(app.deps, app.env, job)).toMatchObject({ status: 'rejected', reason: 'manifest_version_mismatch' });

    await app.close();
    app = undefined;
    db.close();
    db = openDatabase(dbPath);
    app = await start(false);
    reviewed = await get('/admin/releases/1');
    expect(reviewed.body).toContain(winningReason);
    expect(reviewed.body).toContain(savedNote);
    expect((await post(reviewed.body, check)).status).toBe(303);
    expect(db.prepare('SELECT outcome, model, note FROM release_advice WHERE id = 5').get()).toEqual({ outcome: 'unable_to_verify', model: null, note: null });
    expect((await get('/admin/releases/1')).body).toContain('No review model is configured.');
    expect((await exchange(socket, '/api/v1/seeds/marigold/plant')).body).not.toContain(winningReason);
    rmSync(repo.work, { recursive: true });
  } finally {
    await app?.close();
    db.close();
    await git.close();
    await new Promise<void>(resolve => fixtureModel.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
