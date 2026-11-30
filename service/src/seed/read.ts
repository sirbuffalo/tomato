// Reading one tag of one repository into a version record or a stable rejection (architecture 9, D177a). No database here: the input is a
// `GitFetcher` and settings, the output is data, so the whole pipeline is tested against fakes and against real git on 127.0.0.1.
//
//   1. SKELETON    the tag object, the commit and every tree, no blob (a partial fetch). The tree id of the seed's folder is the PIN: recorded always.
//   2. TREE RULES  over the trees: regular files and folders only, safe names, no case collisions.
//   3. METADATA    `tomato.toml` by its blob id (a request of its own), then, only if they exist, the page text, and the CHANGELOG when no tag message.
//   4. THE WHOLE TREE, only when it is SMALL (at most `max_files` files, and within the byte caps): every blob, to scan the files and compute
//      seed hash v1. A tree too big for that is recorded with its tree oid and NO content hash: it is never rejected for its size, and
//      never downloaded in full. The read caps protect the Worker, they are not limits on a seed (29.6).
// A tree too big even for step 1 (more trees than the caps allow) is `seed_too_large_to_verify`: a limit of the verifier, a setting.
import type { ErrorCode } from '../error-codes';
import type { BlobsResult, FetchError, FetchLimits, FetchStats, GitFetcher, GitSession, Skeleton } from '../seams/git-fetcher';
import { seedHashV1 } from './hash';
import { type ManifestLimits, type ParsedManifest, checkManifest } from './manifest';
import { type PageText, buildPageText, changelogSection, cleanNotes, usableText } from './pagetext';
import { type SeedFile, walkSeedFolder } from '../git/tree';

export interface ReadInput {
  readUrl: string;
  /** The seed's folder in the repository, '' for the root. */
  subdir: string;
  /** `owner/name` as listed. */
  seedName: string;
  /** The version the tag names. */
  tagVersion: string;
  /** The advertised object id of the tag (what the fetch wants). */
  tagOid: string;
  /** The commit the poller recorded for the tag: when the tag now names another, the job is `stale` (a moved tag is the poller's to flag). */
  expectedCommit?: string;
}

export interface ReadSettings {
  fetch: FetchLimits;
  maxFiles: number;
  maxDepth: number;
  treeMaxEntries: number;
  manifest: ManifestLimits;
  pageTextMaxBytes: number;
  notesMaxBytes: number;
  seedPageFile: string;
  changelogMaxBytes: number;
}

export interface VersionRecord {
  commitOid: string;
  /** git's tree id of the seed's folder (`COMMIT:SUBDIR`; the root tree for a seed at the root), `git-sha1:HEX` or `git-sha256:HEX`: ALWAYS present. */
  treeOid: string;
  /** Seed hash v1, or null when the tree was too big to read (D177a). */
  contentHash: string | null;
  /** The commit's author date, Unix seconds. */
  publishedAt: number;
  manifest: ParsedManifest;
  page: PageText | null;
  notes: string | null;
  notesSource: string | null;
  stats: FetchStats;
}

export type TransientReason = 'unreachable' | 'not_found' | 'rate_limited' | 'timeout' | 'bad_pack';

export type ReadOutcome =
  | { kind: 'record'; record: VersionRecord }
  | { kind: 'reject'; reason: ErrorCode; detail: string; stats: FetchStats }
  | { kind: 'transient'; reason: TransientReason; retryAfterSeconds?: number; stats: FetchStats }
  | { kind: 'stale'; commitOid: string; stats: FetchStats };

const ZERO: FetchStats = { bytes: 0, objects: 0, inflatedBytes: 0, requests: 0 };

function add(a: FetchStats, b: FetchStats): FetchStats {
  return { bytes: a.bytes + b.bytes, objects: a.objects + b.objects, inflatedBytes: a.inflatedBytes + b.inflatedBytes, requests: Math.max(a.requests, b.requests) };
}

