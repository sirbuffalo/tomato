// Shared by the poller's tests: a world of accounts, seeds and repositories on the in-memory git host, the fake queue drained by the real consumer,
// and a D1 wrapper that counts writes. The tag source is the REAL reader (`httpTagSource`) over the same in-memory host the verifier reads, so the
// poller, the reader and the verifier see one repository.
import { env } from 'cloudflare:workers';
import { httpTagSource } from '../../src/git/lsrefs';
import type { Env } from '../../src/env';
import { runJob } from '../../src/jobs/consumer';
import type { JobMessage } from '../../src/jobs/messages';
import { memorySettings } from '../../src/settings';
import { fakeDeps } from '../fakes/deps';
import { TEST_GIT_CONFIG } from '../fakes/fake-git-fetcher';
import type { HostedRepo } from '../fakes/fake-git-host';
import { type FileSpec, MemRepo } from '../fakes/git-objects';

export type Fakes = ReturnType<typeof fakeDeps>;

/** Fakes whose tag source is the real reader over the fake git host (so tags and the verifier agree). */
export function gitDeps(settings: Record<string, unknown> = {}): Fakes {
  const f = fakeDeps(memorySettings(settings));
  f.deps.tagSource = httpTagSource(f.gitFetcher.host, async () => TEST_GIT_CONFIG);
  return f;
}

/** What the fake clock says at the start of a test (2026-01-01T00:00:00Z). */
export const START = 1_767_225_600;
let n = 0;
export const uniq = (): number => ++n; // a counter: distinct names in one file's storage

export async function addOwner(): Promise<{ id: number; username: string }> {
  const k = uniq();
  const username = `own${k}x`;
  const r = await env.DB.prepare('INSERT INTO accounts (username, skeleton, email, email_hash, created_at) VALUES (?, ?, ?, ?, 1)')
    .bind(username, `sk${username}`, `o${k}@example.invalid`, `h${k}`.padStart(64, '0'))
    .run();
  return { id: r.meta.last_row_id, username };
}

export interface SeedInfo {
  seedId: number;
  ownerId: number;
  owner: string;
  name: string;
  full: string;
  url: string;
  host: string;
}

