# The seed registry service: architecture and build plan

Status: **proposal for Davis to review. Docs only: nothing in this document is built, nothing exists on Cloudflare or any other network host, and no
agent that builds from it may create one** (section 21: every brief says so). The client of the registry (stage 4) is built; the service
described here is stage 5 of `docs/package-registry-design.md`, which says *what* the registry is for and why. **This document says how the service
is built, in what order, and how each part is tested with no network and no Cloudflare account.** Where the two differ, the design document is
the older text and this one carries Davis's decisions of 2026-11-29 (D165a to D169a in `docs/decisions.md`).

The facts about Cloudflare's plans and limits were read from Cloudflare's own documentation on 2026-11-29 and **must be read again by the agent who
builds each stage**: they are prices and quotas, they change, and nothing here promises them (section 18).

## 1. What Davis decided, and where it lands

| # | Decision (Davis, 2026-11-29) | Recorded as | Section here |
| ---: | --- | --- | --- |
| 1 | The registry is a Cloudflare Worker service; **nothing requires GitHub**. Seed code stays on **any** git host; the registry stores only pointers (git URL, commit, content hash). Uploading code is **not in scope now** (a possible later, minor change); a **fallback copy of each version in R2** is a post-launch idea | D165a | 2, 4, 6, 20 (stage 12) |
| 2 | **Own accounts and usernames** (the username is the owner). Sign-up by **email link and passkeys**; **API tokens** for the command line by **device login** (`tomato seed login`) | D166a | 7, 10 |
| 3 | **Publishing needs no GitHub Action, CI or webhook.** The owner lists a seed once; **versions come from git tags** (`vMAJOR.MINOR.PATCH` or without the `v`), read by the registry on a schedule, on `refresh`, on `publish`, and when a user asks for an unseen version. A tag becomes a version only if `tomato.toml` at that commit names the same seed and the same version. **The rule:** a new tag is recorded once; a recorded version never changes; a moved tag is refused and flagged; a deleted tag never removes a version | D167a | 3, 4, 8, 9 |
| 4 | **Abuse controls:** Turnstile on sign-up and on listing; an ALTCHA-style proof of work for command-line clients; both behind **one internal function**; **25 seeds per account**, more only after **manual verification**; the registry **never stores ID images** | D168a | 11 |
| 5 | **Freeze less than more.** A limit, an interval, a cap is a **setting**, not part of the 1.x promise | D169a | 2, 17 |

## 2. Principles, and what is promised

1. **The registry holds pointers, not code.** A version is `(seed, version, git URL, commit, content hash)` plus a few facts read from `tomato.toml`.
   If a repository is deleted, the pointer stays and a lock still builds from the user's store or vendor folder; the registry cannot restore the code
   (a fallback copy is post-launch, stage 12).
2. **Git is the source of truth for versions, D1 is the registry's record of what it has seen, and the signed index is what clients read.**
   A tag in the author's repository is the act of publishing; there is no second step on the registry.
3. **Recorded means final.** Whatever the registry has recorded about a version (tag, commit, hash, manifest facts) is never rewritten. A yank hides; it
   does not edit. A mistake is corrected by a new version.
4. **The service is small, boring and replaceable.** TypeScript on Workers, D1, R2, one Queue, two Cron Triggers; no framework beyond a small router; every
   outside call (git hosts, Turnstile, email, the clock) goes through an interface that tests replace. The client sees only the index (and a few API
   calls), so any part can move to another host without a client change (design section 9.9).
5. **Every server detail is a setting** (section 17). What clients and users can rely on is deliberately short:

| **Promised (1.x)** | **Not promised: a setting or an implementation detail** |
| --- | --- |
| The **index format 1** (`docs/registry.md`): the head, its signature, the pieces, the tree's files and fields (new fields may appear and are ignored) | the sizes of pieces, the number of shards, caching times, where `/index/` is served |
| The **tag rule** (section 4): a `vX.Y.Z` or `X.Y.Z` tag whose manifest agrees becomes a version; a recorded version never changes; a moved tag does not move it; a deleted tag does not remove it | **how often tags are read**, the backfill cap, the per-seed and per-IP limits, how long a check takes |
| **Using a seed needs no account**; `run`, `build`, `compile` and `test` never fetch (D117a) | the **cap of 25 seeds**, the verification evidence a reviewer accepts, the quotas of new accounts |
| A **yank never stops a locked build**; nothing is deleted from the index | the paths and bodies of `/api/v1/` (until the author's commands of stage 10 are released), the website, the reviewer page |
| The username is the owner, immutable and never reissued | the proof-of-work scheme, the Turnstile plan, the email provider |

## 3. Components

```diagram
row
  author "Seed owner" "tomato CLI or browser" blue
  user "Anyone using seeds" "tomato seed add / registry update"
row
  worker "Worker: seeds.tomatolang.com" "website · /api/v1 · /index · /admin" amber
    human "human check" "ONE function: Turnstile or proof of work"
    auth "accounts" "email link · passkeys · tokens · device login"
    readp "read path" "Cache API over R2"
  aside ts "Turnstile + mail API" "siteverify · links and notices" plain
row
  cron "Cron Triggers" "poll tick every minute · generate and backup"
  queue "Queue" "poll · verify · generate jobs"
  aside d1 "D1" "accounts, seeds, tags, versions, audit" green
row
  consumer "Queue consumer" "poller + verifier" amber
    pollr "tag reader" "git ls-refs over https"
    verif "verifier" "shallow fetch · hash · read tomato.toml"
  gen "Generator" "pieces + signed head" amber
  aside git "Any git host" "GitHub, GitLab, Codeberg, sourcehut, self-hosted" plain
row
  r2 "R2" "index: head, sig, pieces · encrypted backups" green
author -> worker "list, refresh, yank, login"
user -> readp "GET /index/..."
worker -> d1 "writes"
cron -> queue "due seeds"
queue -> consumer "one seed per message"
consumer -> git "ls-refs, shallow fetch"
consumer -> d1 "tags, versions"
consumer -> gen "version recorded"
gen -> r2 "pieces, then head"
readp -> r2 "cached reads"
human -> ts "siteverify"
```

- **One Worker project, one deployment, three entry points:** `fetch` (website, API, index reads, reviewer page), `queue` (the poll, verify and generate
  jobs) and `scheduled` (the Cron Triggers). One codebase, one set of bindings (D1, R2, Queue, secrets).
- **D1 is the source of truth** for everything that changes (section 5). **R2 holds the published index and the encrypted backups, and nothing else.**
- **The index is a pure function of D1** (section 6): the generator is deterministic, so the same rows give the same bytes and the same hashes, which is what
  makes backups, restores and audits checkable.
- **The Queue** carries three kinds of job: `poll(seed)` (read the tags of one seed), `verify(seed, tag, commit)` (check one candidate version) and
  `generate` (write the index). Jobs are idempotent: running one twice changes nothing the second time.
- **Why this is one Worker and not several:** at this size (thousands of seeds, a few writes a minute) the cost of splitting is the cost of keeping
  several deployments in step; the module boundaries inside the project (section 20, stage 0) are what let one be cut out later.
- **Where the code lives:** a folder `service/` of this repository, with its own `package.json`, tests and `README`, **not part of `dev/test.tom` and not
  part of any release** (the suite must not need npm or a network). It shares this repository's fixtures (`tests/registry/`) and the test vectors of the
  hash and the names. It may move to its own repository without a change of code (open question 1).

## 4. Publishing by tags: the rule and its states

### 4.1 What a user does

1. **Sign up** on the website (section 10) and run `tomato seed login` once.
2. **List the seed once:** `tomato seed publish GIT_URL` in the seed's folder (it reads `[seed] name` from the local `tomato.toml`), or the web form.
   The registry reads the repository (section 8) and the seed is **pending** until its first version is recorded.
3. **Tag releases in the author's own repository, on any host:** `git tag v1.2.0 && git push --tags`. Nothing else: no Action, no CI, no webhook, no
   `tomato seed publish` per version. The registry finds the tag (section 8).
4. To be sure and quick, `tomato seed refresh dave/thing` asks the registry to read the repository **now**; so does `tomato seed publish` again.
   A user who asks for a version the index does not yet have (`tomato seed add dave/thing@1.2.0`) makes the registry read that repository at once
   (section 7). **Plain commits and branches never create versions.** A branch is followed only by an unlisted seed (`--unlisted --git URL --branch B`),
   which the registry never sees.

### 4.2 Which tags count

A tag name counts when it matches `^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-pre\.(0|[1-9][0-9]*))?$`: `v1.2.0`, `1.2.0`, `v1.3.0-pre.2`.
**Pre-releases use `-pre.N` only** and are never picked by default (`add` and `update` skip them, design section 4). Every other tag (`latest`,
`release-3`, `v1.2.0-rc.1`, `v1.2`) is **ignored**: it is counted in the seed's tag summary and nothing else. (A manifest may write another
pre-release word, `docs/manifest.md`; the registry does not list it. `tomato seed check` should say so: open question 12.)
Tags are read **all at once** (`git ls-remote --tags` semantics, section 8.2), not only the new ones, so a moved or deleted tag is noticed.

### 4.3 When a tag becomes a version

The verifier (section 9) reads `tomato.toml` **at the tag's commit** (an annotated tag is peeled to its commit). The tag becomes a version only if:

- the file exists, has a `[seed]` table (and no `[project]` table), and `[seed] name` is exactly the registered `owner/name`;
- `[seed] version` equals the tag's version (`v1.2.0` and `1.2.0` both mean version `1.2.0`);
- the manifest and the tree pass the structural checks of design sections 2 and 11 that need no parser (module file names, `[seeds]` has registered
  names only, no `git` or `path` form, a valid `tomato` minimum, the tree rules of design section 6, size caps).

**The service does not parse or compile the seed's `.tom` files** (section 9.3): that check stays with `tomato seed check` on the author's machine and with
a later sandboxed checker (stage 12). This is a change from design section 9.6, which listed "parse" among the verifier's checks: open question 10.

### 4.4 THE RULE, as states

The registry keeps **one row per tag it has seen** (`tags`) and **one row per version** (`versions`). The tag row moves along these states and never
backwards out of a final one:

```
                       ┌──────────── transient failure (host down, timeout, 429) ───────────┐
                       ▼                                                                      │
 new tag seen ──► seen ──► verifying ──► recorded      (a version row exists; FINAL)         │
 (grammar ok)      │            │                                                              │
                   │            ├──► rejected          (a permanent rule failed; FINAL, with a reason code)
                   │            └──► retry ─────────────────────────────────────────────────┘ (bounded, then rejected: host_unavailable)
                   ├──► skipped_backfill               (older than the backfill cap on first listing; verified later only on demand)
                   └──► conflict                       (another tag already recorded this version at a different commit; FINAL, flagged)
```

What the registry does on every read of a seed's tags (the **tag rules**; every row is a test of stage 3):

| Observation | What the registry does |
| --- | --- |
| A tag it has **never seen**, name matches the grammar | records the tag (`first_seen_at`, its commit) and queues a verification. **Recorded once**: it is never reconsidered because the same tag is seen again |
| A tag it has seen, **same commit** (the peeled commit, so re-creating an annotated tag on the same commit is nothing) | touches `last_seen_at`; nothing else |
| A tag it has seen, **a different commit** (the tag was **moved**) | **refuses the move and flags it**: the version and its commit and hash stay as first recorded (the first commit and hash win); a `tag_events` row `moved` goes to the reviewers' queue and the owner is told. For a tag still `seen`, `retry` or `rejected`, the recorded commit also stays: a reviewer may **re-arm** a *rejected* tag (never a recorded one) on the owner's request (section 14) |
| A tag it has seen is **no longer there** (deleted) | sets `gone_at`; **the version stays listed and unchanged**. Only a **yank** hides a version. A tag that comes back at the same commit clears `gone_at` |
| Two tags name one version (`v1.2.0` and `1.2.0`) at the **same commit** | one version; the second tag is recorded as an alias |
| Two tags name one version at **different commits** | the first recorded wins; the second becomes `conflict` and is flagged |
| `tomato.toml` at the commit names another seed or another version | `rejected` (`manifest_name_mismatch`, `manifest_version_mismatch`), shown to the owner. It is final for that tag: the owner publishes **the next version** (the honest cost of immutability); a reviewer may re-arm on request |
| `tomato.toml` is missing or has no `[seed]` (an old tag from before the seed existed) | `rejected` (`not_a_seed`); counted and not shown as an error unless the owner looks |
| A host answered with an error or timed out | **not recorded as rejected**: the tag stays `seen`/`retry` and is tried again with growing delays, at most `verify_attempts` times (a setting), then `rejected: host_unavailable` (re-armable) |
| **First listing** of a seed with many old tags | the newest `backfill_max_versions` tags by version are verified; **older ones become `skipped_backfill`** and are verified only if someone asks for that version (`add owner/name@OLD`) or a reviewer or the owner asks. (A server setting; the default is a proposal: 50) |

**Versions live in D1 (the source of truth) and in the generated, signed index in R2.** The user's `tomato.lock` pins the version, the commit and the content
hash, so even a registry bug cannot change what a lock builds (design section 3).

### 4.5 What this costs, honestly