/** A fetch failure as an outcome: a transient one is tried again, a permanent one is a rejection with a stable code. */
function failure(error: FetchError, retryAfterSeconds: number | undefined, partial: boolean, stats: FetchStats): ReadOutcome {
  switch (error) {
    case 'unreachable':
    case 'not_found':
    case 'rate_limited':
    case 'timeout':
    case 'bad_pack':
      return retryAfterSeconds === undefined ? { kind: 'transient', reason: error, stats } : { kind: 'transient', reason: error, retryAfterSeconds, stats };
    case 'not_a_commit':
      return { kind: 'reject', reason: 'tag_not_a_commit', detail: 'the tag names something that is not a commit', stats };
    case 'bad_url':
      return { kind: 'reject', reason: 'bad_git_url', detail: 'the repository URL breaks the rules of 9.1', stats };
    case 'bad_redirect':
    case 'host_unsupported':
    case 'want_refused':
      return { kind: 'reject', reason: 'host_unsupported', detail: `the host cannot be read (${error})`, stats };
    case 'too_large':
      // with a partial fetch the skeleton is trees only, so reaching a cap there means the trees themselves are over the verifier's caps
      return partial
        ? { kind: 'reject', reason: 'seed_too_large_to_verify', detail: 'the trees of this repository are over the verifier\'s read caps (a limit of the verifier, not of the seed)', stats }
        : { kind: 'reject', reason: 'host_unsupported', detail: 'the host has no partial fetch and the repository is over the read caps', stats };
  }
}

const PRIVATE_KEY = '-----BEGIN ';

/** True when the bytes hold a private-key block (`-----BEGIN ... PRIVATE KEY-----`). A linear scan, no regular expression. */
export function hasPrivateKeyBlock(bytes: Uint8Array): boolean {
  // view the bytes as Latin-1 text: every byte is a character, so no byte sequence can fail to decode
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + 8192)));
  let from = 0;
  for (;;) {
    const at = text.indexOf(PRIVATE_KEY, from);
    if (at < 0) return false;
    const end = text.indexOf('-----', at + PRIVATE_KEY.length);
    if (end >= 0 && end - at < 80) {
      const label = text.slice(at + PRIVATE_KEY.length, end);
      if (label.endsWith('PRIVATE KEY') || label.endsWith('PRIVATE KEY BLOCK')) return true;
    }
    from = at + PRIVATE_KEY.length;
  }
}

// the files whose text is checked when the whole tree was read. `.md` is not here: a README that is not text is not used for the page, never a rejection.
const TEXT_FILE = /\.(tom|toml)$/;

