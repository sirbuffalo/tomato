import { spawnSync } from 'node:child_process';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { checkpointBody, noteKeyId } from '../src/log/checkpoint';
import { bundleLeaves, checkPrefix, databaseLeaves } from '../src/log/restore';
import { currentHead, readPublication } from '../src/registry/publication';
import { checkSchema, relational } from './database';
import { LocalObjects } from './objects';

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

function readOnly(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function verifyHead(head: string, signature: string, publicKeyPath: string, scratch: string): Buffer {
  const line = readFileSync(publicKeyPath, 'utf8').trim();
  const match = /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?: [^\r\n]*)?$/.exec(line);
  if (!match) throw new Error('Expected an independent OpenSSH Ed25519 registry public key.');
  const blob = Buffer.from(match[1]!, 'base64');
  if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 || blob.toString('ascii', 4, 15) !== 'ssh-ed25519' ||
      blob.readUInt32BE(15) !== 32) throw new Error('Invalid OpenSSH registry public key.');
  const signers = join(scratch, 'allowed-signers');
  const sig = join(scratch, 'head.sig');
  writeFileSync(signers, `tomato ssh-ed25519 ${match[1]}\n`, { mode: 0o600, flag: 'wx' });
  writeFileSync(sig, signature, { mode: 0o600, flag: 'wx' });
  const check = spawnSync('ssh-keygen', ['-Y', 'verify', '-f', signers, '-I', 'tomato', '-n', 'tomato-seeds-index-v1', '-s', sig], {
    input: head, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000,
  });
  if (check.status !== 0) throw new Error('Registry head signature verification failed.');
  return blob.subarray(19);
}

async function verifyCheckpoint(checkpoint: string, origin: string, size: number, root: string, key: Buffer) {
  const body = checkpointBody(origin, size, Buffer.from(root, 'hex'));
  if (!checkpoint.startsWith(body + '\n')) throw new Error('Registry checkpoint disagrees with the head.');
  const id = Buffer.from(await noteKeyId(origin, key));
  const keyObject = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: key.toString('base64url') }, format: 'jwk' });
  const signatures = checkpoint.slice(body.length + 1).trimEnd().split('\n');
  if (!signatures.some(line => {
    const prefix = `— ${origin} `;
    if (!line.startsWith(prefix)) return false;
    const claimed = Buffer.from(line.slice(prefix.length), 'base64');
    return claimed.length === 68 && id.equals(claimed.subarray(0, 4)) && verify(null, Buffer.from(body), keyObject, claimed.subarray(4));
  })) throw new Error('Registry checkpoint signature verification failed.');
}

async function validate(path: string, root: URL, publicKeyPath: string, scratch: string): Promise<string> {
  const db = readOnly(path);
  try {
    checkSchema(db, root);
    const integrity = db.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
      throw new Error('SQLite consistency check failed.');
    }
    for (const row of db.prepare('SELECT data, etag FROM origin_objects').iterate()) {
      if (sha256(row.data as Uint8Array) !== row.etag) throw new Error('Local object checksum verification failed.');
    }
    const objects = new LocalObjects(db);
    const head = await readPublication(objects.asBucket(), currentHead);
    const state = db.prepare('SELECT serial, head_sha256, log_size, log_root FROM index_state WHERE id = 1').get();
    if (!head && state?.serial === 0) return '0 -';
    if (!head || state?.serial !== head.snapshot.serial || state.head_sha256 !== head.hash ||
        state.log_size !== head.snapshot.log.size || state.log_root !== head.snapshot.log.root) {
      throw new Error('Index bookkeeping and committed head differ. Wait for reconciliation and take a fresh snapshot.');
    }
    const { log, pieces, serial } = head.snapshot;
    const archive = await readPublication(objects.asBucket(), `heads/${serial}.toml`);
    if (archive?.head !== head.head || archive.signature !== head.signature || archive.checkpoint !== head.checkpoint) {
      throw new Error('Committed head archive is missing or disagrees.');
    }
    const key = verifyHead(head.head, head.signature, publicKeyPath, scratch);
    await verifyCheckpoint(head.checkpoint, log.origin, log.size, log.root, key);
    for (const piece of pieces) {
      const object = await objects.head(piece.path);
      if (object?.size !== piece.size || object.etag !== piece.sha256) throw new Error('Signed registry piece is missing or differs.');
    }
    await checkPrefix(databaseLeaves(relational(db), log.size, 256), log);
    await checkPrefix(bundleLeaves(async (name) => {
      const object = await objects.get(name);
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    }, log.size), log);
    return `${head.snapshot.serial} ${head.hash}`;
  } finally {
    db.close();
  }
}

/** Produce a consistent, verified SQLite image. link() installs it atomically and refuses an existing target. */
export async function copyVerified(source: string, destination: string, root: URL, publicKey: string, witness?: string) {
  const scratch = mkdtempSync(join(dirname(destination), '.seeds-snapshot-'));
  const image = join(scratch, 'registry.sqlite');
  try {
    const db = readOnly(source);
    try {
      await backup(db, image, { rate: 256 });
    } finally {
      db.close();
    }
    const publication = await validate(image, root, publicKey, scratch);
    if (witness !== undefined && readFileSync(witness, 'utf8').trim() !== publication) {
      throw new Error('Restore image differs from the independently recorded signed publication.');
    }
    linkSync(image, destination);
    return publication;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function sync(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export async function encryptBackup(source: string, outbox: string, root: URL, publicKey: string, recipients: string) {
  const usage = spawnSync('du', ['-sk', '--', outbox], { encoding: 'utf8', timeout: 5000 });
  const sizeKiB = Number(/^\d+/.exec(usage.stdout ?? '')?.[0]);
  if (usage.status !== 0 || !Number.isFinite(sizeKiB) || sizeKiB >= 2 * 1024 * 1024) {
    throw new Error('Seeds backup outbox is unavailable or exceeds 2 GiB. Verify off-host collection.');
  }
  const scratch = mkdtempSync(join(outbox, '.backup.'));
  try {
    const identity = await copyVerified(source, join(scratch, 'registry.sqlite'), root, publicKey);
    writeFileSync(join(scratch, 'snapshot-identity'), identity + '\n', { mode: 0o600, flag: 'wx' });
    const archive = join(scratch, 'registry.tar');
    const encrypted = join(scratch, 'registry.tar.age');
    const tar = spawnSync('tar', ['-C', scratch, '-cf', archive, 'registry.sqlite', 'snapshot-identity'], { stdio: 'ignore', timeout: 60_000 });
    if (tar.status !== 0) throw new Error('Could not package the verified SQLite snapshot.');
    const age = spawnSync('age', ['-R', recipients, '-o', encrypted, archive], { stdio: 'ignore', timeout: 60_000 });
    if (age.status !== 0) throw new Error('Could not encrypt the verified SQLite snapshot.');
    const stamp = new Date().toISOString().replaceAll(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const serial = identity.split(' ')[0];
    const name = `seeds-${stamp}-serial-${serial}.tar.age`;
    sync(encrypted);
    linkSync(encrypted, join(outbox, name));
    sync(outbox);
    return name;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
