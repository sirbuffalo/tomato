import { lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { registrySigner } from '../src/registry/sign';
import { reviewerIdentityHash } from '../src/auth/email';
import { mutationApplied } from '../src/db/guard';
import { checkAuditDetail } from '../src/db/audit';
import type { Env } from '../src/env';
import { d1Settings, Settings } from '../src/settings';
import { copyVerified, encryptBackup } from './backup';
import { checkSchema, openDatabase, relational, transaction } from './database';
import { localReviewModel } from './review-model';
import { startOrigin } from './server';

const root = new URL('../', import.meta.url);
const data = '/data';
const secretDir = process.env.TOMATO_SECRET_DIR ?? '/secrets';
const socket = process.env.TOMATO_SOCKET ?? '/run/seeds/origin.sock';
const database = resolve(data, 'registry.sqlite');

function profile() {
  switch (process.env.TOMATO_ORIGIN_PROFILE ?? 'production') {
    case 'production': return { origin: new URL('https://seeds.tomatolang.com'), environment: 'production' } as const;
    case 'rehearsal': return { origin: new URL('https://seeds-rehearsal.tomatolang.com'), environment: 'staging' } as const;
    default: throw new Error('Unknown Seeds origin profile.');
  }
}

function privateDirectory(path: string) {
  const dir = lstatSync(path);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0) {
    throw new Error('Origin directories must be owned and private.');
  }
}

function secret(file: string, minimum = 1): string {
  const path = resolve(secretDir, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 1024) {
    throw new Error('Origin secret files must be owned and private.');
  }
  const value = readFileSync(path, 'utf8').trim();
  if (value.length < minimum || /\s/.test(value)) throw new Error('An origin secret is missing or malformed.');
  return value;
}

function bindings(environment: ReturnType<typeof profile>['environment']) {
  const keys = {
    SEAL_KEY: secret('seal-key', 32),
    EMAIL_HMAC_KEY: secret('email-hmac-key', 32),
    IP_HMAC_KEY: secret('ip-hmac-key', 32),
    POW_HMAC_SECRET: secret('pow-hmac-secret', 32),
  };
  if (new Set(Object.values(keys)).size !== Object.keys(keys).length) throw new Error('Use distinct local secrets.');
  const recipient = environment === 'staging' ? secret('rehearsal-mail-recipient') : undefined;
  if (recipient !== undefined && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(recipient)) throw new Error('Invalid rehearsal mailbox.');
  return {
    ENVIRONMENT: environment,
    ...(process.env.TOMATO_ACCESS_TEAM_DOMAIN ? { ACCESS_TEAM_DOMAIN: process.env.TOMATO_ACCESS_TEAM_DOMAIN } : {}),
    ...(process.env.TOMATO_ACCESS_AUDIENCE ? { ACCESS_AUDIENCE: process.env.TOMATO_ACCESS_AUDIENCE } : {}),
    ...(recipient === undefined ? {} : { STAGING_MAIL_RECIPIENT: recipient }),
    ...keys,
    INDEX_SIGNING_KEY: secret('index-signing-key', 32),
    MAIL_API_KEY: secret('resend-api-key'),
    TURNSTILE_SECRET: secret('turnstile-secret'),
  } satisfies Partial<Env>;
}