export async function readVersion(fetcher: GitFetcher, input: ReadInput, st: ReadSettings): Promise<ReadOutcome> {
  let stats = ZERO;
  const opened = await fetcher.open(input.readUrl, st.fetch);
  if (!opened.ok) return failure(opened.error, opened.retryAfterSeconds, true, stats);
  const session: GitSession = opened.session;

  // 1. the skeleton
  const sk = await session.fetchSkeleton(input.tagOid);
  if (!sk.ok) return failure(sk.error, sk.retryAfterSeconds, session.partialFetch, stats);
  let skeleton: Skeleton = sk.skeleton;
  stats = add(stats, skeleton.stats);
  if (input.expectedCommit !== undefined && skeleton.commitOid !== input.expectedCommit) return { kind: 'stale', commitOid: skeleton.commitOid, stats };
  const known = new Map<string, Uint8Array>(skeleton.blobs);

  // 2. the tree rules
  const walked = walkSeedFolder(skeleton.trees, skeleton.commit.treeOid, input.subdir, { maxDepth: st.maxDepth, maxEntries: st.treeMaxEntries });
  if (!walked.ok) {
    const f = walked.fault;
    if (f.kind === 'bad_tree') return { kind: 'reject', reason: 'bad_tree', detail: f.detail, stats };
    if (f.kind === 'not_a_seed') return { kind: 'reject', reason: 'not_a_seed', detail: f.detail, stats };
    if (f.kind === 'incomplete') return { kind: 'transient', reason: 'bad_pack', stats };
    return { kind: 'reject', reason: 'seed_too_large_to_verify', detail: f.detail, stats };
  }
  // THE PIN: git's tree id of the SEED'S FOLDER (the root tree when `subdir` is ''), not the repository's root tree: it is what a client can
  // check against what it fetched (`git rev-parse COMMIT:SUBDIR`), and for a seed in a folder the root tree would say nothing the commit does not
  const treeOid = `git-${session.format}:${walked.folderOid}`;
  const files = walked.files;
  const byPath = new Map(files.map((f) => [f.path, f]));

  // blobs by id, from what is already known, else one request; a host that will not send a blob by id gets the plain shallow fetch once
  let plainTried = session.partialFetch === false;
  const blobsOf = async (oids: string[]): Promise<{ ok: true; result: BlobsResult } | { ok: false; outcome: ReadOutcome }> => {
    const need = oids.filter((o) => !known.has(o));
    const got = new Map<string, Uint8Array>();
    let missing: string[] = [];
    if (need.length > 0) {
      const r = await session.fetchBlobs(need);
      if (r.ok) {
        stats = add(stats, r.result.stats);
        for (const [k, v] of r.result.blobs) known.set(k, v);
        missing = r.result.missing;
      } else if (r.error === 'too_large') {
        missing = need; // a read cap: these blobs are over what one job reads (the manifest then is `manifest_too_large`, a page text is not used)
      } else if ((r.error === 'want_refused' || r.error === 'host_unsupported') && !plainTried) {
        plainTried = true;
        const plain = await session.fetchSkeleton(input.tagOid, { withBlobs: true });
        if (!plain.ok) return { ok: false, outcome: failure(plain.error === 'too_large' ? 'host_unsupported' : plain.error, plain.retryAfterSeconds, false, stats) };
        skeleton = plain.skeleton;
        stats = add(stats, skeleton.stats);
        for (const [k, v] of skeleton.blobs) known.set(k, v);
        missing = need.filter((o) => !known.has(o));
      } else {
        return { ok: false, outcome: failure(r.error, r.retryAfterSeconds, true, stats) };
      }
    }
    for (const o of oids) {
      const b = known.get(o);
      if (b !== undefined) got.set(o, b);
      else if (!missing.includes(o)) missing.push(o);
    }
    return { ok: true, result: { blobs: got, missing: oids.filter((o) => !got.has(o)), stats } };
  };

  // 3. the manifest
  const manifestFile = byPath.get('tomato.toml');
  if (manifestFile === undefined) return { kind: 'reject', reason: 'not_a_seed', detail: 'no tomato.toml', stats };
  const mb = await blobsOf([manifestFile.oid]);
  if (!mb.ok) return mb.outcome;
  const manifestBytes = mb.result.blobs.get(manifestFile.oid);
  // a manifest that was not delivered whole is over max_file_bytes: far over manifest_max_bytes
  if (manifestBytes === undefined) return { kind: 'reject', reason: 'manifest_too_large', detail: 'tomato.toml is over the size limit', stats };
  const checked = checkManifest(manifestBytes, { seedName: input.seedName, tagVersion: input.tagVersion, paths: new Set(files.filter((f) => !f.inBuilds).map((f) => f.path)) }, st.manifest);
  if (!checked.ok) return { kind: 'reject', reason: checked.reason, detail: checked.detail, stats };
  const manifest = checked.manifest;

  // the page text: the configured file, else README.md; a file that is not text is not used
  let page: PageText | null = null;
  for (const name of [...new Set([st.seedPageFile, 'README.md'])]) {
    const f = byPath.get(name);
    if (f === undefined) continue;
    const r = await blobsOf([f.oid]);
    if (!r.ok) {
      // a host that fails on a page text file fails on the rest too: report it, do not guess
      return r.outcome;
    }
    const bytes = r.result.blobs.get(f.oid);
    if (bytes === undefined) continue; // too big to read: no page text from this file
    page = await buildPageText(name, bytes, st.pageTextMaxBytes);
    if (page !== null) break;
  }

  // the release notes: the annotated tag's message, else the CHANGELOG section of this version
  let notes: string | null = null;
  let notesSource: string | null = null;
  if (skeleton.tag !== null) {
    const n = cleanNotes(skeleton.tag.message, st.notesMaxBytes);
    if (n !== '') {
      notes = n;
      notesSource = 'tag';
    }
  }
  if (notes === null) {
    const f = byPath.get('CHANGELOG.md');
    if (f !== undefined) {
      const r = await blobsOf([f.oid]);
      if (!r.ok) return r.outcome;
      const bytes = r.result.blobs.get(f.oid);
      if (bytes !== undefined && bytes.length <= st.changelogMaxBytes) {
        const text = usableText(bytes);
        const section = text === null ? null : changelogSection(text, input.tagVersion);
        const n = section === null ? '' : cleanNotes(section, st.notesMaxBytes);
        if (n !== '') {
          notes = n;
          notesSource = 'CHANGELOG.md';
        }
      }
    }
  }

  // 4. the whole tree, only when it is small
  let contentHash: string | null = null;
  const sourceFiles = files.filter((f) => !f.inBuilds);
  if (sourceFiles.length <= st.maxFiles) {
    const all = await readAll(sourceFiles, blobsOf);
    if (all.kind === 'outcome') return all.outcome;
    if (all.kind === 'files') {
      // the scans: a text file that is not text, a private-key block (only over the files that were read)
      for (const f of sourceFiles) {
        const bytes = all.contents.get(f.oid) as Uint8Array;
        if (TEXT_FILE.test(f.path) && usableText(bytes) === null) return { kind: 'reject', reason: 'not_text', detail: 'a text file that is not valid UTF-8 text', stats };
        if (hasPrivateKeyBlock(bytes)) return { kind: 'reject', reason: 'secret_in_tree', detail: 'a private-key block', stats };
      }
      contentHash = await seedHashV1(sourceFiles.map((f) => ({ path: f.path, executable: f.executable, content: all.contents.get(f.oid) as Uint8Array })));
    }
    // 'too_big': a cap was reached; the version is recorded with its tree oid and no content hash
  }

  return {
    kind: 'record',
    record: {
      commitOid: skeleton.commitOid,
      treeOid,
      contentHash,
      publishedAt: skeleton.commit.authorDate,
      manifest,
      page,
      notes,
      notesSource,
      stats,
    },
  };
}

type ReadAll = { kind: 'files'; contents: Map<string, Uint8Array> } | { kind: 'too_big' } | { kind: 'outcome'; outcome: ReadOutcome };

/** Every file's bytes of a small tree. A cap reached or a blob left out is `too_big` (no content hash), not a rejection. */
async function readAll(
  files: readonly SeedFile[],
  blobsOf: (oids: string[]) => Promise<{ ok: true; result: BlobsResult } | { ok: false; outcome: ReadOutcome }>,
): Promise<ReadAll> {
  const r = await blobsOf([...new Set(files.map((f) => f.oid))]);
  if (!r.ok) {
    const o = r.outcome;
    // over a read cap, or a host that will not send them: no hash, and the version still stands. Only a transient failure is tried again.
    if (o.kind === 'reject' && (o.reason === 'host_unsupported' || o.reason === 'seed_too_large_to_verify')) return { kind: 'too_big' };
    return { kind: 'outcome', outcome: o };
  }
  if (r.result.missing.length > 0) return { kind: 'too_big' };
  return { kind: 'files', contents: r.result.blobs };
}