export async function addSeed(o: { status?: string; host?: string; owner?: { id: number; username: string }; createdAt?: number; nextPollAt?: number } = {}): Promise<SeedInfo> {
  const owner = o.owner ?? (await addOwner());
  const k = uniq();
  const name = `thing${k}`;
  const host = o.host ?? 'git.test';
  const url = `https://${host}/${owner.username}/${name}`;
  const r = await env.DB.prepare('INSERT INTO seeds (owner_id, name, name_key, git_url, read_url, status, created_at, host, next_poll_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(owner.id, name, name, url, url, o.status ?? 'pending', o.createdAt ?? START, host, o.nextPollAt ?? 0)
    .run();
  return { seedId: r.meta.last_row_id, ownerId: owner.id, owner: owner.username, name, full: `${owner.username}/${name}`, url, host };
}

export const manifest = (name: string, version: string, extra = ''): string => `[seed]\nname = "${name}"\nversion = "${version}"\ntomato = "1.0"\ndescription = "A thing"\nlicense = "MIT"\n${extra}`;

/** A repository on the fake host for one seed: releases are commits with a matching `tomato.toml`, tagged lightweight or annotated. */
export class Repo {
  readonly repo = new MemRepo();
  readonly hosted: HostedRepo;
  private date = 1_733_000_000;
  constructor(
    f: Fakes,
    readonly seed: SeedInfo,
  ) {
    this.hosted = f.gitFetcher.host.add(seed.url, this.repo, []);
  }
  /** A commit whose manifest says `version` (and names `name`, the seed by default). */
  async commit(version: string, o: { name?: string; files?: FileSpec[]; extra?: string } = {}): Promise<string> {
    const files: FileSpec[] = [{ path: 'tomato.toml', content: manifest(o.name ?? this.seed.full, version, o.extra ?? '') }, { path: `src/${this.seed.name}.tom`, content: `x = ${this.date}\n` }, ...(o.files ?? [])];
    const tree = await this.repo.fromFiles(files);
    return this.repo.commit({ tree, date: this.date++, message: 'a commit message that is never stored' });
  }
  /** Points the tag at the commit (creates or moves it, like `git tag -f`); annotated tags get a new tag object. Returns the advertised oid. */
  async tag(name: string, commit: string, annotated = false, message = 'Release notes\n'): Promise<string> {
    const oid = annotated ? await this.repo.tag({ object: commit, name, message }) : commit;
    this.hosted.refs = this.hosted.refs.filter((r) => r.name !== `refs/tags/${name}`);
    this.hosted.refs.push({ name: `refs/tags/${name}`, oid });
    return oid;
  }
  /** `git tag -d`. */
  untag(name: string): void {
    this.hosted.refs = this.hosted.refs.filter((r) => r.name !== `refs/tags/${name}`);
  }
  /** A commit for `version` and the tag `v{version}` (or `tagName`) on it. */
  async release(version: string, o: { tagName?: string; annotated?: boolean; name?: string; manifestVersion?: string } = {}): Promise<{ commit: string; oid: string }> {
    const commit = await this.commit(o.manifestVersion ?? version, o.name !== undefined ? { name: o.name } : {});
    const oid = await this.tag(o.tagName ?? `v${version}`, commit, o.annotated ?? false);
    return { commit, oid };
  }
}

export interface Ran {
  job: JobMessage;
  out: unknown;
}

/** Drains the poll and verifier jobs with the real consumer. Records generate requests for the separate publishing tests. */
export async function drain(f: Fakes, maxRounds = 100, e: Pick<Env, 'DB' | 'INDEX'> & Partial<Env> = env as unknown as Env): Promise<Ran[]> {
  const ran: Ran[] = [];
  for (let round = 0; round < maxRounds; round++) {
    const msgs = f.jobs.take();
    if (msgs.length === 0) break;
    for (const job of msgs) ran.push({ job, out: job.kind === 'generate' ? null : await runJob(job, e, f.deps) });
  }
  return ran;
}

/** A poll message as the tick would send it for a seed with no lease (lease 0). */
export const pollMsg = (seedId: number, over: Partial<Extract<JobMessage, { kind: 'poll' }>> = {}): JobMessage => ({ kind: 'poll', seedId, lease: 0, reason: 'schedule', ...over });

/** Queues a poll and runs everything it causes. */
export async function pollAndDrain(f: Fakes, seedId: number, over: Partial<Extract<JobMessage, { kind: 'poll' }>> = {}): Promise<Ran[]> {
  await f.jobs.send([pollMsg(seedId, over)]);
  return drain(f);
}

export const one = <T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T | null> => env.DB.prepare(sql).bind(...binds).first<T>();
export const all = async <T = Record<string, unknown>>(sql: string, ...binds: unknown[]): Promise<T[]> => (await env.DB.prepare(sql).bind(...binds).all<T>()).results;
export const run = (sql: string, ...binds: unknown[]): Promise<D1Result> => env.DB.prepare(sql).bind(...binds).run();

// a proxied statement is unwrapped before the real batch sees it
const RAW = Symbol('raw');

/** A D1 that counts the statements that write (INSERT, UPDATE, DELETE) and the rows they changed, for "costs one write". */
export function countingDb(db: D1Database): { db: D1Database; writes: string[]; rowsWritten: () => number } {
  const writes: string[] = [];
  let rows = 0;
  const isWrite = (sql: string): boolean => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
  const wrapStmt = (s: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(s, {
      get(target, prop) {
        if (prop === 'bind') return (...args: unknown[]) => wrapStmt(target.bind(...args), sql);
        if (prop === '__sql') return sql;
        if (prop === RAW) return target;
        if (prop === 'run' || prop === 'first' || prop === 'all' || prop === 'raw') {
          return async (...args: unknown[]) => {
            if (isWrite(sql)) writes.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
            const fn = (target as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[prop as string] as (...a: unknown[]) => Promise<unknown>;
            const r = await fn.apply(target, args);
            if (prop === 'run') rows += (r as D1Result).meta.rows_written ?? 0;
            return r;
          };
        }
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return (sql: string) => wrapStmt(target.prepare(sql), sql);
      if (prop === 'batch')
        return async (statements: D1PreparedStatement[]) => {
          const inner = statements.map((s) => s);
          for (const s of inner) {
            const sql = (s as unknown as { __sql?: string }).__sql ?? '';
            if (isWrite(sql)) writes.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
          }
          const res = await target.batch(inner.map((s) => unwrap(s)));
          for (const r of res) rows += r.meta.rows_written ?? 0;
          return res;
        };
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { db: wrapped, writes, rowsWritten: () => rows };
}

function unwrap(s: D1PreparedStatement): D1PreparedStatement {
  return ((s as unknown as Record<symbol, D1PreparedStatement>)[RAW] ?? s) as D1PreparedStatement;
}