async function main() {
  const { origin, environment } = profile();
  const [command, ...args] = process.argv.slice(2);
  if (command === 'restore' && args.length === 4) {
    // Restore always writes a new path. Operators reconcile it with the live identity before reopening traffic.
    privateDirectory(dirname(resolve(args[1]!)));
    console.log(await copyVerified(args[0]!, args[1]!, root, args[2]!, args[3]!));
    return;
  }
  privateDirectory(data);
  if (command === 'backup' && args.length === 2) {
    privateDirectory(dirname(resolve(args[0]!)));
    console.log(await copyVerified(database, args[0]!, root, args[1]!));
    return;
  }
  if (command === 'backup-encrypted' && args.length === 3) {
    privateDirectory(args[0]!);
    console.log(await encryptBackup(database, args[0]!, root, args[1]!, args[2]!));
    return;
  }
  const mode = lstatSync(database, { throwIfNoEntry: false });
  if (mode ? (!mode.isFile() || mode.uid !== process.getuid?.() || (mode.mode & 0o077) !== 0) : command !== 'migrate') {
    throw new Error('Origin database must be an owned private file.');
  }
  const db = openDatabase(database);
  let serving = false;
  try {
    if (command === 'migrate' && args.length === 0) {
      checkSchema(db, root, true);
      console.log('Origin migrations are current.');
      return;
    }
    checkSchema(db, root);
    if (command === 'configure' && args.length === 2) {
      const siteKey = readFileSync(args[0]!, 'utf8').trim();
      const date = args[1] === 'preview' ? '' : args[1]!;
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(siteKey) || date && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || environment === 'staging')) {
        throw new Error('Invalid public Turnstile site key or privacy date.');
      }
      transaction(db, () => {
        const prior = db.prepare("SELECT value FROM settings WHERE key = 'site_origin'").get();
        if (prior && prior.value !== JSON.stringify(origin.origin)) throw new Error('Database belongs to a different origin profile.');
        const set = db.prepare(`INSERT INTO settings (key, value, updated_by, updated_at) VALUES (?, ?, 'origin', unixepoch())
          ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at`);
        for (const [key, value] of Object.entries({
          site_origin: origin.origin, site_privacy_effective_date: date, 'turnstile.site_key': siteKey,
          'human_check.web': 'turnstile', 'mail.provider': 'resend', 'mail.domain': 'tomatolang.com',
          'mail.from': 'no-reply@tomatolang.com', accounts_per_day_max: 30,
          'storage.d1_limit_bytes': 536_870_912, 'storage.r2_limit_bytes': 268_435_456,
        })) set.run(key, JSON.stringify(value));
      });
      console.log('Origin settings are ready.');
      return;
    }
    if (command === 'review-role' && args.length === 3) {
      const [mailboxFile, role, reason] = args as [string, string, string];
      if (!['admin', 'reviewer', 'revoke'].includes(role) || !reason.trim() || reason.length > 500) throw new Error('Invalid role or reason.');
      const config = await Settings.load(d1Settings(relational(db)));
      if (config.get('site_origin') !== origin.origin) throw new Error('Database belongs to a different origin profile.');
      privateDirectory(secretDir);
      const identity = await reviewerIdentityHash({ EMAIL_HMAC_KEY: secret('email-hmac-key', 32) }, readFileSync(mailboxFile, 'utf8').trim());
      if (!identity) throw new Error('Invalid Access mailbox.');
      const database = relational(db);
      await database.batch([
        role === 'revoke'
          ? database.prepare('UPDATE review_roles SET active = 0 WHERE identity_hash = ?').bind(identity)
          : database.prepare(`INSERT INTO review_roles (identity_hash, role) VALUES (?, ?)
              ON CONFLICT(identity_hash) DO UPDATE SET role = excluded.role, active = 1`).bind(identity, role),
        mutationApplied(database),
        database.prepare(`INSERT INTO audit_log (at, actor_kind, action, target, detail)
          SELECT unixepoch(), 'system', 'review.role_configured', 'reviewer:' || id, ? FROM review_roles WHERE identity_hash = ?`)
          .bind(checkAuditDetail({ role, reason }), identity),
      ]);
      console.log('Reviewer role configuration recorded.');
      return;
    }
    if (command !== 'serve' || args.length) throw new Error('Use migrate, configure, review-role, serve, backup, backup-encrypted or restore.');
    privateDirectory(dirname(socket));
    privateDirectory(secretDir);
    const config = await Settings.load(d1Settings(relational(db)));
    if (config.rejected.length || config.get('site_origin') !== origin.origin ||
        config.get('human_check.web') !== 'turnstile' || !config.get('turnstile.site_key') ||
        config.get('mail.provider') !== 'resend' || config.get('mail.domain') !== 'tomatolang.com' ||
        config.get('mail.from') !== 'no-reply@tomatolang.com') throw new Error('Configure the production origin before starting.');
    const secrets = bindings(environment);
    await registrySigner(secrets);
    const modelSocket = process.env.TOMATO_REVIEW_MODEL_SOCKET;
    const modelName = process.env.TOMATO_REVIEW_MODEL_REVISION;
    if (Boolean(modelSocket) !== Boolean(modelName)) throw new Error('Configure both local review model options.');
    const server = await startOrigin(db, {
      origin, socket, bindings: secrets, ...(modelSocket && modelName ? { reviewModel: localReviewModel(modelSocket, modelName) } : {}),
    });
    serving = true;
    console.log('Seeds origin listening on its private socket.');
    let stopping = false;
    function stop() {
      if (stopping) return;
      stopping = true;
      const deadline = setTimeout(() => process.exit(1), 30_000).unref();
      void server.close().then(() => {
        clearTimeout(deadline);
        db.close();
      }).catch(() => process.exit(1));
    }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } finally {
    if (!serving) db.close();
  }
}

process.umask(0o077);
main().catch(error => {
  // SQLite and transport errors can include data or file paths. Only emit deliberate operator messages.
  const message = error instanceof Error && !('code' in error) ? error.message : 'An origin file or SQLite operation failed.';
  console.error(message);
  process.exitCode = 1;
});
