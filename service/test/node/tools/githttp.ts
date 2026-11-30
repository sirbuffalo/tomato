// A small Node server that wraps `git http-backend` (the CGI that ships with git) over bare repositories the tests build with real git: REAL
// packfiles with real deltas, annotated and lightweight tags, moved and deleted tags, a sha256 repository, a host that will not filter or
// will not send an object by id. It listens on 127.0.0.1 only and counts what it sends. It is the server of `npm run test:integration`.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export interface Served {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  status: number;
  bytesSent: number;
}

export interface GitHost {
  /** The base URL of a repository, `http://127.0.0.1:PORT/NAME.git`. */
  url(name: string): string;
  readonly root: string;
  readonly served: Served[];
  /** Total response bytes sent so far. */
  total(): number;
  close(): Promise<void>;
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Ada Lovelace',
  GIT_AUTHOR_EMAIL: 'ada@example.invalid',
  GIT_COMMITTER_NAME: 'Ada Lovelace',
  GIT_COMMITTER_EMAIL: 'ada@example.invalid',
  GIT_AUTHOR_DATE: '2024-12-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2024-12-01T00:00:00Z',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

export function git(cwd: string, args: string[], input?: Buffer): string {
  const opts = { cwd, env: { ...process.env, ...GIT_ENV, HOME: path.join(os.tmpdir(), 'no-home') }, encoding: 'utf8' as const, ...(input === undefined ? {} : { input }), stdio: ['pipe', 'pipe', 'pipe'] as ('pipe')[] };
  return execFileSync('git', args, opts);
}

export interface RepoFile {
  path: string;
  content?: string | Buffer;
  mode?: '644' | '755';
  /** A symbolic link to this target. */
  link?: string;
}

export interface RepoOptions {
  files: RepoFile[];
  /** Tags to make on the one commit: a name, with `annotated` and a message for an annotated tag. */
  tags: { name: string; annotated?: boolean; message?: string }[];
  objectFormat?: 'sha1' | 'sha256';
  /** `uploadpack.allowFilter` (default true) and `uploadpack.allowAnySHA1InWant` (default true). */
  allowFilter?: boolean;
  allowAnySha1?: boolean;
  /** Extra shell-free steps on the work tree before the commit: gitlinks (`160000`) as [path, commit id]. */
  gitlinks?: [string, string][];
}

export interface BuiltRepo {
  commit: string;
  tree: string;
  /** Tag name to the id the ref advertises (the tag object for an annotated tag). */
  tagOids: Record<string, string>;
  work: string;
}

/** Builds `<root>/<name>.git` (bare) from a work tree with real git, and returns the ids. */
export function buildRepo(root: string, name: string, o: RepoOptions): BuiltRepo {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'work-'));
  const fmt = o.objectFormat ?? 'sha1';
  git(work, ['init', '-q', `--object-format=${fmt}`, '-b', 'main']);
  for (const f of o.files) {
    const full = path.join(work, f.path);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (f.link !== undefined) fs.symlinkSync(f.link, full);
    else {
      fs.writeFileSync(full, f.content ?? '');
      fs.chmodSync(full, f.mode === '755' ? 0o755 : 0o644);
    }
  }
  git(work, ['add', '-A']);
  for (const [p, oid] of o.gitlinks ?? []) git(work, ['update-index', '--add', '--cacheinfo', `160000,${oid},${p}`]);
  git(work, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'a private commit message']);
  const commit = git(work, ['rev-parse', 'HEAD']).trim();
  const tree = git(work, ['rev-parse', 'HEAD^{tree}']).trim();
  const tagOids: Record<string, string> = {};
  for (const t of o.tags) {
    if (t.annotated) git(work, ['-c', 'tag.gpgsign=false', 'tag', '-a', t.name, '-m', t.message ?? `Release ${t.name}`]);
    else git(work, ['tag', t.name]);
    tagOids[t.name] = git(work, ['rev-parse', `refs/tags/${t.name}`]).trim();
  }
  const bare = path.join(root, `${name}.git`);
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  git(root, ['init', '-q', '--bare', `--object-format=${fmt}`, bare]);
  git(work, ['push', '-q', bare, 'refs/heads/main:refs/heads/main', 'refs/tags/*:refs/tags/*']);
  git(bare, ['config', 'uploadpack.allowFilter', String(o.allowFilter ?? true)]);
  git(bare, ['config', 'uploadpack.allowAnySHA1InWant', String(o.allowAnySha1 ?? true)]);
  git(bare, ['config', 'http.receivepack', 'false']);
  return { commit, tree, tagOids, work };
}

/** `git tag -f` and `git tag -d` on the bare repository (a moved and a deleted tag). */
export function moveTag(root: string, name: string, tag: string, to: string): void {
  git(path.join(root, `${name}.git`), ['tag', '-f', tag, to]);
}

export async function startGitHost(root: string, opts: { v0?: boolean } = {}): Promise<GitHost> {
  const backend = path.join(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), 'git-http-backend');
  const served: Served[] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const rec: Served = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, status: 0, bytesSent: 0 };
    served.push(rec);
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? '',
      HOME: path.join(os.tmpdir(), 'no-home'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: '1',
      REQUEST_METHOD: req.method ?? 'GET',
      PATH_INFO: u.pathname,
      QUERY_STRING: u.search.replace(/^\?/, ''),
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      REMOTE_ADDR: '127.0.0.1',
      SERVER_PROTOCOL: 'HTTP/1.1',
    };
    if (req.headers['content-length'] !== undefined) env.CONTENT_LENGTH = String(req.headers['content-length']);
    if (req.headers['git-protocol'] !== undefined && !opts.v0) env.GIT_PROTOCOL = String(req.headers['git-protocol']);
    const cgi = spawn(backend, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    req.pipe(cgi.stdin);
    cgi.stdin.on('error', () => undefined);
    let head = Buffer.alloc(0);
    let headDone = false;
    cgi.stdout.on('data', (chunk: Buffer) => {
      if (headDone) {
        rec.bytesSent += chunk.length;
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      headDone = true;
      const lines = head.subarray(0, end).toString('latin1').split('\r\n');
      let status = 200;
      const headers: Record<string, string> = {};
      for (const l of lines) {
        const i = l.indexOf(':');
        if (i < 0) continue;
        const k = l.slice(0, i).trim();
        const v = l.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = parseInt(v, 10);
        else headers[k] = v;
      }
      rec.status = status;
      res.writeHead(status, headers);
      const rest = head.subarray(end + 4);
      rec.bytesSent += rest.length;
      res.write(rest);
    });
    cgi.stdout.on('end', () => res.end());
    cgi.stderr.on('data', () => undefined);
    cgi.on('error', () => res.destroy());
    res.on('close', () => cgi.kill());
  });
  server.keepAliveTimeout = 120_000; // a test that builds a big repository between two requests must not find its socket closed (a client that reuses one)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: (name) => `http://127.0.0.1:${port}/${name}.git`,
    root,
    served,
    total: () => served.reduce((a, s) => a + s.bytesSent, 0),
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