- **A tag pushed with a wrong manifest cannot be fixed by moving it.** The owner publishes the next patch version (or asks for a re-arm of a rejected tag).
  This is the price of "recorded means final" and it is the same as for any immutable registry.
- **A race with the author:** an author who pushes the tag before the manifest commit is rejected once. `tomato seed check` and `tomato seed publish --dry-run`
  (stage 10) say so before tagging.
- **The registry trusts what the host serves at the moment it reads.** A host that serves one commit for a tag today and another tomorrow is caught as a
  moved tag; a host that serves different commits to different readers (to the registry and to a user) is caught by the **content hash in the lock**
  (design section 8, "A host serves different bytes").
- **Monorepos** (several seeds in one repository, `subdir`): one tag cannot carry two seeds' versions. The tag grammar of this decision has no seed prefix, so
  a repository with several seeds works only while their versions move together. A prefix form (`dave-thing/v1.2.0`) is **not decided**: open question 11.
- **ssh-only repositories:** the Worker can read only **https** git URLs (it cannot speak ssh, and it must never hold a user's keys). The pointer a client
  uses may be an ssh URL only when the seed also gives a public `read` https URL for the registry; otherwise it is refused. Open question 8.

## 5. The D1 schema

Tables and **key columns** (the migrations of stage 1 are the real text; column lists here are what a builder must not forget, not a frozen schema).
Times are Unix seconds (UTC). Every table has `id INTEGER PRIMARY KEY` unless a natural key is named. IDs that leave the server (a status URL, a token prefix)
are random strings, never row numbers. Foreign keys are on.

**Accounts and sign-in**

| Table | Key columns and constraints |
| --- | --- |
| `accounts` | `username` **UNIQUE** (the shape of design 1.2), `skeleton` (lookalike key, indexed), `email` (as given, private), `email_key` **UNIQUE** (lowercased, `+tag` removed: one account per mailbox; a setting), `email_verified_at`, `status` (`active`, `suspended`, `deleted`), `created_at`, `pin` (opaque, changes only by a reviewer's act), `similar_to`, `recovered_at`, `package_cap_override` (NULL = the setting), `verified_at`, `verified_by` (reviewer id), `verified_how` (`profile`, `domain`, `email`, `call`, `id_seen`, `other`), `verified_note` (short, at most 500 characters: never an ID number) |
| `usernames_reserved` | `skeleton` **UNIQUE**, `reason` (`word`, `tombstone`, `reserved_for`), `holder_note`. A deleted or banned account's name becomes a row here: never reissued |
| `login_links` | `token_hash` **UNIQUE**, `email_key`, `purpose` (`signup`, `login`, `email_change`), `username` (for sign-up), `expires_at` (15 minutes), `used_at`, `ip_hmac` |
| `passkeys` | `account_id`, `credential_id` **UNIQUE**, `public_key`, `sign_count`, `transports`, `label`, `created_at`, `last_used_at` |
| `recovery_codes` | `account_id`, `code_hash`, `used_at` (ten per account, shown once) |
| `sessions` | `id_hash` **UNIQUE**, `account_id`, `csrf_hash`, `created_at`, `last_seen_at`, `expires_at` (30 days sliding) |
| `api_tokens` | `account_id`, `token_hash` **UNIQUE** (SHA-256), `prefix` (the first characters, shown in lists), `label`, `scopes` (JSON: `publish`, `yank`, `names`, `read-account`), `seeds` (JSON list or NULL), `expires_at`, `created_at`, `last_used_at`, `revoked_at` |
| `device_codes` | `device_hash` **UNIQUE**, `user_code` **UNIQUE** (8 characters, no look-alikes), `scopes`, `account_id` (NULL until approved), `status` (`pending`, `approved`, `denied`, `used`), `expires_at` (10 minutes), `interval_s`, `ip_hmac` |

**Seeds, tags, versions** (the heart: section 4)

| Table | Key columns and constraints |
| --- | --- |
| `seeds` | `owner_id`, `name`, `name_key` (`-` read as `_`), **UNIQUE** (`owner_id`, `name_key`); `git_url` (what clients fetch), `read_url` (an https URL the registry reads; equal to `git_url` when that is https), `subdir`, `status` (`pending`, `active`, `suspended`, `withdrawn`, `taken_down`), `created_at`, `first_listed_at`, `moved_to`; **poll state:** `next_poll_at` (indexed), `last_poll_at`, `poll_interval_s`, `poll_failures`, `tag_set_hash` (hash of the sorted `(tag, oid)` pairs of the last successful read: nothing to do when it is unchanged), `last_new_version_at`, `host` (indexed: for per-host politeness), `lease_until` |
| `tags` | `seed_id`, `tag`, **UNIQUE** (`seed_id`, `tag`); `version` (parsed), `tag_oid` (what the ref advertises), `commit_oid` (peeled), `first_seen_at`, `last_seen_at`, `gone_at`, `state` (`seen`, `verifying`, `retry`, `recorded`, `rejected`, `skipped_backfill`, `conflict`), `reason` (a code, never free text from the host), `attempts`, `next_attempt_at`, `moved_commit_oid` and `moved_seen_at` (the flagged move; the recorded commit never changes) |
| `versions` | `seed_id`, `version`, **UNIQUE** (`seed_id`, `version`); `is_pre`, `tag_id`, `commit_oid`, `content_hash` (`sha256:...`, the seed hash v1), `tomato_min`, `modules` (JSON), `requires` (JSON: the `[seeds]` table), `published_at` (the commit's author date: **dates only, never names or emails**), `listed_at` (the service's clock). **No UPDATE of these columns is ever issued**: a trigger rejects it (stage 1 test) |
| `yanks` | `version_id`, `by` (`owner` or `reviewer`), `kind` (`bug`, `security`, `malware`), `reason`, `actor_id`, `created_at`, `undone_at`, `undone_by` |
| `tag_events` | `seed_id`, `tag`, `kind` (`moved`, `conflict`, `gone`, `reappeared`, `rejected`), `old_commit`, `new_commit`, `at`, `review` (`open`, `kept_first`, `re_armed`, `yanked`, `noted`), `reviewer_id`, `note`. This is the reviewers' queue for moved tags |
| `verifications` | `seed_id`, `tag`, `commit_oid`, **UNIQUE** (`seed_id`, `tag`, `commit_oid`), `state`, `error_code`, `bytes_fetched`, `objects`, `ms`, `started_at`, `finished_at` (one job's record; the idempotency key of the job) |

**People's decisions and abuse**

| Table | Key columns and constraints |
| --- | --- |
| `verification_requests` | `account_id`, `status` (`open`, `needs_more`, `approved`, `declined`), `evidence_kinds` (JSON list of what the owner offers: `profile`, `domain`, `email`, `call`, `id_offered`), `evidence_text` and `links` (**deleted `evidence_retention_days` after the decision**), `decided_by`, `decided_how` (as `accounts.verified_how`), `decided_at`, `note`. **No column can hold a file or an image** |
| `short_name_requests`, `short_names` | as design 18.9: `seed_id`, `name`, `status`, `decided_by`, `reason`; `short_names.name_key` **UNIQUE**; `released_at` (held 90 days) |
| `reports` | `seed_id`, `version`, `kind`, `text`, `contact` (optional), `reporter_account_id`, `ip_hmac`, `status`, `decided_by`, `created_at` |
| `pow_used` | `challenge_id` **UNIQUE**, `expires_at` (a solved challenge is accepted once; rows are deleted after expiry) |
| `rate_counters` | `key` (e.g. `ip:HMAC:signup`), `window_start`, `count`, **UNIQUE** (`key`, `window_start`): exact per-account and per-IP quotas (Cloudflare's rate-limit rules in front handle bursts) |
| `settings` | `key` **UNIQUE**, `value` (JSON), `updated_by`, `updated_at`: **every number of section 17** is a row here with a default in code |
| `reserved_words`, `disposable_domains` | the lists a reviewer edits (design 1.2, 9.7) |
| `audit_log` | `at`, `actor_kind` (`account`, `token`, `reviewer`, `system`), `actor_id`, `action`, `target`, `detail` (JSON), `public` (0/1). **Append-only: triggers reject UPDATE and DELETE** (a test); rows older than `audit_retention_days` are pseudonymised by a job, not deleted |

**The index**

| Table | Key columns and constraints |
| --- | --- |
| `index_state` | one row: `serial`, `head_sha256`, `dirty` (0/1), `lease_until`, `generated_at` |
| `index_pieces` | `serial`, `shard`, `sha256`, `size`, **UNIQUE** (`serial`, `shard`): what the head of each serial listed |
| `outbox_mail` | `to`, `template`, `data` (JSON), `status`, `attempts`: mail is queued in the same transaction as the act that causes it and sent by the consumer (the **only** place that holds the mail provider's key) |

Indexes the queries need: `seeds(next_poll_at)`, `seeds(host)`, `tags(seed_id, state)`, `tags(state, next_attempt_at)`, `versions(seed_id)`, `accounts(skeleton)`,
`tag_events(review)`, `audit_log(at)`, `rate_counters(window_start)`.

**Design rules for the schema:** a published fact has no UPDATE path (versions, the audit log); a person's decision has a row with `decided_by`, `decided_at`
and a reason; nothing stores a file, an image, an author's name or an author's email from a git repository; every row that holds personal data is named in
section 16 with its retention.

## 6. The read path

**What a client reads:** `GET /index/head.toml`, `/index/head.toml.sig`, `/index/pieces/SHA256.tar` (design 9.3; format 1, unchanged). Nothing here touches D1.

1. **Generator.** After a version is recorded, a yank is made, a short name is granted, or a policy changes, the job sets `index_state.dirty` and queues a
   `generate` message with a delay (`generate_debounce_s`, default 20 s) so a burst of changes makes one serial. A safety cron (every 5 minutes) queues one when
   `dirty` is set and no job is running. A **lease** (`lease_until` in `index_state`, taken by one conditional `UPDATE`) lets only one generator run.
2. **Pieces.** The tree is cut into **shards**: `meta` (`config.toml`, `policy.toml`, `names.toml`, `yanks.toml`) and one piece for each first hex digit of
   `sha256(owner)` for `owners/` and `seeds/` (so 17 pieces at launch; the number of shards is a setting). A change rewrites only the pieces whose bytes
   changed, so a client downloads only those. **The generator is deterministic:** files sorted bytewise, tar headers with fixed mtime, owner, mode and order,
   TOML written by one serializer with a fixed key order. The same D1 rows give the same bytes (stage 4 test, and the restore drill of section 13).
3. **Order of writes: pieces, then the head.** Pieces go to R2 under `pieces/SHA256.tar` (`put` if absent: an existing key is never overwritten). Then
   `head.toml` is built (serial + 1, `generated`, `previous` = hash of the previous head, the list of pieces), signed (section 12) and written, and
   **last** `index_state` is committed. The head is the only mutable object: a client never sees a head whose pieces are missing.
   **A known tiny race:** `head.toml` and `head.toml.sig` are two requests; a client that gets the head of serial N and the signature of N+1 fails once
   (E687). The service also keeps each head as an immutable `heads/SERIAL.toml(.sig)` and serves the two from one snapshot where it can; the client's
   one retry after a short wait is a small change for stage 10 (open question 13).
4. **Serving.** The Worker route `/index/*` answers from R2 through Cloudflare's Cache API: `head.toml` and `.sig` with `public, max-age=30,
   stale-while-revalidate=300` and an `ETag`; pieces `public, max-age=31536000, immutable`. The answer to a flood is the cache, not D1.
   **Where the index is served is a setting** (the client takes any URL): through the Worker at `/index/` first (one hostname, the built-in client constant);
   an R2 public bucket on its own hostname keeps the load off the Worker's request count if the traffic grows (open question 14).
5. **A new version appears for an asker quickly:** the status call of a refresh (section 7) carries the `index_serial` that will include the version, and a
   client may fetch the head again until its serial is at least that one.
6. **Mirrors:** any host that serves the same relative paths. Anyone can mirror, and the client trusts the signature, not the place (design 9.4).
7. **The audit trail in a git repository (a read-only witness, pull-based).** A small script, `service/tools/mirror`, run on **any machine by cron or by any CI**
   (not by the Worker, so the registry holds no push credential), does what a client does: `tomato seed registry update` against the live index with the
   registry's key (so a mirror uses the same checks as every user), then copies `head.toml`, `head.toml.sig` and the extracted tree into a working tree of a git
   repository and commits once per serial (`index serial 1042 head sha256:...`), signed by the mirror's own key. The repository can live on **any** git host
   (GitHub is allowed, never required). Because the tree files say what is true now (design 9.3), **the git history of the tree is the history of the
   registry**: who was listed when, which version appeared, which yank was made and undone. It is an independent witness of the registry's honesty: a
   registry that rewrote a past head would be caught by the chain of `previous` hashes and by this history. The mirror's signing key and host are Davis's
   choice (open question 15).

## 7. The write endpoints

JSON over https under `/api/v1/` (a setting-level detail until stage 10 releases the commands that use it, section 2). `Authorization: Bearer TOKEN` for
commands, or the session cookie plus a CSRF token for the website. **Every write is idempotent** with an `Idempotency-Key` header (kept 24 hours).
Errors are `{"error": CODE, "message": TEXT, ...}` with the code stable for a command to print the right line. **No endpoint takes a version, a commit or
a hash from the client**: the registry reads those from git itself (section 9). "Human" means the one function of section 11.

| Request | Auth, scope | Human check | Does | Limits (settings, defaults are proposals) |
| --- | --- | --- | --- | --- |
| `POST /api/v1/seeds` `{name, git, subdir?, read?}` | token `publish` (or session) | **yes** (Turnstile on the web form, proof of work from a command) | lists `OWNER/name` under the token's account: name rules (design 1.2), URL rules (section 9.1), **the account's seed cap** (section 11.5), one immediate read of the tags (section 8); answers 202 with a status URL; the seed is `pending` until a version is recorded | 5 per account per day; 10 per IP per day |
| `POST /api/v1/seeds/OWNER/NAME/refresh` | token `publish`, the owner | no | reads the tags of that repository now | 1 per seed per 60 s, 20 per account per hour |
| `POST /api/v1/ask` `{seed, version}` | **none** | rate limit only | **a user asks for an unseen version**: if the seed is listed and the version string is valid, queues a read of that repository at once and answers 202 with a status URL. Answers from D1 when the version's tag is already known (`rejected` with the reason; `skipped_backfill` is verified now) | **1 read per seed per 60 s for everyone** (so a crowd cannot hammer a host), 20 per IP per hour |
| `GET /api/v1/seeds/OWNER/NAME` and `.../versions/V` | none | no | the seed's state, its tags' states and reasons, the status of a version: `pending`, `listed`, `rejected` (the rule), `skipped_backfill`; `index_serial` | cacheable for a few seconds |
| `PUT /api/v1/seeds/OWNER/NAME/source` `{git, subdir?, read?}` | token `publish`, the owner | no | a new location. **Allowed only if** every recorded version's tag is found at the new location with the same commit (and so the same hash): a move can never swap content | 2 per seed per day |
| `DELETE /api/v1/seeds/OWNER/NAME` | token `publish`, the owner | no | withdraws a seed that has **no listed version** (it never reached the index). A seed with versions is yanked, not deleted | |
| `POST .../versions/V/yank` `{kind, reason}`, `DELETE ...` | token `yank`, the owner | no | the owner's yank and its undoing (design 4, 17) | 30 per account per day |
| `POST /api/v1/names` `{seed, name}`, `GET`, `DELETE` | token `names` | no | short names (design 18.9) | 5 open requests per account |
| `POST /api/v1/verification` `{kinds, text?, links?}` | session or token `read-account` | yes | opens a **verification request** (section 11.5) | 1 open per account |
| `POST /api/v1/reports` `{seed, version?, kind, text, contact?}` | none | yes | a report (design 17.10) | 10 per IP per day |
| `GET /api/v1/challenge?purpose=P` | none | no | a proof-of-work challenge (section 11.3) | 60 per IP per hour |
| `POST /api/v1/device`, `POST /api/v1/device/token` | none | no | the device-login flow of design 1.3 (section 10) | 10 per IP per hour; the poll honours `interval` |
| `GET/POST/DELETE /api/v1/tokens` | **session only** | no | a token cannot make a token | 20 tokens per account |
| `GET /api/v1/me` | token `read-account` | no | the account, its seeds and their states (the cap and how many are used) | |

**Website routes** (server-rendered HTML, no framework, a strict CSP with a nonce): sign-up, email-link landing, passkey registration and sign-in, account,
tokens, the device approval page, the seed pages and forms (list, short name, verification request, report), `/admin` (section 14). **Cookies:** `__Host-`
session, `HttpOnly`, `Secure`, `SameSite=Lax`; every state-changing form has a CSRF token.

**Notices by mail** (links, security notices, reviewers' answers; design 1.3), through the outbox: a new token, a publish from a new token, a moved tag
on your seed, a rejected tag, a yank, a decision on a request, a change of email (with a 7-day cancel window).

## 8. The tag-polling worker

### 8.1 Choice: Cron Triggers feed a Queue; the Queue's consumer reads one seed per message

**Chosen:** one Cron Trigger every minute (the **poll tick**) takes the seeds that are due and sends one `poll(seed)` message each to a Queue; the Queue's
consumer reads the tags of one seed, writes D1, and schedules the next read. A second Cron Trigger (every 5 minutes) runs housekeeping: expired links and
challenges, stuck leases, retries that are due, the generate safety net; a third (daily) runs the backup (section 13).

**Why this and not the others:**

| Option | Verdict |
| --- | --- |
| **Cron alone** (the tick reads the seeds itself) | Simple, but one slow or hostile host stalls the tick, there are no retries or per-seed isolation, and every read shares one invocation's budget (on the Free plan: 50 subrequests and 10 ms of CPU for the whole tick). Fine for a prototype; not for thousands of seeds |
| **Durable Objects** (one per seed, an alarm for each) | The most exact schedule and natural one-at-a-time per seed, but thousands of objects to bill and operate, the state must still be in D1 for the reviewers' queries ("which seeds are due, which tags moved"), and alarm failures are one more mode to handle. **A D1 row and a lease column already give "one reader per seed"** (`UPDATE ... WHERE lease_until < now` and check the changed-row count). A DO is **kept in reserve** for one job only: a global, exact **per-host rate limiter** if the host politeness of section 8.3 outgrows D1 counters |
| **Cron + Queue (chosen)** | Each message is one seed with its own invocation budget, **retries with backoff and a dead-letter queue come with the Queue**, concurrency is a setting of the consumer, and a burst (a user's `ask`, a mass refresh) is smoothed. Cron is the clock; the Queue is the work |

### 8.2 What one `poll(seed)` does

1. Take the seed's lease (a conditional `UPDATE`); if it is taken, drop the message.
2. **List the tags with `git ls-remote --tags` semantics, over https, with no `git` binary:** git's smart HTTP protocol, **protocol v2 `ls-refs`** with
   `ref-prefix refs/tags/` and `peel` (so an annotated tag shows its commit); on a host that speaks only v0/v1 the advertisement of
   `info/refs?service=git-upload-pack` is parsed instead (its `^{}` lines are the peeled commits). A host with only the old "dumb" protocol is reported to
   the owner (`host_unsupported`). The request carries a fixed `User-Agent` that names the registry and a contact page, never credentials.
3. Compute `tag_set_hash` over the `(tag, tag_oid)` pairs. **Unchanged: write the next poll time and stop** (one D1 write).
4. Otherwise apply **the tag rules of section 4.4** to each pair against the seed's `tags` rows in one D1 batch (a transaction): record new tags, flag moved
   ones, mark deleted ones, and queue `verify(seed, tag, commit)` for each new candidate. At most `verify_per_poll` (default 10) candidates per read, the
   newest first; the rest wait for the next read, so a seed with a thousand tags cannot starve the queue.
5. **First listing:** the same read, with the backfill cap of section 4.4 (the rest are `skipped_backfill`).
6. Set the next poll time (below), clear the lease, set `dirty` if anything became listed.

A **tag list larger than `tags_max`** (default 2,000) or a response over `ls_refs_max_bytes` (default 2 MB) is refused: the seed gets a flag the owner sees
(`too_many_tags`), and the registry keeps what it has. A **repository that now answers 404 or 401** counts as a failure, never as a deletion of versions.

### 8.3 The schedule: spread out, and less often for quiet seeds

- **Spread:** every seed's first `next_poll_at` is `listed + (hash(seed_id) mod poll_base_s)`, and every later one adds ±10% jitter, so the work never
  arrives as a wave. The tick takes `poll_batch` (default 60) due seeds ordered by `next_poll_at`, and **pushes their `next_poll_at` forward by a lease
  (10 minutes) before sending**, so a slow queue never sends one seed twice.
- **Quiet seeds are read less often:** `interval = clamp(poll_base_s × (1 + idle_days / 7), poll_base_s, poll_max_s)` where `idle_days` is the time since the
  seed's last new version or tag; the defaults (settings, **proposals**) are `poll_base_s` = 6 hours and `poll_max_s` = 7 days: a seed with a release this
  week is read about every 6 hours, one idle for a year about every 7 days. **A failing host backs off** (×2 per failure up to `poll_max_s`) and a seed that has
  failed for `poll_dead_days` (default 60) is marked `unreachable` for the owner, never delisted.
- **The other triggers bypass the schedule but not the limits:** `refresh` (1/min/seed), `publish` (once), and `ask` (1/min/seed for everyone) queue a poll at
  once; the 60-second per-seed floor is what keeps the registry from being a tool for hammering a host.
- **Politeness toward hosts:** a per-host token bucket (a D1 counter by `seeds.host`; default 30 reads a minute for one host, a setting) and a stop on
  `429`/`403` with `Retry-After`. **Real risk to name:** Workers fetch from shared Cloudflare addresses, and a big host may throttle them. The poller sits
  behind an interface (`TagSource`) so the same code can run from a small machine of Davis's if a host blocks the Worker (open question 9).
- **Capacity (arithmetic, to be checked against the real quotas):** 1,000 seeds at an average of 12 hours is about 2,000 reads a day; 20,000 seeds about
  40,000 a day, that is 28 a minute. Each read is 1 or 2 subrequests and a handful of D1 rows, an order of magnitude below D1's included usage (section 18).

## 9. The verifier

The verifier is the Queue consumer's second job, `verify(seed, tag, commit)`: **everything it does is reading bytes**. It never executes anything from a seed.

### 9.1 What it accepts to fetch

- **Only `https` URLs** whose host is a public DNS name: no IP literal, no `localhost`, no port other than 443, no user-info, no fragment, at most 2 redirects and
  only to **https** URLs of the same rule (re-checked at each hop). A URL with a `-` start, a space or a control character is refused. (A `file:`, `ssh:`,
  `git:` or `ext::` URL is never fetched by the registry: design 8, "Hostile git URL".) The Worker cannot reach a private network, and **this check is made in
  code as well**, so it does not depend on that fact.
- **No credentials, ever.** A private repository answers 401/404 and is reported `host_unavailable`; the registry reads public repositories only (open question 16).
- **Test mode** may allow `http://127.0.0.1:PORT` so the local tests can use a real git server; it is chosen only by the build's environment name and a test checks
  that the production configuration refuses it.

### 9.2 The fetch and the limits

1. From the tag the poller recorded, take the **advertised object id of the tag** (for an annotated tag, the tag object; the commit is peeled from it) and
   **`want` exactly that** with protocol v2 `fetch`, `deepen 1`, no `filter`: a shallow fetch of one commit's tree. A tip a host advertises is always allowed to
   be wanted, so this works where fetching an arbitrary commit by id does not (design open question 16); a host that refuses is `host_unsupported`.
2. **Limits (all settings):** response body at most `fetch_max_bytes` (default 8 MB; **counted while streaming and aborted**, not after), wall time
   `fetch_max_ms` (25 s), at most `pack_max_objects` (default 5,000) objects, any one inflated object at most 1 MB (`max_file_bytes`), inflated total at most 5 MB
   (`max_tree_bytes`), tree depth at most 16, at most 500 files. The **inflate loop enforces the caps as it goes**: a small pack that inflates to gigabytes (a bomb)
   stops at the cap, not after memory is gone.
3. The pack reader is **our own, small and strict** (about 400 lines: pack header, object headers, `OFS_DELTA` and `REF_DELTA` with a delta-depth cap, SHA-1 of every
   object checked against its id), not a general git library, because the limits must live inside the loop and the input is hostile. A reviewer reads it in one
   sitting. (A well-known library may replace it only if the stage's tests, including the bomb and the delta-chain cases, pass with its limits applied.)

### 9.3 What it checks, and what it never does

- **Tree rules** (design section 6): regular files and directories only (a symlink or a submodule entry: `rejected: bad_tree`), no `..`, no absolute path, no `.git`
  component, no two paths equal when case is folded, no file over the cap, nothing else over a cap. Paths and names are compared as bytes, not decoded.
- **The seed hash v1** (design section 6), computed from the blobs' raw bytes under `subdir`: sorted paths, `sha256` of each file, mode `755` or `644`, lines,
  `sha256:` of the concatenation. A top-level `builds/` is left out as the design says. **The test vectors of stage 2 are made by the repository's own
  `tomato seed hash`** and by an independent loop with `sha256sum`, so the TypeScript and the Tomato implementations cannot drift apart.
- **`tomato.toml`** at the commit: parsed with a TOML 1.0 library under a size cap; the checks of section 4.3. **The `.tom` files are not parsed, compiled or run.** The only
  look into them that is allowed is lexical and bounded: a file name check, a text-file check (a NUL byte or an invalid UTF-8 text file is `rejected: not_text`), a
  scan for secret-looking private-key blocks (`-----BEGIN ... PRIVATE KEY-----`), and (optional, stage 12) the `!name(` foreign declarations as a plain line scan for
  the listing's `symbols`.
- **What it stores:** `content_hash`, `commit_oid`, `modules`, `requires`, `tomato_min`, `published_at` (the commit's date), the description and licence strings (length
  capped). **It does not store** a commit message, an author's or committer's name or email, or any file's text.
- **It runs no seed code and spawns nothing:** there is no `git` binary and no shell in a Worker; the verifier has no `eval`, no dynamic import and no way to
  write outside D1 and R2. This is the property design 11 asks for ("running a stranger's code on the registry would be a remote-execution service"), and it is what the
  **sandboxed runner of design 18.4 stays separate for**.
- **Idempotent and recorded:** a `verifications` row per `(seed, tag, commit)`; running it again returns the stored result. A result that is a final rejection
  stays; `host_unavailable` retries (section 4.4).

### 9.4 Outcome

`recorded`: one transaction inserts the `versions` row (with `UNIQUE (seed_id, version)` as the last line of defence for the rule), sets the tag `recorded`, sets the
seed `active` and `first_listed_at` if it is the first, writes an `audit_log` row, sets `dirty`. A version that conflicts with an existing row (the constraint fires)
is `conflict`. No code path updates a version row.

## 10. Accounts and sign-in (D166a)

The design is in `docs/package-registry-design.md` section 1.3 (username rules, link and passkey sign-up, sessions, tokens, device login, recovery). **What this
document adds is how it is built and tested:**

- **Sign-up** is a form (username, email, Turnstile) that sends a one-time link (15 minutes, single use, stored as a hash). **The account does not exist until the
  link is clicked**, so every account has a verified mailbox. The link page asks for a passkey and shows ten recovery codes once. No password exists anywhere.
- **Passkeys** (WebAuthn, discoverable credentials): registration and sign-in verified in the Worker. The build agent tries a maintained server library that runs under
  workerd first (`@simplewebauthn/server` is the candidate) and keeps it if its tests pass with the stage's fixtures; if it does not run there, it writes the small part
  needed (CBOR, COSE keys for ES256 and EdDSA, the `authenticatorData` checks, the sign counter). Either way the **tests use recorded WebAuthn fixtures** (a registration and an
  assertion made once by a software authenticator and stored in the repository), so no browser is needed.
- **Device login** (`tomato seed login`): `POST /api/v1/device` gives a `device_code`, a short `user_code` and the page `/device`; the user approves the named
  scopes in a signed-in browser; the CLI polls `POST /api/v1/device/token` (at the stated `interval`, with `slow_down`) and receives the token **once**. This is
  the shape of RFC 8628. The token is `tsd_` plus 32 random bytes in base32 and a checksum, stored as a SHA-256 hash, shown once.
- **Mail** goes through the `Mailer` interface and the `outbox_mail` table (section 5). The provider is a setting (open question 5); the build brief writes a
  `FakeMailer` (an in-memory list the tests read) and one HTTP-API adapter written against the provider's documented JSON, with its network call mocked in tests.
  **SPF, DKIM and DMARC on `tomatolang.com` are Davis's setup** and part of the launch checklist (section 20, stage 13), not of any build task.
- **One account per mailbox** (`email_key`: lowercased, `+tag` removed; a setting) and a list of disposable-email domains refused (a setting, editable by a reviewer).
- **Lookalike rule, reserved words, tombstones:** as design 1.2 (skeleton equal: refused; one edit away from an older name: allowed and flagged for a reviewer).
  The test vectors of the rule are shared with the client's own username check (`docs/manifest.md`, "Usernames").

## 11. Abuse controls (D168a)

### 11.1 One internal function

Every place that must tell a person from a script calls **one function** and nothing else:

```ts
// service/src/abuse/human.ts: the only code that knows which scheme is in use
type Purpose = 'signup' | 'login_link' | 'list_seed' | 'verify_request' | 'report';
type HumanResult =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'invalid' | 'expired' | 'replayed' | 'unavailable'; challenge?: ChallengeOffer };
function requireHuman(env: Env, req: Request, purpose: Purpose, who: { ip: string; accountId?: number }): Promise<HumanResult>;
```

It reads the proof from the request (the Turnstile response field, or the proof-of-work payload header), picks the scheme from a setting
(`human_check.web`, `human_check.cli`: `turnstile`, `pow`, `both`, `off` for local tests) and returns a result. **Swapping the scheme (another
CAPTCHA, a paid service, a stricter proof of work) is a change inside this file and a setting; no route changes.** A test proves that no other file
imports a scheme (a lint-style test greps the imports).

**Required (decided, D168a):** `signup` and `list_seed`. **Settings, default on, my addition:** `login_link` (a link request sends mail, so it is an email-bombing tool),
`verify_request` and `report` (they create a row a person must read). Reads, `refresh`, `ask`, the device flow and yanks are protected by limits (11.4), not by this.

### 11.2 Turnstile (web forms)

The sign-up and list-seed forms embed the widget; the Worker verifies the token with Cloudflare's `siteverify` (secret, token, the client's IP as `remoteip`, an
idempotency key), and treats a verification that **cannot be reached** as `unavailable`: **it fails closed for sign-up and listing** (a message to try again) and
may be set to fail open for reports. **The free plan is enough** as far as Cloudflare's page shows (read 2026-11-29: up to 20 widgets and 10 hostnames per widget, unlimited
challenges and verifications; no any-hostname widgets; 7 days of analytics); the build agent reads the page again and writes what it found in the stage's notes. Cloudflare publishes
**test site keys and secrets** (always pass, always fail, token already spent) that the tests use through the fake `fetch`, so no real widget is needed.

### 11.3 Proof of work for command-line clients (ALTCHA-style)

A command-line client cannot show Turnstile. `tomato seed publish` therefore asks for a **proof-of-work challenge** first (`GET /api/v1/challenge?purpose=list_seed`)
and attaches the solution to the request. **How it works** (the scheme ALTCHA uses, written by us in about 100 lines so nothing external is trusted with it):

1. The server picks a random `number` between 0 and `maxnumber`, a random `salt` that carries an **expiry** and the purpose, and computes
   `challenge = SHA-256(salt + number)`. It sends the client `{algorithm: "SHA-256", challenge, salt, maxnumber, signature}`, where `signature = HMAC-SHA-256(secret, challenge + salt)`.
   **The server stores nothing** for this: the secret number is not sent, only its hash.
2. The client tries `n = 0, 1, 2, ...` until `SHA-256(salt + n)` equals `challenge`. On average that is `maxnumber / 2` hashes. It sends back `{salt, challenge, number, signature}`.
3. The server recomputes the HMAC (so the challenge was really issued by it and was not edited), checks the hash of `salt + number`, checks the expiry in the salt, and records
   `challenge_id` in `pow_used` so **a solved challenge works once**.

**What it does, and its limit, said plainly.** It **does not tell a human from a script**; a script solves it too. It **only makes each request cost CPU time**, so
creating thousands of seeds costs thousands of solutions. An attacker with real hardware, or a GPU, or a botnet, pays very little: SHA-256 is cheap for them. (Newer
ALTCHA versions use memory-hard key derivation for this reason; the scheme sits behind the one function, so it can be replaced.) The difficulty is a setting
(`pow.maxnumber`, `pow.ttl_s`) and **can be raised for one IP or one purpose while an attack lasts**. **The CLI's own cost matters:** the client is written in Tomato and its
SHA-256 is `std/hashlib`, which is much slower than native code; stage 10 **measures it on the real client and sets the default so that a laptop solves in about two
seconds**, and the proof of work is only asked for listing, which a person does rarely.

**So proof of work is never the only defence.** It is combined with, in this order: **email verification** (no account without a clicked link, `email_key` unique), **limits per IP
and per account** (11.4), **the cap of 25 seeds** (11.5), the reserved words and the lookalike rule, and **a reviewer's manual look at short names** and at the flagged
queues. Each layer is cheap alone and none is trusted alone.

### 11.4 Rate limits

Two layers: **Cloudflare's own rate-limiting rules on the routes** (edge, cheap, per IP burst) and **exact counters in D1** (`rate_counters`, per account and per IP;
IP addresses are stored only as a keyed HMAC, section 16). Defaults are proposals and all are settings:

| What | Default |
| --- | --- |
| sign-ups | 5 per IP per day; 3 links per mailbox per hour and 10 per day |
| list a seed | 5 per account per day; 10 per IP per day |
| `refresh` | 1 per seed per minute; 20 per account per hour |
| `ask` | 1 read per seed per minute **for everyone**; 20 per IP per hour |
| a token's requests | 60 per minute, burst 10 |
| reports | 10 per IP per day |
| per-account new quota (optional, **off by default**): fewer listings in the first days | the rising quota of design 9.7 stays as a setting; the **flat cap of 11.5 is the decision** |

### 11.5 The cap of 25 seeds, and manual verification

- **The cap:** an account may hold at most `package_cap` (default **25**; **a server setting, not a promise**) seeds in the states `pending`, `active` or `suspended`
  (a `withdrawn` seed does not count). `accounts.package_cap_override` lets a reviewer set another number for one account.
- **Past the cap, the listing is refused** with HTTP 403 and
  `{"error":"package_cap_reached","cap":25,"used":25,"verify_url":"https://seeds.tomatolang.com/account/verify"}`. The command prints one line that says how to ask:
  `You have 25 seeds, the most an unverified account may list. To list more, ask a person to verify the account: tomato seed verify-request, or https://seeds.tomatolang.com/account/verify.`
- **A verified account** has `verified_cap` (setting; default 500, and `package_cap_override` beyond). Verification **lifts the cap only**; it does not exempt anyone from the other rules.
- **The request.** The owner opens a **verification request** on the website or with `tomato seed verify-request` (which sends the same form) and submits **whatever
  evidence they have and choose to give**, any of: a link to a known profile or site; **a domain they control** (the registry offers a challenge string to put at
  `https://DOMAIN/.well-known/tomato-seeds-verification` or in a DNS TXT record, which a **job can check automatically**, but a person still decides); a message sent from a
  known email address; a **short video call** with a reviewer; or **an ID, if they choose**. A reviewer (Davis, or one he named) decides (section 14).
- **The registry NEVER stores ID images, or any file.** There is no upload field and no column or bucket for one. If the owner chooses to show an ID, the reviewer
  arranges **a private channel outside the registry** (a call where it is shown, or an encrypted message), looks, decides, **and deletes it**. What the registry keeps
  is **a note of who verified, how and when**: `verified_by`, `verified_how` (`profile`, `domain`, `email`, `call`, `id_seen`, `other`), `verified_at`, and a short
  `verified_note` that the page warns must not contain an ID number or a document's details. The free text and links of the request are deleted
  `evidence_retention_days` (default 30) after the decision. A test asserts that no table has a blob column and that the request form has no file input.
- **Declined or needs more:** the owner gets the reason by email, may add evidence, and may ask again; a decline is not a ban and does not touch the seeds already listed.
- **Whether "verified" is shown publicly** (a field in `owners/USER.toml`) is not decided (open question 7); until then the index carries nothing about it.

## 12. Signing keys and rotation

- **What is signed:** only the head (`head.toml`), as an SSH signature in the namespace `tomato-seeds-index-v1` (design 9.3, built in the client as `ssh-keygen -Y verify`).
  The pieces are covered by the hashes in the head, so **one signature per serial covers every byte**.
- **The algorithm and the code:** ed25519. The Worker signs with WebCrypto (`crypto.subtle`, Ed25519) and **writes the SSHSIG envelope itself** (the `SSHSIG` magic, version 1,
  the public-key blob, the namespace, the hash algorithm `sha512`, and the signature blob: about 60 lines). **The test is the real tool**: the stage's test signs a head and runs
  `ssh-keygen -Y verify` on it, locally, with no network, and the same head goes through the repository's own client (`tomato seed registry add NAME FOLDER --key KEY`).
- **Where the private key lives:** a Worker secret (`INDEX_SIGNING_KEY`, PKCS8, base64). It is **read by one function, `signHead`, called only by the generator** (a test fails if
  another module imports it), never logged, never stored in D1 or R2, never in a backup. Davis makes the key and puts it in the secret himself: `service/tools/keygen` (stage 4) writes
  a key pair and prints the OpenSSH public line, the fingerprint and the PKCS8 text, with no network; **no agent has the production key, and the test key is a different,
  committed, public one** (as `tests/registry/keys/registry` is today).
- **The public key** is in the client's release (`builtin_keys()`, design 9.4) and on the website, with its fingerprint; a client takes keys **from its own settings, never from the index**.
- **Rotation (planned, with notice).** (1) Make key 2. (2) **Ship a client release that lists keys 1 and 2** (the client already accepts several keys). (3) Wait until Davis judges
  enough users have updated (`tomato update` is how they do). (4) Switch the Worker secret to key 2: from then on heads are signed by key 2; a client that has both verifies, one that
  has only key 1 sees E687 and is told to `tomato update`. (5) A later release drops key 1. **The window of step 3 is the honest cost of having the key in the client.**
  Optional, needs a small client change: during the window the service also serves `head.toml.sig.2`, signed by the new key, and a client tries both.
- **Compromise (unplanned).** The online key can only sign heads, so an attacker holding it can publish a head with a new, malicious version under any owner (design 1.1,
  8, 9.4); locks already in use are unaffected because they pin hashes. The response: stop the Worker's signing (delete the secret: no new head is published, the old one keeps
  being served and clients keep working), publish a client release with a new key, re-generate and sign with the new one, and announce the serials that must be treated with
  suspicion (the chain of `previous` hashes and the git mirror of section 6 show exactly which heads were published in which order). **The offline key** of design 9.4 (a key kept
  off the network that signs a short statement naming the online key and its expiry) makes this much better, because the client can accept a new online key without a release; it is
  not in the first release (stage 12, and a client change).
- **Key IDs:** `head.toml` may carry `key = "SHA256:..."` (the fingerprint that signed it) so a client with several keys knows which to try. The build agent checks that the
  client ignores an unknown head key before the service writes it.

## 13. Backups of D1

D1's **Time Travel** restores the database to a point in the last **7 days on the Free plan and 30 days on Paid** (read 2026-11-29), at most 10 restores in 10 minutes. It is the
first line and costs nothing to run. It is not enough alone: it is inside the same account, it expires, and an account problem takes it with the database. So:

1. **A nightly backup job** (the daily Cron Trigger) dumps every table to **NDJSON, one file per table**, paged, and writes them to a **separate R2 bucket** (`seeds-backups`, not
   the index's bucket, with a lifecycle rule that keeps 90 days). Tables that hold secrets-by-nature (`sessions`, `login_links`, `device_codes`, `pow_used`, `rate_counters`) are
   **not** dumped: they are rebuilt by use. **The dump is encrypted before it leaves the Worker** to a **public key whose private half Davis keeps off the service** (the
   Worker holds only the public key, so a stolen Worker secret cannot read the backups; the scheme is a sealed box or `age` written with WebCrypto, chosen in the stage).
2. **An off-account copy:** a script `service/tools/pull-backup` (run on Davis's machine) downloads the newest encrypted dump and keeps it where he keeps his own backups.
3. **The index is a pure function of D1** and the generator is deterministic, so a restored database **regenerates byte for byte the pieces it had**; the public part of the
   registry is also in the audit mirror (section 6). The `previous` chain of heads and the mirror's history are how a restore is **checked**: after a restore, the new head must
   have a `serial` not lower than the last one published (a client refuses a lower one; `registry update --allow-older` is for the rare deliberate case), so a restore **sets the
   serial to at least the last published one** (a rule of the restore tool).
4. **The restore drill is a test, not a document:** stage 11's test fills a local D1 with a fixture, runs the dump, **empties the database**, restores from the dump into a fresh local D1,
   regenerates the index and **compares every piece's hash** and the head's contents with the first run. A real restore is also rehearsed once by Davis on a staging copy before launch
   (a checklist item, section 20).
5. **R2** holds the index (rebuildable) and the encrypted dumps (the backup itself); object **versioning** is kept on the head. **What is NOT backed up:** the signing key (it is
   a secret Davis keeps himself; losing it means key rotation, section 12), and the source code of seeds (the registry never had it).

## 14. The reviewers' page

`https://seeds.tomatolang.com/admin`, behind **Cloudflare Access** (single sign-on by a one-time code to the reviewer's address; the free plan covers up to 50 users, read from
Cloudflare's pricing: check at build time), **and then a role check in the Worker**: the Worker validates the `Cf-Access-Jwt-Assertion` token itself (signature against the team's keys,
audience, expiry) and maps the verified email to a role in D1 (`reviewer` or `admin`). It never trusts a header it did not verify. The page is **server-rendered HTML with no
framework**, every action is a form with a CSRF token, and **every action writes an `audit_log` row** (who, what, why, when); an action that changes the public index is
marked `public`. At first the only reviewer and admin is Davis (design 9.8, 18.9.3).

| Queue or screen | What the reviewer sees and can do |
| --- | --- |
| **Verification requests** (new) | the account, its seeds and age, the evidence offered (links, a domain check's result, the kinds offered), the form's text; **Approve** (choosing `verified_how` and a short note), **Ask for more**, **Decline** with a reason (mailed). A reminder on the screen: **never paste an ID number or an image here; look at it elsewhere and delete it** |
| **Moved, conflicting and rejected tags** (new) | the seed, the tag, the **first recorded commit and hash**, the commit it points to now, the date, the owner's history; **Keep the first** (the default; closes it), **Yank the version** (if the original was the bad one), **Note**, and for a *rejected* tag on the owner's request **Re-arm** (read it again). A recorded version is never edited |
| **Short-name requests** | as design 9.8 and 18.9 |
| **Sign-ups flagged as lookalikes** | as design 9.8 |
| **Reports** | as design 9.8: yank, ask the owner to yank, suspend, close |
| **Emergency yank / unyank** | a version, a kind (`security` or `malware`), a reason; **listing-only**, public at once in `yanks.toml` (design 18.9.4) |
| **Accounts** | search by username or email; suspend, reinstate, reserve or release a username, start a recovery, **set a per-account cap**, see the account's verification record |
| **Poll health** (new) | seeds that fail to be read (by host and by reason), the queue's depth, jobs in the dead-letter queue, the age of the oldest due seed. Where a host is blocking the Worker it shows first |
| **Settings** (new, admin) | edit any setting of section 17 (each change is an audit row with the old and the new value); the notice rule for the listing policy is enforced by the service (design 18.3) |
| **Policy, reserved words, disposable domains, the audit log** | as design 9.8 |

A reviewer **cannot**: edit or delete a version or a source, publish for an account, give a short name to a seed that did not ask, stop a locked build, see a token or a passkey,
or **see any ID** (there is none in the registry). Two-person approval for changing admins and policy is proposed once a second admin exists.

## 15. Takedown and yank

- **Owner's yank (decided, design 4 and 17):** the owner marks a version `bug`, `security` or `malware` with a reason; `add`, `update` and `search` skip it; **a lock that has it still
  builds**; it can be undone. It is the owner's call and needs the `yank` scope.
- **A reviewer's emergency yank (decided, D117a):** on a report, a reviewer yanks a version as `security` or `malware`, in public, with a reason, **listing-only**; the owner is told.
  The tag rule of section 4 matters here: **a tag that is deleted or moved changes nothing about a bad version, and only a yank hides it**, so a reviewer who is told of
  a moved tag decides between "keep the first" and "yank the version" (section 14).
- **A bad actor:** a reviewer **suspends the account** (no new listings or yanks, no sign-in to change things); versions already recorded stay as they are, hidden only by a yank.
- **A bad seed pointer that is not a version problem** (an illegal description, a repository the owner does not control, a court or hosting-provider demand to stop listing a pointer):
  the registry stores a pointer and a few strings, never the code, but the design as it stands gives a reviewer **no power to remove a pointer** (design 18.9.3: a reviewer cannot list or
  delist one named seed, only yank a version). **Proposed, not decided (open question 6):** an **admin-only `take down`** of a seed: its file leaves the index at the next serial, a public
  line in `yanks.toml` says `taken_down` with a kind (`legal`, `abuse`) and no more detail, D1 keeps the row, and locks keep building (the lock holds the hash). It would be the registry's
  one power over a named seed, so it is Davis's to give or refuse.
- **The process for a report:** the form or `security@` receives it; it is a row in `reports` and the reviewers' queue; the owner is told except where that would cause harm; a decision is
  an audit row with a reason; a yank or a suspension is **public** in the index when it changes the index. **A DMCA-style notice** is treated as a report by the same queue; the registry
  stores no copyrighted code, so the usual answer is to the host. Legal advice is Davis's to take before launch (section 20, stage 13).

## 16. Privacy: what personal data is stored

| Data | Where | Why | Retention |
| --- | --- | --- | --- |
| **Username**, account creation date, the pin | `accounts`; **public** in the index | the owner of a seed | for ever (a tombstone after deletion) |
| **Email address** (as given and the normalised key) | `accounts`, `login_links`, `outbox_mail` | links, security notices, reviewers' answers; one account per mailbox | while the account exists; **deleted at account deletion** (the key is kept only as a hash in the tombstone so the same address cannot reuse a deleted name) |
| **Passkey** public keys and credential ids; recovery-code, token and session **hashes** | `passkeys`, `recovery_codes`, `api_tokens`, `sessions` | sign-in | until revoked, expired or the account is deleted |
| **IP address** | **never stored in clear**: a **keyed HMAC** (a secret that rotates each `ip_hmac_rotate_days`, default 30), so a stored value cannot be looked up by trying all addresses and an old value cannot be linked to a new one | rate limits, abuse patterns | `ip_retention_days` (default 90), then deleted |
| **Verification request**: free text, links, the kinds offered | `verification_requests` | a reviewer's decision | text and links **deleted `evidence_retention_days` (30) after the decision**; the decision's note is kept |
| **Who verified, how, when**; a short note | `accounts.verified_*`, `audit_log` | to show the decision was a person's | for the account's life |
| **ID images, ID numbers, scans, call recordings** | **NEVER stored by the registry** (no field, no bucket, no upload route; the reviewer looks elsewhere and deletes) | | |
| **Reports**: text and an optional contact | `reports` | to act on them | closed reports deleted after `report_retention_days` (365), the action in the audit log stays without the text |
| **Audit log**: actor, action, target, reason | `audit_log` | accountability | `audit_retention_days` (default 1,095), then **pseudonymised** (the actor becomes a number), never rewritten before |
| **From a git repository**: the commit date, `tomato.toml`'s name, version, description, licence, modules, requirements | `versions`; public | the index | with the version |
| **Not stored from git**: commit messages, **author and committer names and emails**, file contents | | | never |
| **Tokens**: last-used time (no IP, no user agent) | `api_tokens` | to show which token is idle | with the token |

- **No third-party tracking, no cookies except the session and the CSRF value, no analytics on reads** (design 18.4: downloads and installs are not collected; the index is cached static files).
- **Who else sees data:** Cloudflare (as the host: request logs and IPs, under its own policy), the mail provider (the address and the message), Turnstile (the widget sees the visitor; see
  Cloudflare's terms). A privacy notice on the site says so.
- **Deletion and export:** an account with no listed seed can delete itself (design 1.6): the email and credentials go, the username becomes a tombstone, the audit rows keep a number. A person may
  ask `security@`/support for what is stored about them; an export is a query. **What cannot be erased:** what was published in the signed index and in mirrors (usernames, seed pointers); the site says
  so before sign-up. A lawyer's reading of the rules that apply to Davis (for instance for people in the EU) is a launch item, not an agent's (open question 17).

## 17. Settings: what is not promised (D169a)

Every number below is a row of the `settings` table with a **default in code**, edited by an admin on the reviewers' page (each edit is an audit row). **None of them is part of
the 1.x promise** and none appears in a lock, a manifest or the index; the defaults are the designer's proposals for Davis to confirm (open question 3). A client must not depend on
one: where a client needs a limit it reads the answer the service gives (an error code and a message), not a number it knows.

| Setting | Default | What it controls |
| --- | ---: | --- |
| `package_cap` | 25 | seeds an unverified account may hold (`pending`, `active`, `suspended`); **decided as 25 in D168a, as a setting** |
| `verified_cap` | 500 | seeds a verified account may hold; a reviewer's per-account override beats it |
| `backfill_max_versions` | 50 | tags verified on the first read of a new seed; older ones are `skipped_backfill` |
| `poll_base_s`, `poll_max_s` | 21,600 (6 h), 604,800 (7 d) | the schedule of 8.3 |
| `poll_batch`, `verify_per_poll` | 60, 10 | seeds per minute tick, candidates per read |
| `poll_dead_days` | 60 | failures for this long mark a seed `unreachable` |
| `host_reads_per_minute` | 30 | the per-host politeness bucket |
| `refresh_cooldown_s` | 60 | the floor between two reads of one seed from `refresh`, `ask` or `publish` |
| `tags_max`, `ls_refs_max_bytes` | 2,000; 2 MB | tag list limits |
| `fetch_max_bytes`, `fetch_max_ms`, `pack_max_objects` | 8 MB, 25 s, 5,000 | verifier fetch limits |
| `max_file_bytes`, `max_tree_bytes`, `max_files`, `max_depth` | 1 MB, 5 MB, 500, 16 | tree rules (design 11) |
| `verify_attempts`, `verify_retry_base_s` | 6, 600 | retries of a transient failure, doubled each time |
| `generate_debounce_s`, `index_shards` | 20, 16 | the generator |
| `human_check.web`, `human_check.cli` | `turnstile`, `pow` | the one function of 11.1 |
| `human_check.required_for` | `signup`, `list_seed`, `login_link`, `verify_request`, `report` | the first two are decided; the rest are the designer's |
| `pow.maxnumber`, `pow.ttl_s` | set by the measurement of stage 10; 300 | proof-of-work difficulty |
| `rate.*` | the table of 11.4 | every limit of that table |
| `email_key_strip_plus`, `disposable_domains` | on; a list | one account per mailbox |
| `token_default_ttl_days`, `token_max_ttl_days`, `tokens_per_account` | 365, 730, 20 | design 1.3 |
| `session_ttl_days` | 30 | sliding |
| `evidence_retention_days`, `ip_retention_days`, `ip_hmac_rotate_days`, `report_retention_days`, `audit_retention_days` | 30, 90, 30, 365, 1,095 | section 16 |
| `pending_seed_ttl_days` | 14 | a listed seed with no version recorded in this time is `withdrawn` (it stops counting against the cap) |
| `backup_retention_days` | 90 | the lifecycle of the backup bucket |
| `index_cache_head_s` | 30 | the cache time of `head.toml` |
| `idempotency_ttl_s`, `api_max_body_bytes` | 86,400 (24 h), 65,536 | how long an `Idempotency-Key` is remembered (section 7); the largest request body of `/api/v1/` (added in stage 0, `API.md`) |

**What is deliberately not a setting:** the tag grammar and the rule of section 4 (they are the promise), the index format, the hash algorithm, the `-pre.N` rule, the
rule that the registry never stores ID images, and that the verifier never runs a seed's code.

## 18. Costs and limits: Workers Free and Paid

Read from Cloudflare's documentation on 2026-11-29. **Each build agent re-reads the pages named in its brief and records what it found; a price or a quota here is not a promise.**

| | Workers **Free** | Workers **Paid** (a $5 a month base: check) |
| --- | --- | --- |
| Requests a day | 100,000 | not limited |
| **CPU time** per request (and per Cron or Queue invocation) | **10 ms** | default 30 s, up to 5 min (15 min for a cron at least an hour apart) |
| Subrequests (`fetch`) per invocation | **50** | 10,000 (more on request) |
| Cron Triggers | **5** per account | 1,000 |
| Cron wall time | 15 minutes | 15 minutes |
| Queues | available; **24-hour** retention | up to 14 days; a consumer invocation has 15 minutes of wall time; batches of up to 100 messages |
| D1 | 10 databases, **500 MB** each, 5 GB in all; **5 million rows read and 100,000 rows written a day**; **7-day** Time Travel; 50 queries per invocation | 10 GB each; 25 billion reads and 50 million writes a month included, then $0.001 per million reads and $1 per million writes; **30-day** Time Travel; 1,000 queries per invocation |
| R2 | included free tier (10 GB, and monthly operation allowances: check) | the same, then per GB and per operation; **no egress fee** |
| Turnstile | free: unlimited challenges, 20 widgets, 10 hostnames each | the same |
| Cloudflare Access | free for up to 50 users (check) | |

**What this means for the design:**

- **The poller fits the Free plan** (a read is a few milliseconds and one or two subrequests), and so does the read path, the accounts and the website.
- **The verifier does not fit Free's 10 ms of CPU**: inflating a pack, checking SHA-1 of every object and hashing up to 5 MB of files takes much more. **Plan to be on Workers Paid from the
  day the first seed is verified** (a $5 base: open question 2). Everything else stays far inside the included amounts at the sizes of section 8.3, and the free tiers of the mail
  provider, Turnstile and Access cover the rest. **The cost grows with writes and sign-ups, not with the users of seeds**, because reads are cached static files.
- **D1 numbers on Free** would carry about 30,000 seeds before the 100,000 daily row writes bind (each read writes a row or two); Paid has no such wall at this scale.
- **Local development uses none of this**: it is simulated on the machine (section 19).

## 19. Testing the Worker locally: no network, no Cloudflare account

**The rule for every stage:** nothing runs against Cloudflare. A build agent installs the project's dependencies **once** (the only networked step: the npm registry, nothing of
Cloudflare's), then everything works offline.

- **Setup.** Node 22 (`~/tools/node-v22.11.0-linux-x64/bin` on the build machines). `cd service && npm ci` with a committed lockfile and **pinned versions**; `WRANGLER_SEND_METRICS=false`;
  **no `CLOUDFLARE_API_TOKEN`, no `wrangler login`**. A `.npmrc` and a README line say so.
- **The runner:** `npm test` runs **Vitest with `@cloudflare/vitest-plugin`** (stage 0, 2026-11-29: Cloudflare renamed `@cloudflare/vitest-pool-workers` to this package and deprecated the old name; the APIs are the same), which executes the Worker's code in **workerd** with **simulated D1, R2, Queues and Durable Objects
  on the local disk** (Miniflare is its engine; `wrangler dev --local` uses the same). Each test file gets **isolated storage**; the migrations of `service/migrations/` are applied by the plugin's
  helper (`applyD1Migrations`) before each file, so the schema under test is the real one.
- **Cron and Queues without a clock or a network:** a test calls the Worker's `scheduled` handler with a fake controller (the plugin's `createScheduledController`), and the `queue` handler with
  a batch of messages (`createMessageBatch`, `getQueueResult`), and **injects a `Clock`** so "6 hours later" is one line. `npm run dev` is `wrangler dev --local --persist-to .wrangler/state` with
  `/__scheduled` enabled (`--test-scheduled`) for a person who wants to look (checked in stage 0 with wrangler 4.124.0; Cloudflare's page now names `/cdn-cgi/local/scheduled?cron=EXPR`, which also works there).
- **Every outside call is an interface with a fake** (this is the rule that makes the rest possible): `TagSource` and `GitFetcher` (a fake with in-memory repositories, and a real one that
  speaks smart HTTP), `Human` (the one function of 11.1: fakes for pass, fail, expired), `Mailer`, `Clock`, `Random`, `TurnstileApi` (Cloudflare's published test keys, through a fake `fetch`).
  A test that reaches an unmocked outside address **fails**: stage 0 replaces `fetch` in every test file with a function that rejects, and Miniflare's `outboundService` answers 599 to anything that still gets out (the plugin has no `fetchMock` any more; it points to `msw` for mocking, which this project does not need).
- **Real git, no network:** the verifier and the poller are also tested against **real git servers on `127.0.0.1`**: a small Node server (`service/test/tools/githttp.mjs`) wraps the installed
  `git http-backend` (the CGI that ships with git) over bare repositories the tests build with `git init`, `git commit` and `git tag`. This gives **real packfiles with real deltas**, annotated and
  lightweight tags, moved and deleted tags (`git tag -f`, `git tag -d`), and a host that refuses a wanted commit. These tests need only `git` and `node` on the machine and are marked `integration`
  (`npm run test:integration`). The test environment allows `http://127.0.0.1` for that server **only** (9.1).
- **Hostile input has fixtures too:** a pack that inflates to 2 GB, a delta chain that loops or is 10,000 deep, a tree with a symlink, `..`, `.git`, a case collision, a 50 MB blob, a `tomato.toml`
  of 10 MB, a tag list of 100,000 names, a redirect to `http://169.254.169.254/`, an IP-literal URL, a URL with user-info. Each has a test that it is refused **within the limits, in time and memory**.
- **The registry's own client is a test of the service.** `npm run test:interop` (needs `tomato`, `git`, `ssh-keygen` on the machine; no network) drives a Worker test environment to list a seed in
  a local git repository, polls it, generates the index into a folder, and then runs `tomato seed registry add test FOLDER --key KEY`, `registry update`, `tomato seed add dave/thing`, `install`
  and `verify` against it. **If the client accepts what the service wrote, the format is right.** The same check runs the hash cross-check against `tomato seed hash`.
- **The author's commands (stage 10)** are tested the same way, with the Worker started by `wrangler dev --local` on `127.0.0.1` and the client's `index` and API address pointed at it through the
  registry settings (the existing `git` and `curl` shims of `tests/registry/` are the model for how the suite stays off the network).
- **A guard against doing the wrong thing:** `test/no-deploy.test.ts` fails if `package.json` has a script that deploys, publishes or uses `--remote`, if `wrangler.toml` holds an `account_id` or a
  real resource id, or if any source file contains a `.workers.dev` or `cloudflare.com` URL outside the list of documented ones (Turnstile's siteverify, the Access keys, the docs). **There is no `deploy`
  script in the repository until Davis adds one himself.**

## 20. The build plan

Each stage is **one agent task**, reviewed and merged alone, with the stage's tests green. Sizes are rough guesses of hand-written lines (TypeScript, tests counted separately; stage 10 is Tomato).

| Stage | Content | Size (lines) | Depends on | Risk |
| ---: | --- | --- | --- | --- |
| 0 | **Scaffold and harness:** `service/`, wrangler config with placeholder bindings, Vitest pool, the interfaces and fakes (`Clock`, `Random`, `Mailer`, `Human`, `TagSource`, `GitFetcher`), a router, `/healthz`, the no-deploy guard, `API.md` from section 7 | 500 + 300 | none | low |
| 1 | **Schema and domain rules:** all migrations of section 5, triggers (no update of versions, append-only audit), the settings reader, pure rules (usernames and skeleton, seed names, tag grammar, semver, error codes) with test vectors shared with the client | 1,200 + 900 | 0 | low |
| 2 | **Git reader and verifier:** smart-HTTP v2 `ls-refs` and `fetch` clients, the v0 advertisement fallback, the strict pack reader with limits, tree rules, the seed hash v1, the manifest checks, the URL rules | 1,600 + 1,400 | 1 | **high** (hostile input) |
| 3 | **Tag poller and the rule engine:** the Cron tick, the Queue consumer, the tag rules of 4.4, backfill, the schedule, per-host politeness, retries and dead letters | 1,000 + 1,000 | 2 | medium |
| 4 | **Generator, signing and the read path:** deterministic tar and TOML, shards, the lease, the head and its SSH signature, `/index/` through the cache, `tools/keygen`, `tools/mirror`, the interop test with the real client | 1,100 + 800 | 3 | medium (the format must match the client exactly) |
| 5 | **Accounts:** sign-up and sign-in by email link, sessions, CSRF, tokens, device login, the outbox and mailer, the lookalike and reserved rules in use, account deletion | 1,300 + 900 | 1 | medium |
| 6 | **Passkeys and recovery:** WebAuthn registration and assertion, recovery codes, email change with the cancel window, recovery by a reviewer's decision (the data side) | 800 + 600 | 5 | medium |
| 7 | **The write API and abuse controls:** the endpoints of section 7, the one human function with Turnstile and proof of work, rate limits, the cap and the verification requests (the data side), idempotency | 1,400 + 1,100 | 1, 3, 5 | **high** |
| 8 | **The reviewers' page:** Access validation, roles, every queue of section 14, the settings editor, the audit view, yank and the moved-tag decisions | 1,800 + 900 | 3, 4, 7 | medium |
| 9 | **The website:** pages and forms for sign-up, sign-in, tokens, the device page, seed pages, the verification form, reports, the privacy notice and `POLICY.md` text; strict CSP | 1,200 + 500 | 5, 6, 7 | low |
| 10 | **The author's commands in the client (Tomato, in this repository's compiler):** `login`, `logout`, `publish GIT_URL`, `refresh`, `yank`, `unyank`, `request-name`, `verify-request`, the **ask for an unseen version in `add`**, the proof-of-work solver and its measured difficulty, the one retry of a head and signature mismatch, tests against a local Worker | 1,500 + 900 | 7 (the API) | medium |
| 11 | **Operations:** the backup job and the encrypted dump, `tools/pull-backup`, the restore drill test, `wrangler deploy --dry-run` of the bundle (no account), the staging and launch runbooks | 700 + 500 | 4, 7 | low |
| 12 | **After launch, not scheduled:** a **fallback copy of each version in R2** in case a repository is deleted; the offline key and its statement (with a client change); a sandboxed checker (parse and compile, the `!name(` symbols) and the runner of design 18.4; a snapshot tar for mirrors; **optional uploading of code to the registry as a possible later, minor change** | separate designs | launch | medium |
| 13 | **Launch checklist (Davis, not an agent):** the Cloudflare account and resources, the domain and DNS, the mail domain, the keys, the first deploy to staging, the restore rehearsal, legal reading, the key in the client's release, the announcement | | 0 to 11 | |

**Order and parallel work:** 0 → 1 → {2, 5 in parallel} → 3 (after 2) → {4, 6, 7 in parallel; 7 needs 3 and 5} → {8, 9, 11} → 10 may start as soon as the API contract of stage 0 is stable and
run against a stub (the client work does not need the finished service), and finishes after stage 7. About **14,000 lines of TypeScript and 8,000 of tests** in all, a guess to be replaced after
stage 1.

**The first usable service** is stages 0 to 4 plus 5 and 7: tags are read, versions recorded, the index served and signed, accounts and listing work. Stages 8 and 9 make it operable by people;
the registry should not be opened to anyone but Davis before stage 8's queues exist.

## 21. Build briefs

Each brief is written to be handed to a build agent as it stands. **Every brief starts with the common rules below.**

### Common rules (part of every brief)

> You are building one stage of the seed registry service described in `docs/seed-registry-architecture.md` (read sections 1 to 9 and 17 to 19 first, and the sections your stage names). The
> design it serves is `docs/package-registry-design.md`; the formats the client reads are in `docs/registry.md`; the decisions are D165a to D169a in `docs/decisions.md`.
>
> **Hard rules.** (1) **Do not deploy and do not create anything on Cloudflare or any network host**: no account, no resource, no domain, no DNS record, no secret, no `wrangler login`, no
> `wrangler deploy` except `--dry-run` where the brief says. Do not add a `deploy` script. (2) **No network in any test.** Dependencies are installed once; after that the tests run offline.
> (3) The code is in `service/` (TypeScript, strict); do not touch the compiler, `std/` or the release tooling except where the brief names it (stage 10). (4) **Everything that is a number is a setting**
> (section 17): add the setting with its default and read it through the settings reader; never hard-code a limit. (5) **Every outside call goes through an interface** with a fake (section 19). (6) No
> secret, key or token in the repository except the committed **test** keys, which are public and say so in their names. (7) Keep dependencies few, pinned and licence-checked; say why for each. (8) Write
> what you decided and what you could not verify in `service/NOTES.md` under your stage's name, and **re-read the Cloudflare page for any limit or price you rely on** and record what you found. (9) Do not
> run a release, do not push, do not change `VERSION`. (10) If the doc and the code disagree, fix the doc in the same change and say so. (11) If something here is unclear or looks wrong, **stop and ask**; do not guess a rule of the tag rule or the privacy table.
>
> **Hand back:** the branch with the stage's code and tests, `npm test` output, the list of acceptance tests with pass/fail, `service/NOTES.md`, and a short list of anything that needs Davis.

### Stage 0 brief: scaffold and harness

**Goal.** A project that builds, tests and runs locally, with every seam in place, so later stages only add code.
**Read.** Sections 3, 7 (for `API.md`), 17, 19.
**Build.** `service/package.json` (scripts: `test`, `test:integration`, `test:interop`, `dev` with `--local`, `typecheck`, `lint`; **no deploy**), `tsconfig` (strict), `wrangler.toml` (bindings for D1 `DB`, R2 `INDEX` and `BACKUPS`, a Queue `JOBS`,
three Cron Triggers, `ENVIRONMENT`, no `account_id`, placeholder ids), the Vitest pool config, `src/index.ts` with `fetch`, `queue` and `scheduled` entry points that dispatch to modules, a small router, the interfaces and
their fakes (`Clock`, `Random`, `Mailer`, `Human`, `TagSource`, `GitFetcher`, `TurnstileApi`), a typed `Env`, a settings reader with the defaults of section 17 (stub table), structured logging with no personal data, `/healthz`.
`API.md` is the contract of section 7 as a table of method, path, auth, request and response bodies and error codes; it is what stage 10 and stage 7 build against.
**Acceptance.** (1) `npm ci && npm test` passes offline on a machine with no network (run it with the network blocked and show how). (2) `npm run dev` serves `/healthz` locally. (3) `scheduled` and `queue` handlers are
called by tests with fakes and do nothing yet. (4) `test/no-deploy.test.ts` of section 19 passes, and fails when a deploy script is added (show it). (5) A test that reaches an unmocked address fails. (6) `API.md` has every row of section 7.

### Stage 1 brief: schema and domain rules

**Goal.** The database and the pure rules, with no I/O besides D1.
**Read.** Sections 4, 5, 16, 17; `docs/package-registry-design.md` sections 1.2, 2; `docs/manifest.md` ("Usernames", the name rules E561, E580, E621).
**Build.** `service/migrations/0001_*.sql` and later (every table and index of section 5; **triggers** that reject an UPDATE of the fact columns of `versions` and any UPDATE or DELETE of `audit_log`); the settings reader against the `settings`
table; pure functions: username validation and **skeleton** (`0`→`o`, `1`→`l`, `rn`→`m`, `vv`→`w`, drop hyphens), reserved words (including `std/reserved.txt`, copied by a script with the check that it is in sync), seed-name rules (`-` as `_`, std names refused),
the **tag grammar** of 4.2 and version parsing and ordering (SemVer, `-pre.N`), the error code table.
**Test vectors.** Generate JSON files from the repository's own Tomato code (`tomato seed check`'s name rules, `compiler/src/modnames.tom` and the username checks) into `service/test/vectors/`, with the script that makes them, and test the TypeScript against them in both directions (accepted and refused).
**Acceptance.** (1) Every migration applies to an empty D1 and to the previous schema. (2) An UPDATE of `versions.commit_oid`, `content_hash` or `version` fails; so does any UPDATE or DELETE on `audit_log`. (3) A second `versions` row for the same `(seed_id, version)` fails.
(4) Username, skeleton, seed-name and tag-grammar vectors pass (at least 200 cases each, including `v1.2.0`, `1.2.0`, `v1.2.0-pre.3`, `v1.2.0-rc.1` (ignored), `v01.2.0`, `1.2`, `v1.2.0+b` (ignored)). (5) Settings: a default is used when a row is absent and a row beats it. (6) A test lists every setting of section 17 and fails if one is missing a default.

### Stage 2 brief: git reader and verifier

**Goal.** From a repository URL and a tag, produce either a verified version record or a rejection with a stable reason, **within the limits, without executing anything**.
**Read.** Sections 4.3, 8.2, 9, 19; design sections 6 (the hash, the tree rules), 2, 11; git's protocol documents (`gitprotocol-v2`, `gitformat-pack`, `gitprotocol-http`) as the specification, not from memory.
**Build.** `src/git/url.ts` (the URL rules of 9.1), `src/git/http.ts` (smart HTTP with `Git-Protocol: version=2`, a size-capped streaming body, a wall-time cap, redirects re-checked), `src/git/lsrefs.ts` (v2 `ls-refs` with `ref-prefix refs/tags/` and `peel`; the v0/v1 advertisement parser as fallback), `src/git/pack.ts` (the strict reader of 9.2: object headers, zlib through `DecompressionStream` with a byte cap inside the loop, `OFS_DELTA`, `REF_DELTA`, delta depth cap, SHA-1 of every object), `src/git/tree.ts` (walk, the tree rules), `src/seed/hash.ts` (seed hash v1), `src/seed/manifest.ts` (the checks of 4.3 on a TOML 1.0 parse with a size cap), `src/verify.ts` (the job: `verify(seed, tag, tagOid)` → record or rejection code). The fetch **wants the tag's advertised object** (9.2).
**Do not.** Parse or compile `.tom` files, spawn anything, follow a redirect to a non-public or non-https URL, send credentials, store a name, an email or a commit message.
**Acceptance (against `git http-backend` on 127.0.0.1 and in-memory fakes).** (1) A repository with a lightweight tag and one with an annotated tag both verify to the same record, and **the hash equals `tomato seed hash` of the same tree** (vectors made by the repository's tool and by an independent `sha256sum` loop). (2) `tomato.toml` naming another seed or version → the matching rejection code. (3) Rejections with the right codes: symlink, submodule, `..`, `.git`, case collision, binary or non-UTF-8 text file, a private-key block, a `[project]` table, a `git` or `path` dependency. (4) **Limits hold:** a bomb pack, a delta loop, a 10,000-deep delta chain, a 50 MB blob, a 100,000-tag list, a slow host: each stops at its cap in bounded time and memory (assert the peak memory or the byte counters). (5) URL rules: IP literal, `localhost`, port, user-info, `file:`, `ssh:`, redirect to `http:` or to `169.254.169.254`: all refused, and the production configuration refuses `http://127.0.0.1` (test mode only). (6) A host that refuses the wanted object → `host_unsupported`. (7) A mocked-network test proves **no request carries an `Authorization` or cookie header**. (8) Fuzz the pack reader with truncated and flipped-byte packs: it never throws an uncaught error and never loops.

### Stage 3 brief: tag poller and the rule engine

**Goal.** The schedule and every row of the table in 4.4, as tested behavior.
**Read.** Sections 4, 5, 8, 17.
**Build.** The `scheduled` tick (select due seeds, lease, send `poll` messages), the Queue consumer (`poll`, `verify`), the **rule engine** as a pure function from `(known tags, observed tags)` to a list of actions (tested on its own), the D1 batch that applies them, backfill, the interval formula of 8.3 with jitter from the `Random` interface, the per-host bucket, retries with backoff and a dead-letter queue, the housekeeping tick, `refresh` and `ask` as functions (the routes come in stage 7), and `dirty` marking.
**Acceptance (every row is a test, with the real git server and with fakes).** (1) New tag → recorded once, verified, version row, seed `active`. (2) Same tag again → no write beyond `last_seen_at`. (3) **Moved tag** → the version's commit and hash unchanged, a `tag_events` `moved` row, the owner's notice queued. (4) **Deleted tag** → version still listed, `gone_at` set; **re-created at the same commit** → cleared. (5) Re-created annotated tag on the same commit → nothing. (6) `v1.2.0` and `1.2.0` at one commit → one version; at two commits → `conflict`. (7) Manifest mismatch → `rejected` with the code, and not retried. (8) Host error → `retry` with growing delays, then `host_unavailable`. (9) First listing with 200 tags and `backfill_max_versions` 50 → 50 verified, 150 `skipped_backfill`; an `ask` for one of the 150 verifies it. (10) Pre-release tags recorded with `is_pre`. (11) Schedule: with a fake clock, 1,000 seeds are polled, none twice in a lease, a quiet seed's interval grows to the cap, a busy host is throttled, a failing host backs off. (12) A repeated message is harmless (idempotent). (13) A `tag_set_hash` that is unchanged costs one write.

### Stage 4 brief: generator, signing, read path

**Goal.** The signed index, byte-compatible with the client, from D1.
**Read.** Sections 6, 12; `docs/registry.md` (the formats), `docs/package-registry-design.md` 9.3 and 9.4; `compiler/src/index.tom` and `regclient.tom` for what the client checks.
**Build.** The deterministic tree writer (TOML serializer with a fixed order; the files of `docs/registry.md`: `config.toml`, `policy.toml`, `owners/`, `seeds/`, `names.toml`, `yanks.toml`; the optional version fields `tag` and `tag_moved`, which the client ignores), the shards and deterministic tar, the pieces and the head (`serial`, `generated`, `previous`, `[[piece]]`), the **SSHSIG signer** over the Worker's Ed25519, the lease and write order of section 6 (pieces, then head), `/index/*` through the Cache API, `tools/keygen`, `tools/mirror`, and the interop test.
**Acceptance.** (1) **Determinism:** the same D1 fixture generates identical bytes twice and after a dump and restore. (2) `ssh-keygen -Y verify -n tomato-seeds-index-v1` accepts the head's signature with the test public key, and rejects a head with one byte changed. (3) **Interop:** `tomato seed registry add test FOLDER --key KEY`, `registry update`, `list`, `add dave/thing`, `install`, `verify` all succeed against the generated folder; a second serial updates with only the changed pieces downloaded. (4) A tree with an unknown field and an unknown file is accepted by the client. (5) A change to one owner rewrites one shard's piece, and the head lists the others unchanged. (6) The head is written last: a test that kills the generator after the pieces leaves the previous head valid. (7) `serial` never repeats or goes down, even with two generators started together (the lease). (8) `INDEX_SIGNING_KEY` is imported by one module only (a test). (9) Cache headers of 6.4; an `ETag` makes a repeated head request a 304. (10) The mirror tool, run against a local folder serving the index, makes one commit per serial in a scratch git repository.

### Stage 5 brief: accounts

**Goal.** Sign-up, sign-in, sessions, tokens and device login, with mail, without passkeys.
**Read.** Sections 7, 10, 16; design 1.2, 1.3, 1.6.
**Build.** Sign-up and link sign-in (links 15 minutes, single use, stored hashed, the account created on the click), sessions (`__Host-` cookie, hashed, sliding), CSRF, tokens (`tsd_`, hashed, scopes, seed limits, expiry, revoke, a token cannot make a token), device login (the RFC 8628 shape, `slow_down`), the outbox and the mailer adapter (the provider's documented JSON; its network call mocked), `email_key`, the disposable list, the lookalike rule applied at sign-up with the flag for reviewers, account deletion (tombstone), and the `Human` call sites (using the stage 0 fake).
**Acceptance.** (1) Full sign-up with the fake mailer: the link works once, expires, cannot be replayed, and the account exists only after the click. (2) A second account for `a+x@b` and `A@b` is refused. (3) A skeleton collision is refused; a one-edit name is created and flagged. (4) Sessions: slide, expire, revoke; a cookie without `__Host-` rules or a missing CSRF value is refused on every state-changing route (a table-driven test over all routes). (5) Tokens are shown once, stored hashed (a test reads the table and finds no usable token), scoped and seed-limited, and expire. (6) **Device login end to end** with a fake CLI loop: pending, `slow_down`, approve, token once, denied, expired. (7) A deleted account's username cannot be taken; its email is gone from every table (a test scans all text columns). (8) No endpoint reveals whether an address has an account (same answer and similar timing). (9) Mail is sent only from the outbox and only through the `Mailer`.

### Stage 6 brief: passkeys and recovery

**Goal.** Passkey sign-in and the recovery paths.
**Read.** Section 10; design 1.3, 1.6; the WebAuthn Level 2 specification.
**Build.** Registration and assertion (challenge storage with expiry, origin and RP-ID checks, user-verification flag, sign counter handling, ES256 and EdDSA), the recovery codes (ten, hashed, one use), the email change with the 7-day cancel window and the notice to the old address, and the data side of a reviewer-started recovery (the 14-day delay, the notices, the pin change).
**Acceptance.** (1) Recorded registration and assertion fixtures verify; each of these is rejected: wrong origin, wrong RP ID, a replayed challenge, an expired challenge, a bad signature, a lower sign counter. (2) A recovery code works once. (3) An email change is pending, the old address is told, and cancelling works inside the window. (4) A reviewer-started recovery waits 14 days of the fake clock, notifies, and **changes the pin**; a recovery that does not change control does not. (5) The library choice and its reasons are in `NOTES.md`.

### Stage 7 brief: write API and abuse controls

**Goal.** Every endpoint of section 7, with the human check, limits, the cap and verification requests.
**Read.** Sections 4, 7, 11, 16, 17.
**Build.** The routes of section 7 with `API.md` as the contract, `requireHuman` (the **one function**, with the Turnstile and proof-of-work schemes and the fakes), the proof-of-work challenge and its `pow_used` table, the rate limiters (edge rule configuration as documentation, exact counters in D1), the **cap** with the exact error of 11.5, the verification requests (data side, retention job), the idempotency keys, `ask` and `refresh` using the stage 3 functions, the owner's yank, source change with its rule.
**Acceptance.** (1) **The cap:** an account with 25 seeds gets `package_cap_reached` with the message and URL; after a reviewer approves a verification (a test helper) it lists the 26th; `package_cap` changed in settings changes the behavior with no deploy. (2) Turnstile: pass, fail, expired, replayed, and `unavailable` fail closed for sign-up and listing (with Cloudflare's published test values through the fake `fetch`). (3) Proof of work: a solved challenge works once; an edited challenge, an expired one and a wrong purpose are refused; the solver in the test is the reference for stage 10. (4) **One function:** a test fails if any file other than `abuse/human.ts` imports a scheme. (5) Limits: each row of 11.4 is a test with the fake clock. (6) **`ask`:** an unseen version triggers one read; 100 simultaneous asks for one seed cause one read (the floor), and an unlisted seed or a malformed version triggers none. (7) **No endpoint accepts a version, commit or hash from the client** (a test over the request schemas). (8) A verification request accepts text and links only; **no file field, no blob column anywhere in the schema** (a test over `sqlite_master`). (9) Source change is refused unless every recorded version's tag is found at the new location with the same commit. (10) Every write has an `Idempotency-Key` test.

### Stage 8 brief: the reviewers' page

**Goal.** The page that lets a person run the registry.
**Read.** Sections 14, 15; design 9.8, 18.9.
**Build.** Access JWT validation (the team's keys through an interface; a fake issuer in tests), the role table, the CSRF-protected forms for every queue of section 14, the audit writer and viewer, the settings editor, the emergency yank and unyank, the moved-tag decisions (**keep first**, **yank**, **re-arm a rejected tag**), the verification decisions (with the ID warning), poll health, and the mail each action sends.
**Acceptance.** (1) A request without a valid Access token, with a token for another audience, or an expired one gets 403 on every `/admin` route (table-driven). (2) A reviewer cannot use admin routes. (3) Every action writes exactly one audit row with the actor, the reason and the target; a test shows that no action can edit or delete a version, a source or a tag's recorded commit. (4) **Keep the first** closes a moved-tag event and changes nothing public; **Yank** hides the version at the next serial and is public. (5) **Re-arm** works only on a `rejected` tag, never on a `recorded` one. (6) Approving a verification sets `verified_*` and lifts the cap; the evidence text is deleted after `evidence_retention_days` of the fake clock. (7) A setting edited on the page takes effect on the next request and is in the audit log with the old and new value. (8) The page shows no token, passkey or ID.

### Stage 9 brief: the website

**Goal.** The public pages and forms.
**Read.** Sections 7, 10, 11, 16; design 1, 17.
**Build.** Server-rendered pages for sign-up, sign-in, the passkey prompts, account, tokens, `/device`, seed pages (the repository, the account and its age, the tag states and reasons for the owner, `repository agrees` as in design 1.4), the list-seed form with Turnstile, the verification form, the report form, the short-name form, `/privacy`, `/policy` (from `docs/` text), a strict CSP with nonces (Turnstile's script origin allowed), no third-party scripts, accessible forms.
**Acceptance.** (1) Every form has a CSRF token and a test that it is rejected without it. (2) The CSP header is present and has no `unsafe-inline`; a test fetches every page and checks it. (3) A link checker over the rendered pages finds no dead link. (4) The privacy page lists every row of section 16 (a test compares the table's names with the page). (5) The verification form has **no file input** and says in words that IDs are never uploaded. (6) Pages work without JavaScript except the passkey and Turnstile steps.

### Stage 10 brief: the author's commands in the client

**Goal.** `tomato seed login`, `logout`, `publish GIT_URL`, `refresh`, `yank`, `unyank`, `request-name`, `verify-request`, and the unseen-version ask, in the compiler's own Tomato code.
**Read.** Sections 4.1, 7, 11.3; `docs/registry.md`; design 1.3, 10, 12; `compiler/src/regclient.tom`; `docs/testing.md`.
**Build.** The commands of design section 12 over `curl` through `sys.run` (as the client does), the credential file (`${TOMATO_HOME:-$HOME/.tomato}/credentials.toml`, mode 0600; `TOMATO_REGISTRY_TOKEN` wins), `login` (the device flow, `--token` from standard input), `publish GIT_URL` (name from the local `tomato.toml`; a dry run that runs the checks of design 11 and says what the registry will read; the proof-of-work step), `refresh`, the owner's `yank` and `unyank`, `request-name`, `verify-request` (and the cap message), and **`add NAME@VERSION` for a version the local index lacks: ask the registry (`/api/v1/ask`), wait for the status (a time limit), run `registry update`, retry once**; also **one retry of a head and signature mismatch** (6.3). **`run`, `build`, `compile` and `test` still never use the network.** Measure the speed of the Tomato SHA-256 and recommend `pow.maxnumber`. Update `docs/registry.md`, `docs/manifest.md` and `docs/errors.md` and add new error ids with the usual `tests/errors` rules; **no change to the compiler's language**.
**Acceptance.** (1) With a Worker started locally (`wrangler dev --local` on 127.0.0.1) and the registry's address set to it, `login` completes the device flow with the test approval, and `publish` lists a seed from a local git repository served by the `git http-backend` wrapper. (2) The `ask` flow: `add dave/thing@1.2.0` for a tag the index lacks makes the registry record it, the client updates its index and adds it. (3) The cap message prints exactly the line of 11.5. (4) The credential file is created 0600, a token is never printed, logged or written to `tomato.toml`, `tomato.lock` or the index. (5) `yank` and `unyank` work and the next `registry update` shows them. (6) With no network and no registry, every command fails with one clear line and the existing suite (`tomato run dev/test.tom --fast`) stays green. (7) The proof of work solves in the measured time on the reference machine and the recommended number is in the notes.

### Stage 11 brief: operations

**Goal.** Backups, the restore drill and the runbooks. **Nothing is deployed.**
**Read.** Sections 6.7, 12, 13, 16, 18, 19; Cloudflare's pages for D1 export, Time Travel and R2 lifecycle (record what you find).
**Build.** The nightly backup job (NDJSON per table, paged, the excluded tables, encrypted to a public key, written to the backup bucket), `tools/pull-backup`, `tools/restore` (loads a dump into a fresh D1 and **sets the serial to at least the last published**), the restore drill test, the retention and pseudonymisation jobs of section 16, `wrangler deploy --dry-run --outdir` of the bundle (no account needed; show the output), the **staging runbook** and **launch checklist** (`service/docs/RUNBOOK.md`) written for Davis: what to create in Cloudflare and in what order, which secrets to set, DNS and mail records, the first deploy, smoke tests, what to watch, how to roll back, how to rotate the key, how to restore.
**Acceptance.** (1) **The drill:** dump, empty the database, restore into a fresh one, regenerate the index: **every piece hash and the head contents equal the first run**. (2) A dump is unreadable without the private key (a test decrypts with the right key and fails with another) and contains no row of the excluded tables. (3) The retention jobs delete or pseudonymise exactly what section 16 says on a fake clock. (4) The dry-run bundle builds with no network and no credentials. (5) The runbook lists every secret and binding used by the code (a test compares the list with `Env`).

### Stage 12 and 13

Stage 12 (after launch) and stage 13 (Davis's launch checklist) are not briefs. Stage 12's items each need their own design note first: the R2 fallback copy (what is stored, by what hash, how a client may use it, who may see it), the offline key
and its client change, the sandboxed checker and runner, and the code-upload change (a minor change to the decisions: D165a says it is not in scope now).

## 22. Open questions for Davis

These are listed, **not decided**. Each says what the designer recommends and what changes with the answer.

1. **Where does `service/` live?** A folder of this repository (shared fixtures and vectors, one review) or its own repository (separate releases, no npm in this repository). *Recommended: a folder; it can move without a code change.*
2. **Workers Paid from the first verified seed?** The Free plan's 10 ms of CPU cannot run the verifier (section 18); Paid has a $5 monthly base. *Recommended: Paid at launch.*
3. **Confirm the default numbers** of section 17: 25 seeds, backfill of 50, a poll every 6 hours rising to 7 days for quiet seeds, the limits of 11.4. All are settings and none is promised.
4. **Verification: how big is a verified cap, who may verify, and does it expire?** (`verified_cap` 500; Davis and named reviewers; no expiry proposed.) And whether a second person must approve.
5. **The email provider and the sending domain** (design question 18): Cloudflare's own sending, Postmark, Resend or another; they differ in free allowance and in whether they keep message content. SPF, DKIM and DMARC are Davis's.
6. **A power to take a seed pointer down** (section 15) for a legal demand or abuse that a yank does not answer: admin only, public, listing-only. It is the registry's one power over a named seed, and design 18.9.3 says reviewers have none. *Recommended: yes, admin only, with a public line and no detail.*
7. **Is "verified" shown publicly** (a field in the owner's file and in `tomato seed info`)? Until answered the index says nothing.
8. **ssh-only repositories.** The registry can read only public https. Accept a seed whose clients' URL is ssh only if it also gives an https `read` URL, or refuse? *Recommended: require the https read URL.*
9. **If a git host blocks the Worker's addresses,** run the poller from a small machine of Davis's (the same code behind `TagSource`), or ask owners to use `refresh`? A host that needs a token to be read politely (to avoid a throttle) is a question for GitHub in particular; "nothing requires GitHub" says no token. *Recommended: no tokens; the machine if needed.*
10. **Should the service parse or compile `.tom` files?** I propose **no**: the verifier never runs or parses seed code (4.3, 9.3), and a sandboxed checker comes after launch (stage 12). The compiler could run as WebAssembly in the Worker, but it would be a stranger's source going into a large program inside the registry. *Recommended: no, as written.*
11. **Several seeds in one repository (monorepo) and tags.** One tag cannot carry two seeds' versions. A prefix (`dave-thing/v1.2.0` or `thing-v1.2.0`) is not in the decision. *Recommended: not now; list it as a later minor change.*
12. **Pre-release words.** The registry lists only `-pre.N` (your decision), the manifest allows any (`-rc.1`). Should `tomato seed check` warn or refuse another word in a seed that will be published? *Recommended: warn.*
13. **The head and signature race** (6.3): one retry in the client (stage 10) and immutable `heads/N` files, or accept an occasional E687? *Recommended: the retry.*
14. **Serve `/index/` through the Worker (one hostname, as the client's constant) or from an R2 bucket's own hostname** when the traffic grows (6.4). Not frozen.
15. **The audit mirror:** which git host and whose key; and whether the mirror's repository is public (it is only public data). *Recommended: public, on a host of Davis's choice, signed by a key he holds.*
16. **Private repositories:** never read (no credentials, 9.1). Confirmed by the design; stated here so it is not a surprise.
17. **A legal reading** of what the registry stores about people (email, hashed IPs, verification notes) before launch, including the right to erasure against a public signed index. Davis's to arrange.
18. **Re-arm of a rejected tag** (4.4, 14): a reviewer may read a *rejected* tag again at the owner's request. It does not break "recorded means final" (nothing was recorded), but it is a human decision on a version. *Recommended: allow, audited.*
19. **Which Turnstile uses are on by default** (11.1): decided are sign-up and listing; I added link requests, verification requests and reports. *Recommended: keep them on.*
20. **Moved tags shown to users:** an optional `tag_moved` field on the version in the index (so `tomato seed info` can warn) or the reviewers' queue only. *Recommended: show it.*
21. **A seed with no version after `pending_seed_ttl_days`** (14) is withdrawn and stops counting against the cap; is that the right rule against placeholder seeds (design 17.1)?
22. **Automatic domain check** for verification (a well-known file or a DNS TXT, section 11.5): include in stage 7 or leave it to a reviewer by hand. *Recommended: include; it is small.*
23. **Passkey library or our own code** (stage 6): decided by the stage's tests unless Davis prefers one.
24. **The name of a seed at listing:** taken from the owner's local `tomato.toml` by the command (this document), or read by the registry from the repository. The registry checks it either way (4.3).

## 23. Risks, stated plainly

| Risk | What reduces it | What is left |
| --- | --- | --- |
| **The verifier takes strangers' bytes** | https only, public hosts, no credentials, streaming caps, our own strict pack reader, no code run, hostile-input fixtures, fuzzing | a bug in the reader; the reason it is small and read in one sitting |
| **A git host throttles the Worker's shared addresses** | per-host bucket, backoff, `TagSource` interface, `refresh` | owners of seeds on a blocking host wait for a manual `refresh` or a poller elsewhere |
| **The signing key** | one function, a secret, rotation, the chain of heads, an independent mirror | a compromised Worker signs a bad version for a new `add`; locks pin hashes (design 1.1) |
| **A tag moved or deleted by an author or an attacker** | the rule of section 4: first recorded wins, flagged, a yank is the only hide | an owner's mistake costs a new version number |
| **Registry up-time** | `run` and `build` never use it, the index is cached and mirrorable, the lock pins hashes | `add` of a new version waits for the registry |
| **Proof of work is cheap for an attacker** | it is one layer among five (11.3) | a determined attacker with many mailboxes; the cap and the reviewers' queues bound the harm |
| **First-come usernames** | design 1.2 and 1.8 | unchanged from the design |
| **The numbers are guesses** | everything is a setting; the first weeks' data decide | the defaults may be wrong at first |
| **Scope: the service is a large piece of work** | the stages of section 20, each tested alone, the first usable service is small (0 to 5 and 7) | about 22,000 lines of code and tests |
