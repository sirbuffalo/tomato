# The seed registry service: architecture and build plan

Status: **proposal for Davis to review. Docs only: nothing in this document is built, nothing exists on Cloudflare or any other network host, and no
agent that builds from it may create one** (section 21: every brief says so). The client of the registry (stage 4) is built; the service
described here is stage 5 of `docs/package-registry-design.md`, which says *what* the registry is for and why. **This document says how the service
is built, in what order, and how each part is tested with no network and no Cloudflare account.** Where the two differ, the design document is
the older text and this one carries Davis's decisions of 2026-11-29 (D165a to D176a in `docs/decisions.md`: D165a to D169a first, and D170a to D176a added later the same day: optional sign-in providers, security rules with an audit stage, a transparency log, mail through Cloudflare Email Service, owner notifications, refresh on view with a daily poll floor, and the seed page; they are sections 24 to 28 and the edits listed in section 1).

The facts about Cloudflare's plans and limits were read from Cloudflare's own documentation on 2026-11-29 and **must be read again by the agent who
builds each stage**: they are prices and quotas, they change, and nothing here promises them (section 18).

## 1. What Davis decided, and where it lands

| # | Decision (Davis, 2026-11-29) | Recorded as | Section here |
| ---: | --- | --- | --- |
| 1 | The registry is a Cloudflare Worker service; **nothing requires GitHub**. Seed code stays on **any** git host; the registry stores only pointers (git URL, commit, tree oid, and the content hash when the tree is small enough to read). Uploading code is **not in scope now** (a possible later, minor change); a **fallback copy of each version in R2** is a post-launch idea | D165a | 2, 4, 6, 20 (stage 12) |
| 2 | **Own accounts and usernames** (the username is the owner). Sign-up by **email link and passkeys**; **API tokens** for the command line by **device login** (`tomato seed login`) | D166a | 7, 10 |
| 3 | **Publishing needs no GitHub Action, CI or webhook.** The owner lists a seed once; **versions come from git tags** (`vMAJOR.MINOR.PATCH` or without the `v`), read by the registry on a schedule, on `refresh`, on `publish`, and when a user asks for an unseen version. A tag becomes a version only if `tomato.toml` at that commit names the same seed and the same version. **The rule:** a new tag is recorded once; a recorded version never changes; a moved tag is refused and flagged; a deleted tag never removes a version | D167a | 3, 4, 8, 9 |
| 4 | **Abuse controls:** Turnstile on sign-up and on listing; an ALTCHA-style proof of work for command-line clients; both behind **one internal function**; **25 seeds per account**, more only after **manual verification**; the registry **never stores ID images** | D168a | 11 |
| 5 | **Freeze less than more.** A limit, an interval, a cap is a **setting**, not part of the 1.x promise | D169a | 2, 17 |
| 6 | **Optional sign-in providers**: besides email link and passkeys, sign-in with **GitHub, GitLab, Google, Apple and Microsoft** (not Discord or others now); each **off until a setting switches it on**; one provider interface with a generic OpenID Connect adapter as the base; **the username, not the provider, is the owner**; only the provider's stable id and verified email are stored, **never its tokens**; Turnstile and the 25-seed cap apply to provider sign-ups equally | D170a | 10.1 to 10.8, 5, 16, 17, 26 |
| 7 | **Security rules** as hard rules in every build brief (no passwords; random credentials stored only as hashes; emails never in logs; secrets only as Worker secrets; HTTPS, HSTS, strict cookies, CSRF, strict CSP, rate limits on every write, append-only audit log, encrypted backups), a final **audit stage** by an independent agent, and **a second human's review** of the sign-in code before launch | D171a | 25, 21 (common rules), 20 (stage 14) |
| 8 | **A transparency log**: an append-only Merkle tree (RFC 6962 hashing) of every version entry and every yank and takedown, a signed head with the tree size and root, **inclusion** and **consistency** proofs, `tomato seed verify OWNER/NAME@VERSION`, the git copy of the index as a public copy of the log; **the proof format is not promised** | D172a | 24, 6, 12, 13, 20 (stages 4, 10) |
| 9 | **Mail through Cloudflare Email Service** (in public beta; Davis accepts that) behind the `Mailer` interface; the named fallback is Resend or Amazon SES; sender address and sending domain are settings; **apex or subdomain sending is Davis's open choice** | D173a | 10.5, 18, 26.2 |
| 10 | **Owner notifications by email**: seed health (a warning, then `unreachable` in the index, listing-only, then "working again"), integrity events, account safety and reviewers' decisions; one notice per problem, safety notices cannot be turned off, rate limits, every notice audited | D174a | 27, 5, 8.3 |
| 11 | **Refresh on view and a daily floor**: every listed seed is polled at least once a day, more often when active, and a view of a stale seed queues a background refresh (never waiting for a git host), under a lease, per-IP and global limits and the shared per-host bucket | D175a | 8.3, 8.4, 18 |
| 12 | **The seed page** (and the `info` API): header, **page text from `SEED.md` or else `README.md`, per version**, versions with notes, targets, dependencies and test dependencies, dependents, health; **no download counts** | D176a | 28, 5, 9 |
| 13 | **Limits on everything** (Davis, 2026-11-29, D178a): every stored or queued thing has a bounded size and count, as a setting with a default and an error code; **tight limits on the metadata the registry stores, no limit on a seed's code (it stays in git)**; a storage budget with alerts and a read-only switch; **a new table or text column without a limit fails a test** | D178a | 29, 21 (common rule 12), 22 (question 43) |
| 14 | **A version is pinned by git's tree oid, always; the client's seed hash v1 only when the tree is small enough to read** (option C of open question 43): a large library is never downloaded in full and never rejected for its size; the client's seed hash v1 is not changed | D177a | 5, 9, 24.2, 22 (question 43) |

## 2. Principles, and what is promised

1. **The registry holds pointers, not code.** A version is `(seed, version, git URL, commit, tree oid, and the content hash when it could be computed)` plus a few facts read from `tomato.toml`.
   If a repository is deleted, the pointer stays and a lock still builds from the user's store or vendor folder; the registry cannot restore the code
   (a fallback copy is post-launch, stage 12).
2. **Git is the source of truth for versions, D1 is the registry's record of what it has seen, and the signed index is what clients read.**
   A tag in the author's repository is the act of publishing; there is no second step on the registry.
3. **Recorded means final.** Whatever the registry has recorded about a version (tag, commit, hash, manifest facts) is never rewritten. A yank hides; it
   does not edit. A mistake is corrected by a new version.
4. **The service is small, boring and replaceable.** TypeScript on Workers, D1, R2, one Queue, two Cron Triggers; no framework beyond a small router; every
   outside call (git hosts, Turnstile, email, sign-in providers, the clock) goes through an interface that tests replace. The client sees only the index (and a few API
   calls), so any part can move to another host without a client change (design section 9.9).
5. **Every server detail is a setting** (section 17). What clients and users can rely on is deliberately short:

| **Promised (1.x)** | **Not promised: a setting or an implementation detail** |
| --- | --- |
| The **index format 1** (`docs/registry.md`): the head, its signature, the pieces, the tree's files and fields (new fields may appear and are ignored) | the sizes of pieces, the number of shards, caching times, where `/index/` is served |
| The **tag rule** (section 4): a `vX.Y.Z` or `X.Y.Z` tag whose manifest agrees becomes a version; a recorded version never changes; a moved tag does not move it; a deleted tag does not remove it | **how often tags are read**, the backfill cap, the per-seed and per-IP limits, how long a check takes |
| **Using a seed needs no account**; `run`, `build`, `compile` and `test` never fetch (D117a) | the **cap of 25 seeds**, the verification evidence a reviewer accepts, the quotas of new accounts |
| A **yank never stops a locked build**; nothing is deleted from the index | the paths and bodies of `/api/v1/` (until the author's commands of stage 10 are released), the website, the reviewer page |
| The username is the owner, immutable and never reissued | the proof-of-work scheme, the Turnstile plan, the mail provider and sender |
| The transparency log is **append-only**: a logged entry is never removed or changed, and each head's log is consistent with the one before (section 24) | the **proof format**, the tile layout, the leaf's fields, the proof paths, when a client checks; **which sign-in providers are on**; the poll schedule, the refresh-on-view numbers and the notification rules; **the seed page's layout, its extra fields and the page-text file name** |

## 3. Components

```diagram
row
  author "Seed owner" "tomato CLI or browser" blue
  user "Anyone using seeds" "tomato seed add / registry update"
row
  worker "Worker: seeds.tomatolang.com" "website · /api/v1 · /index · /admin" amber
    human "human check" "ONE function: Turnstile or proof of work"
    auth "accounts" "email link · passkeys · providers · tokens · device login"
    readp "read path" "Cache API over R2"
  aside ts "Turnstile + Email Service" "siteverify · links and notices" plain
  aside idp "Sign-in providers" "GitHub · GitLab · Google · Apple · Microsoft, optional" plain
row
  cron "Cron Triggers" "poll tick every minute · generate and backup"
  queue "Queue" "poll · verify · generate jobs"
  aside d1 "D1" "accounts, seeds, tags, versions, audit" green
row
  consumer "Queue consumer" "poller + verifier" amber
    pollr "tag reader" "git ls-refs over https"
    verif "verifier" "shallow fetch · hash · read tomato.toml"
  gen "Generator" "pieces, log tiles + signed head" amber
  aside git "Any git host" "GitHub, GitLab, Codeberg, sourcehut, self-hosted" plain
row
  r2 "R2" "index: head, sig, pieces, log tiles · page texts · encrypted backups" green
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
auth -> idp "OAuth / OpenID Connect"
```

- **One Worker project, one deployment, three entry points:** `fetch` (website, API, index reads, reviewer page), `queue` (the poll, verify and generate
  jobs) and `scheduled` (the Cron Triggers). One codebase, one set of bindings (D1, R2, Queue, secrets).
- **D1 is the source of truth** for everything that changes (section 5). **R2 holds the published index (with the log's tiles), the content-addressed page texts of versions (section 28) and the encrypted backups, and nothing else.**
- **The index is a pure function of D1** (section 6): the generator is deterministic, so the same rows give the same bytes and the same hashes, which is what
  makes backups, restores and audits checkable.
- **The Queue** carries these kinds of job: `poll(seed)` (read the tags of one seed, from the schedule, a refresh, an `ask` or a view), `verify(seed, tag, commit)` (check one candidate version) and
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
| `accounts` | `username` **UNIQUE** (the shape of design 1.2), `skeleton` (lookalike key, indexed), `email` (as given, private: needed to send mail, and **never in a log, the index, an audit `detail` or an error message**), `email_hash` **UNIQUE** (**HMAC-SHA-256 of the lowercased address with `+tag` removed, under the Worker secret `EMAIL_HMAC_KEY`**: one account per mailbox, and **every lookup by address uses this column**; the `+tag` rule is a setting), `email_verified_at`, `bounced_at` (a hard bounce or complaint, 10.5), `notify_off` (JSON list of the ordinary notice kinds the owner turned off: section 27), `status` (`active`, `suspended`, `deleted`), `created_at`, `pin` (opaque, changes only by a reviewer's act), `similar_to`, `recovered_at`, `package_cap_override` (NULL = the setting), `verified_at`, `verified_by` (reviewer id), `verified_how` (`profile`, `domain`, `email`, `call`, `id_seen`, `other`), `verified_note` (short, at most 500 characters: never an ID number) |
| `usernames_reserved` | `skeleton` **UNIQUE**, `reason` (`word`, `tombstone`, `reserved_for`), `holder_note`. A deleted or banned account's name becomes a row here: never reissued |
| `login_links` | `token_hash` **UNIQUE** (SHA-256 of a 256-bit random token), `email_hash`, `purpose` (`signup`, `login`, `email_change`), `username` (for sign-up), `expires_at` (15 minutes), `used_at`, `ip_hmac` |
| `passkeys` | `account_id`, `credential_id` **UNIQUE**, `public_key`, `sign_count`, `transports`, `label`, `created_at`, `last_used_at` |
| `recovery_codes` | `account_id`, `code_hash`, `used_at` (ten per account, shown once) |
| `webauthn_challenges` | one-use challenge hash and expiry, with account and session for registration; `accounts.webauthn_handle` is a random user handle |
| `email_changes` | one pending change per account: sealed address, keyed mailbox hash, one-use link hash and expiry, status and dates |
| `recoveries` | one pending recovery per account: start and effective dates, whether control moves, optional sealed replacement mailbox and keyed hash, one-use link hash and expiry, confirmation date |
| `guards` | holds no rows; a trigger aborts a batch when a condition changed after it was read |
| `sessions` | `id_hash` **UNIQUE**, `account_id`, `csrf_hash`, `created_at`, `last_seen_at`, `expires_at` (30 days sliding) |
| `api_tokens` | `account_id`, `token_hash` **UNIQUE** (SHA-256), `prefix` (the first characters, shown in lists), `label`, `scopes` (JSON: `publish`, `yank`, `names`, `read-account`), `seeds` (JSON list or NULL), `expires_at`, `created_at`, `last_used_at`, `revoked_at` |
| `device_codes` | `device_hash` **UNIQUE** (SHA-256 of the 256-bit device code), `user_code_hash` **UNIQUE** (SHA-256 of the 8-character code, no look-alikes; the one named exception to 256 bits, section 25.1), `scopes`, `account_id` (NULL until approved), `status` (`pending`, `approved`, `denied`, `used`), `expires_at` (10 minutes), `interval_s`, `ip_hmac` |
| `provider_identities` | `account_id`, `provider` (`github`, `gitlab`, `google`, `apple`, `microsoft`), `subject` (the provider's **stable user id**), **UNIQUE** (`provider`, `subject`) and **UNIQUE** (`account_id`, `provider`); `email` (the **verified** address the provider gave, private), `email_hash`, `linked_at`, `last_used_at`, `linked_how` (`signed_in`, `verified_email`, `signup`). **No token, name, avatar or claim column: a test over `sqlite_master`** (10.7) |
| `oauth_used` | `state_hash` **UNIQUE**, `expires_at`: a provider callback is accepted once; rows are deleted after expiry |

**Seeds, tags, versions** (the heart: section 4)

| Table | Key columns and constraints |
| --- | --- |
| `seeds` | `owner_id`, `name`, `name_key` (`-` read as `_`), **UNIQUE** (`owner_id`, `name_key`); `git_url` (what clients fetch), `read_url` (an https URL the registry reads; equal to `git_url` when that is https), `subdir`, `status` (`pending`, `active`, `suspended`, `withdrawn`, `taken_down`), `created_at`, `first_listed_at`, `moved_to`; **poll state:** `next_poll_at` (indexed), `last_poll_at`, `poll_interval_s`, `poll_failures`, `tag_set_hash` (hash of the sorted `(tag, oid)` pairs of the last successful read: nothing to do when it is unchanged), `last_new_version_at`, `last_new_tag_at` (the last read that found a tag the registry had not seen, not counting the first listing: the hot and warm tiers), `first_read_at` (the first successful read: a tag first seen after it is "just pushed", 27.3), `flags` (JSON list of codes the owner sees, `too_many_tags`), `host` (indexed: for per-host politeness), `lease_until` (indexed: the count of polls in flight; migration `0009_poller.sql` adds the two columns and the index); **health and views** (27.2, 8.4): `last_ok_poll_at`, `first_failure_at`, `last_failure_at`, `last_failure_kind`, `health` (`ok`, `failing`, `warned`, `unreachable`), `warned_at`, `unreachable_since`, `last_viewed_at`, `next_view_refresh_ok_at`, `view_refresh_failures`; `dependents_count` (a cache, section 28) |
| `tags` | `seed_id`, `tag`, **UNIQUE** (`seed_id`, `tag`); `version` (parsed), `tag_oid` (what the ref advertises), `commit_oid` (peeled), `first_seen_at`, `last_seen_at`, `gone_at`, `state` (`seen`, `verifying`, `retry`, `recorded`, `rejected`, `skipped_backfill`, `conflict`), `reason` (a code, never free text from the host), `attempts`, `next_attempt_at`, `moved_commit_oid` and `moved_seen_at` (the flagged move; the recorded commit never changes) |
| `versions` | `seed_id`, `version`, **UNIQUE** (`seed_id`, `version`); `is_pre`, `tag_id`, `commit_oid`, `tree_oid` (git's tree id of the seed's folder at the commit, `COMMIT:SUBDIR`, the root tree for a seed at the root, **always recorded**, the algorithm named in the value: `git-sha1:` and 40 hex today, `git-sha256:` and 64 hex in a new repository), `content_hash` (`sha256:...`, the seed hash v1; **NULL when the tree was too large to read**, D177a; it is never filled in later, because no UPDATE of a version exists), `tomato_min`, `modules` (JSON), `requires` (JSON: the `[seeds]` table), `published_at` (the commit's author date: **dates only, never names or emails**), `listed_at` (the service's clock), `description`, `license`, `requires_test` (JSON: the `[test-seeds]` table), `targets` (JSON or NULL), `notes` and `notes_source` (the tag's message or the CHANGELOG section, at most `notes_max_bytes`), `api` (JSON or NULL, 28.5). **No UPDATE of these columns is ever issued**: a trigger rejects it (stage 1 test). **The columns `tree_oid` and the nullable `content_hash` come from migration `0007_tree_oid.sql`** (SQLite cannot drop a NOT NULL, so it rebuilds the table and recreates the four triggers of `versions`; it refuses to run if the table has a row, because nothing was ever deployed and it must not invent a tree oid) |
| `yanks` | `version_id`, `by` (`owner` or `reviewer`), `kind` (`bug`, `security`, `malware`), `reason`, `actor_id`, `created_at`, `undone_at`, `undone_by` |
| `tag_events` | `seed_id`, `tag`, `kind` (`moved`, `conflict`, `gone`, `reappeared`, `rejected`), `old_commit`, `new_commit`, `at`, `review` (`open`, `kept_first`, `re_armed`, `yanked`, `noted`), `reviewer_id`, `note`. This is the reviewers' queue for moved tags |
| `verifications` | `seed_id`, `tag`, `commit_oid`, **UNIQUE** (`seed_id`, `tag`, `commit_oid`), `state`, `error_code`, `bytes_fetched`, `objects`, `ms`, `started_at`, `finished_at` (one job's record; the idempotency key of the job) |
| `version_docs` | `version_id` **UNIQUE**, `source` (the page-text file used: `SEED.md`, `README.md` or the configured name), `sha256`, `size`, `truncated`. The text is in R2 under `pagetext/SHA256.md`, shared by every version with the same text (section 28.3). No UPDATE |
| `dependencies` | `version_id`, `dep_key` (the name key of the required seed), `dep_name`, `min_version`, `kind` (`seeds` or `test`): the source of the "used by" lists (section 28) |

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
| `audit_log` | `at`, `actor_kind` (`account`, `token`, `reviewer`, `system`), `actor_id`, `action`, `target`, `detail` (JSON), `public` (0/1). `detail` never holds an email address, a token or a code (a test scans it). **Append-only: triggers reject UPDATE and DELETE** (a test), **with two narrow exceptions that bound storage and honour the privacy table (section 29.4): the retention job's one pseudonymising update (`pseudonymised_at` set, `actor_id` made negative, nothing else changed), and the DELETE of a row that an `audit_archives` row covers** (the R2 archive of section 29.4); a trigger rate-limits each account, token and reviewer at the source |

**The index**

| Table | Key columns and constraints |
| --- | --- |
| `index_state` | one row: `serial`, `head_sha256`, `dirty` (0/1), `lease_until`, `generated_at`, `log_size`, `log_root` |
| `index_pieces` | `serial`, `shard`, `sha256`, `size`, **UNIQUE** (`serial`, `shard`): what the head of each serial listed |
| `outbox_mail` | `to`, `template`, `data` (**sealed**: AES-GCM under a subkey of `SEAL_KEY`), `status`, `attempts`, `sent_at`, `message_id`: mail is queued in the same transaction as the act that causes it and sent by the consumer (the only code that calls the mailer). **`to` and `data` are erased when the mail is sent** (and in any case after `outbox_retention_days`), so a raw link token is never stored readable, not even for the minutes before it goes |
| `log_entries` | `idx` **PRIMARY KEY** (from 0, no gaps, assigned in the transaction that records the event), `kind` (`version`, `yank`, `unyank`, `takedown`), `seed_id`, `version`, `leaf` (the line of 24.2), `leaf_hash` (hex), `at`. **Triggers reject UPDATE and DELETE** (a test). The source of truth of the transparency log (section 24) |
| `log_heads` | `serial` **UNIQUE**, `size`, `root`, `checkpoint` (the note's text): the log head of each serial; no UPDATE |
| `audit_archives` | `first_id`, `last_id`, `row_count`, `sha256`, `r2_key` **UNIQUE**, `created_at`: one row per NDJSON archive of audit rows in R2 (29.4); append-only (triggers) and in id order |
| `service_state` | one row: `read_only` (0/1), `reason`, `since`, `alert_level`, `d1_bytes`, `r2_bytes`, `measured_at`: the kill switch of section 29.3 |
| `notices` | `account_id`, `kind`, `subject_key`, `state_key`, **UNIQUE** (`account_id`, `kind`, `subject_key`, `state_key`), `first_sent_at`, `last_sent_at`, `reminders`, `resolved_at`, `status` (`sent`, `suppressed`, `digested`): one notice per problem (section 27.5); **never the address or the text** |

Indexes the queries need: `seeds(next_poll_at)`, `seeds(host)`, `tags(seed_id, state)`, `tags(state, next_attempt_at)`, `versions(seed_id)`, `accounts(skeleton)`,
`tag_events(review)`, `audit_log(at)`, `rate_counters(window_start)`, `log_entries(seed_id, version)`, `dependencies(dep_key, kind)`, `notices(account_id, kind)`, `provider_identities(account_id)`, `seeds(health)`.

**Design rules for the schema:** a published fact has no UPDATE path (versions, their page-text rows, the audit log, the log's entries); a person's decision has a row with `decided_by`, `decided_at`
and a reason; nothing stores a file, an image, an author's name or an author's email from a git repository; every row that holds personal data is named in
section 16 with its retention.

## 6. The read path

**What a client reads:** `GET /index/head.toml`, `/index/head.toml.sig`, `/index/pieces/SHA256.tar` (design 9.3; format 1, unchanged). Static reads and cached proofs do not touch D1. A valid proof cache miss uses D1 for the keyed-IP quota (11.4).

1. **Generator.** After a version is recorded, a yank is made, a short name is granted, or a policy changes, the job sets `index_state.dirty` and queues a
   `generate` message with a delay (`generate_debounce_s`, default 20 s) so a burst of changes makes one serial, and **never more than one serial per `generate_min_gap_s`** (default 60 s), however many polls or views found changes (8.4). `index_state.last_generate_queued_at` holds the time the queued message is **due** (stage 3, `src/poll/generate.ts`): while one is pending nothing more is queued, and the next change after it is due queues the next at `max(now + generate_debounce_s, last due + generate_min_gap_s)`. A safety cron (every 5 minutes) queues one when
   `dirty` is set and no job is running. A **lease** (`lease_until` in `index_state`, taken by one conditional `UPDATE`) lets only one generator run.
2. **Pieces.** The tree is cut into **shards**: `meta` (`config.toml`, `policy.toml`, `names.toml`, `yanks.toml`) and one piece for each first hex digit of
   `sha256(owner)` for `owners/` and `seeds/` (so 17 pieces at launch; the number of shards is a setting). A change rewrites only the pieces whose bytes
   changed, so the immutable piece URLs stay the same. Reusing downloaded pieces in the Tomato client is stage 10 work. **The generator is deterministic:** files sorted bytewise, tar headers with fixed mtime, owner, mode and order,
   TOML written by one serializer with a fixed key order. The same D1 rows give the same bytes (stage 4 test, and the restore drill of section 13).
3. **Order of writes: pieces and log tiles, then the checkpoint, then the head.** Pieces go to R2 under `pieces/SHA256.tar` (`put` if absent: an existing key is never overwritten); the new log tiles and entry bundles go under `log/tile/` (section 24.3) and then `log/checkpoint`. Then
   `head.toml` is built (serial + 1, `generated`, `previous` = hash of the previous head, the list of pieces, **the `[log]` table with the tree's size and root**), signed (section 12) and written, and
   **last** `index_state` is committed. The mutable head and its SSH signature share one R2 object (head bytes and signature metadata). The Worker exposes separate paths. Its conditional R2 write prevents stale publishers from replacing the head. The checkpoint can lead the head briefly.
   **A known tiny race:** `head.toml` and `head.toml.sig` are two requests; a client that gets the head of serial N and the signature of N+1 fails once
   (E687). The service also keeps each head as an immutable `heads/SERIAL.toml(.sig)` with its corresponding `heads/SERIAL.checkpoint`; the client's
   one retry after a short wait is a small change for stage 10 (open question 13).
4. **Serving.** The Worker route `/index/*` answers from R2 through Cloudflare's Cache API: `head.toml` and `.sig` with `public, max-age=30,
   stale-while-revalidate=300` and an `ETag`; pieces `public, max-age=31536000, immutable`. The answer to a flood is the cache. The log's files (24.3) are served the same way: full tiles and proofs `immutable`, `log/checkpoint` like the head.
   **Where the index is served is a setting** (the client takes any URL): through the Worker at `/index/` first (one hostname, the built-in client constant);
   an R2 public bucket on its own hostname keeps the load off the Worker's request count if the traffic grows (open question 14).
5. **A new version appears for an asker quickly:** the status call of a refresh (section 7) carries the `index_serial` that will include the version, and a
   client may fetch the head again until its serial is at least that one.
6. **Mirrors:** any host that serves the same relative paths. Anyone can mirror, and the client trusts the signature, not the place (design 9.4).
7. **The audit trail in a git repository (a read-only witness, pull-based).** A small script, `service/tools/mirror`, run on **any machine by cron or by any CI**
   (not by the Worker, so the registry holds no push credential), does what a client does: `tomato seed registry update` against the live index with the
   registry's key (so a mirror uses the same checks as every user), then copies `head.toml`, `head.toml.sig`, the extracted tree, `log/checkpoint` and `log/entries.txt` (the log's leaves in order, 24.9) into a working tree of a git
   repository and commits once per serial (`index serial 1042 head sha256:...`), signed by the mirror's own key. The repository can live on **any** git host
   (GitHub is allowed, never required). Because the tree files say what is true now (design 9.3), **the git history of the tree is the history of the
   registry**: who was listed when, which version appeared, which yank was made and undone. It is an independent witness of the registry's honesty: a
   registry that rewrote a past head would be caught by the chain of `previous` hashes and by this history. The mirror's signing key and host are Davis's
   choice (open question 15). **With the transparency log (D172a) the repository is also a public copy of the log**: the tool recomputes the root from `entries.txt` itself and refuses to commit a head whose log does not extend the last commit's (24.9).

## 7. The write endpoints

JSON over https under `/api/v1/` (a setting-level detail until stage 10 releases the commands that use it, section 2). `Authorization: Bearer TOKEN` for
commands, or the session cookie plus a CSRF token for the website. **Registry writes are idempotent** with an `Idempotency-Key` header (kept 24 hours). The account token and device endpoints keep their one-time credential responses.
Errors are `{"error": CODE, "message": TEXT, ...}` with the code stable for a command to print the right line. **Publication takes Git pointers only.** Version selectors address an existing or wanted tag. The registry reads and records the version, commit, tree and hash from Git (section 9). "Human" means the one function of section 11.

| Request | Auth, scope | Human check | Does | Limits (settings, defaults are proposals) |
| --- | --- | --- | --- | --- |
| `POST /api/v1/seeds` `{name, git, subdir?, read?}` | token `publish` (or session) | **yes** (Turnstile on the web form, proof of work from a command) | lists `OWNER/name` under the token's account: name rules (design 1.2), URL rules (section 9.1), **the account's seed cap** (section 11.5), one immediate read of the tags (section 8); answers 202 with a status URL; the seed is `pending` until a version is recorded | 5 per account per day; 10 per IP per day |
| `POST /api/v1/seeds/OWNER/NAME/refresh` | token `publish`, the owner | no | reads the tags of that repository now | 1 per seed per 60 s, 20 per account per hour |
| `POST /api/v1/ask` `{seed, version}` | **none** | rate limit only | **a user asks for an unseen version**: if the seed is listed and the version string is valid, queues a read of that repository at once and answers 202 with a status URL. Answers from D1 when the version's tag is already known (`rejected` with the reason; `skipped_backfill` is verified now) | **1 read per seed per 60 s for everyone** (so a crowd cannot hammer a host), 20 per IP per hour |
| `GET /api/v1/seeds/OWNER/NAME` and `.../versions/V` | none | no | the seed's state, its tags' states and reasons, the status of a version: `pending`, `listed`, `rejected` (the rule), `skipped_backfill`; `index_serial`; and **the facts of the seed page** (section 28: description, licence, versions with notes and targets, dependencies and test dependencies, dependents' count, health, the page text of a version as Markdown). **A call for a listed seed that is stale queues a background refresh and never waits for it** (8.4) | cacheable for a few seconds; the refresh limits of 8.4 |
| `GET /api/v1/seeds/OWNER/NAME/dependents?after=CURSOR` | none | no | the "used by" list, paged (28) | cacheable for a few seconds |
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

**Website routes** (server-rendered HTML, no framework, a strict CSP with a nonce): sign-up, email-link landing, passkey registration and sign-in, **provider sign-in (`/auth/PROVIDER/start` and `/auth/PROVIDER/callback`, 10.3), Apple's domain file (`/.well-known/apple-developer-domain-association.txt`, 10.6), the Sign-in methods page,** account,
tokens, the device approval page, the seed pages (section 28) and forms (list, short name, verification request, report), `/admin` (section 14). **Cookies:** `__Host-`
session, `HttpOnly`, `Secure`, `SameSite=Lax`; every state-changing form has a CSRF token.

**Notices by mail** (links, security notices, reviewers' answers; design 1.3), through the outbox: a new token, a publish from a new token, a moved tag
on your seed, a rejected tag, a yank, a decision on a request, a change of email (with a 7-day cancel window). **The full list of notices, their classes and their guard rails are section 27 (D174a), and the mailer is Cloudflare Email Service (10.5).**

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
| **Cron + Queue (chosen)** | Each message is one seed with its own invocation budget, **retries with backoff and a dead-letter queue come with the Queue** (as built: the consumer retries a job that threw after `queue_retry_base_s`, doubled each time, and after `queue_max_retries` puts it on the dead-letter queue, a second Queue binding `DEAD_JOBS` that nothing consumes and a reviewer reads; the Queue's own `max_retries` in `wrangler.toml` is only a backstop above the setting), concurrency is a setting of the consumer, and a burst (a user's `ask`, a mass refresh) is smoothed. Cron is the clock; the Queue is the work |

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
6. Update the seed's **health counters** (a success clears them, a failure counts: section 27.2), set the next poll time (8.3), clear the lease, set `dirty` if anything became listed.

**As built (stage 3; `src/poll/poll.ts`, the rule in `src/poll/rules.ts`).**
- **The lease protocol (steps 1 and 6, and 8.4 step 6).** Every producer of a poll (the tick, `refresh`, `publish`, `ask`, a view) takes the seed's `lease_until` with one conditional `UPDATE` and puts the value in the message; the consumer goes on only while the seed's lease is still that value or has run out (it extends it), and drops the message otherwise. So a duplicate message, a view and the tick at once, read a seed once; a poll that throws hands the lease back to its message for the Queue's retry. `queue_max_inflight` (29.2) is the count of leases still running (they expire by themselves, so the count cannot drift).
- **Step 3.** An unchanged `tag_set_hash` writes the seed's next poll time and nothing else, except that tags still waiting for their verification (a first listing of 200 tags, `verify_per_poll` a read) are queued: they are found by an indexed read, not by the hash. `last_seen_at` is touched only by a read that applies the rules; the seed's `last_ok_poll_at` says when everything was last seen. A tag that does not match the grammar has no row and is not in the hash.
- **Step 4.** A **gone** tag is not verified (its object may no longer be advertised); it waits and is a candidate again if it comes back. A candidate is leased by `tags.next_attempt_at` for `poll_lease_s` before its `verify` message is sent, so the next read does not queue it again. A tag that is re-created **on the same commit** (another tag object) is nothing for a recorded, rejected or conflicting tag; a tag still waiting for its verification follows the new tag object, because the fetch must want an object the host still advertises. The owner is told of a moved tag by every read that still sees the move (the Notifier mails each state once), so a notice lost to a crash is sent by the next read; the seed's `tag_set_hash` is stored only after that call.
- **Not rows of `tag_events`.** A deleted tag and its return are audit rows (`tag.gone`, `tag.reappeared`), not events of the reviewers' queue, which holds moves and conflicts.
- **Not under the host's bucket:** the `verify` job. It reads the same host, but a read queues at most `verify_per_poll` of them.

A **tag list larger than `tags_max`** (default 2,000) or a response over `ls_refs_max_bytes` (default 2 MB) is refused: the seed gets a flag the owner sees
(`too_many_tags`; not a failure of health, the repository answered), and the registry keeps what it has. A **repository that now answers 404 or 401** counts as a failure, never as a deletion of versions.

### 8.3 The schedule: a daily floor for every listed seed, more often for active ones (D175a)

**The rule (Davis): every LISTED seed is polled at least once a day, whether or not anyone looks at it** (`poll_floor_s`, default 24 hours, a setting; this **replaces** "quiet seeds are read less often, up to seven days"). Active seeds are polled more often, and a seed that is viewed while stale is refreshed at once (8.4).

- **The tiers** (all settings, the numbers are proposals): the interval of a seed is the **shortest** that applies, and **never more than `poll_floor_s`**:

  | Tier | A seed is in it when | Interval |
  | --- | --- | --- |
  | **hot** | a new tag was seen in the last `poll_hot_days` (7) | `poll_hot_s` (3 hours) |
  | **warm** | a new tag was seen in the last `poll_warm_days` (60), **or** the seed was viewed in the last `poll_viewed_days` (3) (`seeds.last_viewed_at`, 8.4) | `poll_warm_s` (6 hours) |
  | **cold** | everything else | `poll_floor_s` (24 hours) |
  | **pending** (not listed yet) | a seed that has no recorded version yet | `poll_pending_s` (1 hour), until `pending_seed_ttl_days` |

- **Spread, so there is no thundering herd.** A seed's first `next_poll_at` is `listed + (hash(seed_id) mod its interval)`, every later one is `last_poll_at + interval` with ±10% jitter, so the daily polls arrive spread across the day (a seed that lists in a burst of a thousand is spread by its id hash, not queued together). **A view-triggered poll moves the clock too** (`next_poll_at = now + interval`), so a viewed seed is not polled twice for one look.
  The tick takes `poll_batch` due seeds ordered by `next_poll_at` and **pushes their `next_poll_at` forward by a lease (10 minutes) before sending**, so a slow queue never sends one seed twice.
- **A failing seed backs off** (the interval doubles per consecutive failure) **but never beyond `poll_floor_s`**: a failing seed is still tried once a day, which is also what the health counters of section 27 count. A failing **host** (a 429, a `Retry-After`) backs off all its seeds together; those failures do not count against the owners (27.2).
- **The other triggers bypass the schedule but not the limits:** `refresh` (1/min/seed), `publish` (once), `ask` (1/min/seed for everyone), and **a view of a stale seed (8.4)** queue a poll at once; the 60-second per-seed floor is what keeps the registry from being a tool for hammering a host.
- **Politeness toward hosts is shared by every trigger**: one per-host token bucket (a D1 counter by `seeds.host`; default 30 reads a minute for one host, **a setting that may be set per host**: `host_reads_per_minute.HOST`), and a stop on `429`/`403` with `Retry-After`. Scheduled polls, `refresh`, `ask` and view-triggered polls all take from the same bucket; **a view-triggered poll that finds the bucket empty is simply not queued**.
  **A seed that is due and cannot be served because its host's bucket is empty waits, and the floor is then a target, not a guarantee**: a seed overdue by more than `poll_overdue_s` (48 hours) shows as **poll lag** on the reviewers' page (section 14), by host. (As built, a seed that is due and cannot be served is pushed forward by `host_wait_s` so it does not starve the others behind it in the tick's queue, so "overdue" is `now - last_poll_at - poll_interval_s`, not `now - next_poll_at`. A host's back-off after a 429 is a `rate_counters` row `host_wait:HOST` whose window is the end of the wait.)
  **Real risk to name:** Workers fetch from shared Cloudflare addresses, and a big host may throttle them. The poller sits behind an interface (`TagSource`) so the same code can run from a small machine of Davis's if a host blocks the Worker (open question 9).
- **Capacity and cost** (arithmetic, with the Queue, subrequest and D1 load for 10,000 and 100,000 seeds, and the plan limits that apply) are in section 18.

### 8.4 Refresh on view (D175a)

**What a visitor sees:** a seed's page, or an `info` or lookup call of the API (`GET /api/v1/seeds/OWNER/NAME` and `.../versions/V`), is answered **at once from D1**. **A view never waits for a git host.** If the seed's **last successful poll is older than `view_refresh_after_s`** (default 15 minutes), the same request also **queues a background refresh** of that seed's metadata and tags, and the page says "checked N minutes ago" (and "refreshing" while its lease is held).
This is stale-while-revalidate for the registry's own data: the next view, a few seconds later, shows what the refresh found.

**What the trigger does, in order (and stops at the first "no"):**

1. **Only for LISTED seeds** (`status = active`): a pending, suspended, withdrawn or taken-down seed is never refreshed by a view. Only `GET` of a seed page or of the two API calls triggers; `HEAD`, static files and the index do not.
2. **Stale?** `now - last_ok_poll_at >= view_refresh_after_s` (setting, 15 minutes).
3. **The per-seed minimum gap:** `now >= next_view_refresh_ok_at` (`view_refresh_min_gap_s`, default 300 s; it **doubles per consecutive failure** up to `poll_floor_s`, so a dead repository is not retried by every visitor).
4. **Per-IP and global limits on view-triggered polls** (counted by `rate_counters`, the IP only as a keyed HMAC): `view_poll_per_ip_per_hour` (default 20) and `view_poll_per_minute` (default 30, all visitors together). **They count polls queued, not views**, so a popular page costs nothing extra (as built they are taken **after** the lease, so a hundred concurrent views of one seed cost one count, and a refusal gives the lease and the counts back).
5. **The host's bucket** (8.3) has a token.
6. **One refresh per seed at a time, by a lease in D1:** a single conditional `UPDATE seeds SET lease_until = now + lease WHERE id = ? AND lease_until < now`; **only the request whose update changed a row queues the poll**, so a hundred concurrent viewers cause **one** poll (a test).
7. The poll is a normal `poll(seed)` message (8.2) with the reason `view`; the request answers with `ctx.waitUntil`, never after it.

**What a view-triggered refresh does to the counters.** Its outcome is **counted like any poll**: a failure increments `poll_failures` and may start the owner's health counters of section 27; **a success clears them**. The days condition of section 27.2 (`health_warn_days`) stops a flood of view-triggered failures from warning an owner early.

**What it updates, and how soon the index follows.** The poll updates D1 at once (tags, `tag_set_hash`, `last_ok_poll_at`), and a **new tag queues its verification at once**, so the **seed's page shows the new tag's state within seconds** and the version as `listed` as soon as the verifier records it (a few seconds more). **The signed index and the transparency log pick the new version up at the next generator run**: recording sets `dirty`, and the generator
runs `generate_debounce_s` (20 s) later; **in practice a version found by a view is in the signed index, and its leaf in the log, within about a minute**. **A view-triggered refresh may cause a generator run only through `dirty` (it never calls the generator itself)**, and the generator has its own floor, **`generate_min_gap_s` (default 60)**: at most one new serial a minute however many refreshes happen,
so page views cannot make the registry publish faster than that (at most 1,440 serials a day). **`tomato seed` installs still read only the static signed index** (D117a): a version is installable only after that serial, and `ask` (section 7) is still how a client waits for it.

**Guard rails, listed once:** listed seeds only; one refresh per seed at a time (a lease); a per-seed minimum gap that grows with failures; a per-IP and a global limit on view-triggered polls; the per-host bucket shared with the scheduled poller; `view_refresh_after_s`, the gaps and the limits are settings and **none is promised** (D169a).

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

### 9.2 The fetch and the limits (D177a: two stages, so a large library is never downloaded)

The verifier reads a version in **stages**, each a protocol v2 `fetch` of its own, and **stops as soon as a stage's answer is final**. A seed's code is never stored here and its size is not limited (29.6); the caps below protect the Worker's memory and time, they are not limits on a seed.

1. **Stage A, the skeleton.** From the tag the poller recorded, take the **advertised object id of the tag** (for an annotated tag, the tag object; the commit is peeled from it) and **`want` exactly that** with `deepen 1` and **`filter blob:none`**: the answer holds the tag object, the commit and **every tree of that commit and no blob**. A tip a host advertises is always allowed to be wanted, so this works where fetching an arbitrary commit by id does not (design open question 16); a host that refuses is `host_unsupported`. The commit names the root tree, and the trees lead to the **tree of the seed's folder** (`COMMIT:SUBDIR`, the root tree for a seed at the root): **its id is the version's `tree_oid`**, always recorded, whatever the size of the library. It is the folder's tree and not the repository's root tree because that is what a client can check against the seed it fetched (for a seed in a folder, the root tree would pin nothing the commit does not already pin). It is git's tree **as git has it**: a committed top-level `builds/` is part of it, although seed hash v1 leaves `builds/` out, so a client checks it with git (`git rev-parse COMMIT:SUBDIR` in the repository it fetched into, or the tree object it received), not by rebuilding a tree from the files it wrote. The tree rules of 9.3 run over the trees (names, modes, paths: no file content is needed).
2. **Stage B, the metadata blobs.** Still no download of the library: the verifier **wants the few blobs by id**, each in a **request of its own**: `tomato.toml` first (a wrong name, version or shape ends the job here, cheaply), then the page text (`SEED.md`, else `README.md`), then `CHANGELOG.md` **only if** the tag has no message to give the notes. A blob over a cap is skipped (a page text or a CHANGELOG that is too large gives no text, never a rejection; a `tomato.toml` over `manifest_max_bytes` is `manifest_too_large`).
3. **Stage C, the whole tree, only if it is small.** If the tree has **at most `max_files` files**, the verifier wants **all the blobs**, scans their content (9.3: `not_text`, a private-key block) and computes the **seed hash v1**, which becomes `content_hash`. **If this stage goes over a read cap, is refused by the host, or the tree is over `max_files`, `content_hash` is NULL and the version is recorded all the same**, with its tree oid. Nothing in stage C rejects a seed for its size.
4. **A host without `filter`** (it does not advertise it) cannot do stage A as described: the verifier falls back to a plain shallow fetch of the commit **under the same caps**; if that does not fit, the answer is `host_unsupported` (the host cannot give the verifier what it needs inside the caps; the owner is told it is the host's and the verifier's limit, not the seed's). A host that refuses the `want` of a blob by id (`uploadpack.allowAnySHA1InWant` is off) is handled the same way.
5. **Per-job read caps (all settings; they protect the Worker):** response body at most `fetch_max_bytes` (default 8 MB; **counted while streaming and aborted**, not after), wall time `fetch_max_ms` (25 s), at most `pack_max_objects` (default 5,000) objects in one answer, **`max_tree_bytes` (5 MB): the most inflated bytes one job reads in all**, `max_file_bytes` (1 MB): the largest single object kept, `max_depth` (16): the deepest tree walked, `max_files` (500): **the largest tree for which seed hash v1 is computed** (not a limit on a seed). The **inflate loop enforces the caps as it goes**: a small pack that inflates to gigabytes (a bomb) stops at the cap, not after memory is gone. **The one case where a cap still ends in a rejection** is stage A going over them (more than `pack_max_objects` trees, more than `fetch_max_bytes` of trees, deeper than `max_depth`): the tree rules cannot be checked, and the answer is `rejected: seed_too_large_to_verify`, said to the owner to be a limit of the verifier (a setting), not of the seed (29.6). **Decided (D177a item 6, Davis, 2026-11-30):** this rejection stays; the caps stay settings.
6. The pack reader is **our own, small and strict** (pack header, object headers, `OFS_DELTA` and `REF_DELTA` with a delta-depth cap, our own inflate that reports exactly how many input bytes each zlib stream used and stops at the output cap, SHA-1 or SHA-256 of every object checked against its id), not a general git library, because the limits must live inside the loop and the input is hostile. A reviewer reads it in one sitting. (A well-known library may replace it only if the stage's tests, including the bomb and the delta-chain cases, pass with its limits applied.)

### 9.3 What it checks, and what it never does

- **Tree rules** (design section 6): regular files and directories only (a symlink or a submodule entry: `rejected: bad_tree`), no `..`, no absolute path, no `.git`
  component, no two paths equal when case is folded, no file over the cap, nothing else over a cap. Paths and names are compared as bytes, not decoded.
- **The seed hash v1** (design section 6; **only when the tree is small enough to read, stage C of 9.2**), computed from the blobs' raw bytes under `subdir`: sorted paths, `sha256` of each file, mode `755` or `644`, lines,
  `sha256:` of the concatenation. A top-level `builds/` is left out as the design says. **The test vectors of stage 2 are made by the repository's own
  `tomato seed hash`** and by an independent loop with `sha256sum`, so the TypeScript and the Tomato implementations cannot drift apart. **The definition of the hash is the client's and is not changed here.** **The tree oid** is git's own hash of the seed's folder (`COMMIT:SUBDIR`), read from the trees with no blob: it covers every file, every mode and every name in that folder, a committed `builds/` included.
- **`tomato.toml`** at the commit: parsed with a TOML 1.0 library under a size cap; the checks of section 4.3. **The `.tom` files are not parsed, compiled or run.** The only
  look into them that is allowed is lexical and bounded: a file name check, a text-file check (a NUL byte or an invalid UTF-8 text file is `rejected: not_text`), a
  scan for secret-looking private-key blocks (`-----BEGIN ... PRIVATE KEY-----`) (**these two content checks run only over the files the verifier reads: all of them for a small tree, and the metadata files for a large one; for a large seed the registry vouches for the code's bytes by the tree oid only, and `tomato seed check` and the client's own fetch checks remain**), and (optional, stage 12) the `!name(` foreign declarations as a plain line scan for
  the listing's `symbols`.
- **What it stores:** `tree_oid` (always), `content_hash` (when computed), `commit_oid`, `modules`, `requires`, `tomato_min`, `published_at` (the commit's date), the description and licence strings (length
  capped), and, **for the seed page (section 28.2)**: the `[test-seeds]` table, `targets` if the manifest has it, the **page text** of the version (`SEED.md` or else `README.md`, size-capped), the **release notes** (the annotated tag's message with any address-shaped text removed, or the CHANGELOG section for the version) and the dependency rows.
  **It does not store** a commit message, an author's or committer's name or email (nor the tagger's), or the text of any other file.
- **It runs no seed code and spawns nothing:** there is no `git` binary and no shell in a Worker; the verifier has no `eval`, no dynamic import and no way to
  write outside D1 and R2. This is the property design 11 asks for ("running a stranger's code on the registry would be a remote-execution service"), and it is what the
  **sandboxed runner of design 18.4 stays separate for**.
- **Idempotent and recorded:** a `verifications` row per `(seed, tag, commit)`; running it again returns the stored result. A result that is a final rejection
  stays; `host_unavailable` retries (section 4.4).

### 9.4 Outcome

`recorded`: one transaction inserts the `versions` row (with the tree oid, and the content hash or NULL; with `UNIQUE (seed_id, version)` as the last line of defence for the rule), sets the tag `recorded`, sets the
seed `active` and `first_listed_at` if it is the first, writes an `audit_log` row, **appends the `version` leaf of the transparency log (24.2)**, inserts the page-text and dependency rows (28), sets `dirty`. A version that conflicts with an existing row (the constraint fires)
is `conflict`. No code path updates a version row.

## 10. Accounts and sign-in (D166a, D170a, D173a)

The design is in `docs/package-registry-design.md` section 1.3 (username rules, link and passkey sign-up, sessions, tokens, device login, recovery). **What this
document adds is how it is built and tested:**

- **Sign-up** is a form (username, email, Turnstile) that sends a one-time link (15 minutes, single use, stored as a hash). **The account does not exist until the
  link is clicked**, so every account has a verified mailbox. The link page asks for a passkey and shows ten recovery codes once. No password exists anywhere. **Signing up with a provider is 10.3.**
- **Passkeys** (WebAuthn, discoverable credentials): registration and sign-in verified in the Worker. The build agent tries a maintained server library that runs under
  workerd first (`@simplewebauthn/server` is the candidate) and keeps it if its tests pass with the stage's fixtures; if it does not run there, it writes the small part
  needed (CBOR, COSE keys for ES256 and EdDSA, the `authenticatorData` checks, the sign counter). Either way the **tests use recorded WebAuthn fixtures** (a registration and an
  assertion made once by a software authenticator and stored in the repository), so no browser is needed.
- **Device login** (`tomato seed login`): `POST /api/v1/device` gives a `device_code`, a short `user_code` and the page `/device`; the user approves the named
  scopes in a signed-in browser; the CLI polls `POST /api/v1/device/token` (at the stated `interval`, with `slow_down`) and receives the token **once**. This is
  the shape of RFC 8628. The token is `tsd_` plus 32 random bytes in base32 and a checksum, stored as a SHA-256 hash, shown once.
- **Mail** goes through the `Mailer` interface and the `outbox_mail` table (section 5). **The mailer is Cloudflare Email Service** (D173a, 10.5), with a `FakeMailer` (an in-memory list the tests read) for every test.
  **The onboarding of the sending domain, and its SPF, DKIM and DMARC records, are Davis's setup** (section 26.2) and part of the launch checklist (section 20, stage 13), not of any build task.
- **One account per mailbox** (`email_hash`: a keyed hash of the address, lowercased with `+tag` removed; a setting) and a list of disposable-email domains refused (a setting, editable by a reviewer).
- **Lookalike rule, reserved words, tombstones:** as design 1.2 (skeleton equal: refused; one edit away from an older name: allowed and flagged for a reviewer).
  The test vectors of the rule are shared with the client's own username check (`docs/manifest.md`, "Usernames").

### 10.1 Sign-in providers: optional extra ways in (D170a)

**What is decided.** Besides the email link and passkeys, the registry offers sign-in with **GitHub, GitLab, Google, Apple and Microsoft**. **Not Discord or any other provider now.**
Every provider is an **optional extra way into the same account**:

- **Off until a setting switches it on** (`signin.PROVIDER.enabled`, section 17), and usable only while its client id and its secret exist: a provider that is switched on without its secret is
  shown as `misconfigured` on the reviewers' page and its button is not drawn. The registry works with all five off.
- **Nothing requires one**, so D165a ("nothing requires GitHub") holds: GitHub is one of five and is never needed to sign up, list, publish or use a seed.
- **The registry username, not the provider's name, is the owner** (D166a). A provider proves "this is the same person as last time"; it never names, owns or authorises a seed. An account has
  one username and may have several ways in.
- **One provider interface, with a generic OpenID Connect adapter as the base** (10.2), so a sixth provider later is configuration plus a small adapter, not a new flow.

**What the registry stores about a provider login, and what it never stores.** It stores the provider's **stable user id** (`subject`) and the **verified email** the provider gave, and nothing
else. It **never stores the provider's access, refresh or ID tokens** (they exist in memory during the callback and are dropped), a display name, an avatar, a profile URL, an organisation list or
any other profile field. A test over `sqlite_master` finds no column that could hold a token (section 25).

### 10.2 One interface, a base adapter, five configurations

```ts
// service/src/auth/providers/types.ts: the only thing the account code knows about a provider
type ProviderId = 'github' | 'gitlab' | 'google' | 'apple' | 'microsoft';
type ProviderIdentity = {
  provider: ProviderId;
  subject: string;          // the provider's stable user id: the only identifier kept
  email?: string;           // present only when the provider gave one
  emailVerified: boolean;   // true only when the provider vouches for the address (the adapter's rule, below)
  emailIsRelay: boolean;    // a private-relay address (Apple's): never used to link and never used to sign up
};
interface IdentityProvider {
  readonly id: ProviderId;
  readonly crossSiteCallback: boolean;                                     // true for Apple: the callback is a cross-site POST (10.3)
  authorizationUrl(start: OAuthStart): Promise<string>;                    // the redirect to the provider; start = state, nonce, PKCE verifier, redirect URI
  readCallback(request: Request): Promise<CallbackParams>;                 // a GET's query, or Apple's POSTed form: state, code, error, the unsigned `user` address
  complete(params: CallbackParams, start: OAuthStart): Promise<ProviderIdentity>;  // code exchange and validation; every token dropped; throws ProviderError
}
```

*(Stage 5 built the flow ONCE for all five providers, in `service/src/auth/provider-flow.ts`: the cookies, `state`, `oauth_used` and the four outcomes of 10.3 are not the adapters' business, so an adapter has the three methods above instead of the `begin`/`complete(req, ctx)` sketched in the first version of this document.)*

| Provider | Protocol | Adapter | What is special (the stage's agent reads the provider's **current** documentation; nothing here is a promise) |
| --- | --- | --- | --- |
| GitLab | OpenID Connect | configuration of the base (issuer `https://gitlab.com`; the issuer is a setting, so a self-managed GitLab is one line of configuration) | the `email_verified` claim |
| Google | OpenID Connect | configuration of the base | the `email_verified` claim; `sub` is stable |
| Microsoft | OpenID Connect | the base plus a small issuer rule | the issuer of a multi-tenant app contains the tenant id and is checked per token; the `email` claim alone is **not** proof of a mailbox, so an address counts as verified only if the token carries Microsoft's verified-email claim (the stage confirms its name and meaning, `xms_edov` is the candidate), otherwise `emailVerified` is false |
| Apple | OpenID Connect with three quirks | the base plus an adapter (10.6) | the client secret is a short-lived signed JWT; the callback is a cross-site `form_post`; name and email arrive on the first authorisation only; the address may be a private relay |
| GitHub | OAuth 2.0 only, no OpenID Connect | its own small adapter on the same interface | the user id is the numeric `id` of the user call; the email is the primary, verified entry of the emails call (scope `user:email`); the access token is used for those two calls only, dropped, and revoked at GitHub where its API offers it (a failed revoke is logged without data and is not an error) |

**The base adapter** (the authorization-code flow with **PKCE**, `state` and `nonce`). The endpoints (issuer, authorization, token, JWKS) are **configuration, not fetched by discovery at run time**.
It checks the ID token's signature against the provider's JWKS (cached `jwks_cache_s`; an unknown `kid` refetches once, rate limited), against an **algorithm allow-list** per provider (never `none`, never
an HMAC algorithm), and checks `iss`, `aud` (our client id), `exp` and `iat` (a small skew), that the `nonce` equals the sealed one, and `azp` where several audiences are present. The redirect URI is
compared exactly. All calls to the provider go through the registry's `Fetch` interface, so tests replace the provider completely (10.8).

### 10.3 The flows

- **Start**: `GET /auth/PROVIDER/start?purpose=signin|link`. The Worker makes `state`, `nonce` and the PKCE verifier (random, 256 bits), **seals them (AES-GCM under a subkey of the Worker secret `SEAL_KEY`) into a
  `__Host-oauth` cookie** (`HttpOnly`, `Secure`, 10 minutes, deleted on first use) and redirects. **Nothing is written to D1.** The cookie is `SameSite=Lax`, **except for Apple, whose callback is a cross-site
  POST and so needs `SameSite=None`** (a reasoned exception for a cookie that holds nothing but the sealed state). `purpose=link` needs a valid session and its CSRF value (so it is a `POST` from the account page, which answers a page that sends the person on: the CSP's `form-action 'self'` also covers a form's redirects) and **binds the account id into the sealed state**.
- **Callback**: `GET /auth/PROVIDER/callback` (`POST` for Apple; **Apple's POST arrives without the `SameSite=Lax` session cookie, so the callback validates everything, hands the result over in a sealed `__Host-oauthres` cookie of `signin.result_ttl_s` and redirects to `GET /auth/apple/continue`, a same-site page that sees the session and then runs the four outcomes**). A missing, expired (`oauth_state_ttl_s`) or mismatching `state` is refused; the hash of `state` goes into `oauth_used`, so a callback is accepted
  **once**; the code is exchanged, the ID token or user data validated, **every token dropped**, and one of four outcomes follows. This is the one POST route without a form's CSRF token: the sealed `state` is its protection
  (a test says so, in the table-driven CSRF test of stage 5).
- **The four outcomes**:
  1. The pair `(provider, subject)` is already linked: **sign in** (a normal session; audit row `signin.provider`).
  2. Not linked, `purpose=link`, the session is valid and the account id matches the sealed one: **link** to the signed-in account (10.4).
  3. Not linked, `purpose=signin`, the provider says the address is verified, it is not a relay, an account has that address (`email_hash`) and `signin.link_by_verified_email.PROVIDER` is on: **link by verified email**, then sign in (10.4).
  4. Anything else: **sign-up**, below.
- **Sign-up with a provider.** A page asks for a username (the same rules, lookalike check and reserved words as an email sign-up) behind **the same Turnstile check, `requireHuman(..., 'signup', ...)`, the same sign-up rate limits and
  the same cap of 25 seeds** (11.1, 11.4, 11.5): **a provider sign-up is not a way around any of them** (D170a). When the provider's address is verified and not a relay, it becomes the account's verified email and the account is
  created when the form is submitted. **Otherwise** (unverified, absent, or a relay) the form also asks for an address and the account is created only after the emailed link is clicked, exactly as for an email sign-up: every account has a verified
  mailbox the registry can write to. If that address already has an account, the link signs into that account and says "connect GitHub from your account", and nothing in the answer tells a stranger whether the address has an account (stage 5, test 8).
  Between the callback and the form the identity waits in a **sealed `__Host-pending` cookie** (15 minutes), not in D1; this also keeps Apple's once-only data (10.6). Ten recovery codes are shown once, as for any new account.

### 10.4 Linking, unlinking, and several methods on one account

1. **An identity is linked in only two ways: from inside a signed-in account, or by a provider-verified email. Never on an unverified email** (D170a).
   - *From inside a signed-in account*: the page "Sign-in methods" (Connect GitHub, Connect Apple, ...) starts `purpose=link`. It needs a sign-in within the last `signin.stepup_s` (default 600 s; the designer's addition: otherwise a stolen
     session could add the thief's identity), and sends a notice by mail.
   - *By a provider-verified email* (outcome 3): only if the provider says the address is verified, it is not a relay, the address equals the account's verified email, and the setting `signin.link_by_verified_email.PROVIDER` is on. **Defaults (the designer's, open question 25):
     on for GitHub, GitLab and Google; off for Microsoft** (its address claim is weak); **Apple can never link by email** (it is not a setting: it may give a private-relay address, which is not the person's mailbox). A link by email sends the notice
     `provider_linked` to the account's address ("GitHub was connected; not you? unlink it and sign out everywhere: link") and writes an audit row.
2. **Apple is linked only from inside a signed-in account.**
3. **One identity belongs to at most one account** (`UNIQUE (provider, subject)`), and an account has at most one identity per provider.
4. **An account may have several methods**: passkeys, provider identities, and the email link. The username stays the owner whatever the method.
5. **Keep at least one other method before the last can be removed.** Removing a passkey or unlinking a provider is refused if it would leave the account with no method that works. The methods that count are each passkey, each linked identity, and the email link
   **while the account has a verified address and has not switched the email link off** (the switch is not built: open question 27). One function, `methodsAfterRemoval(account, method)`, decides, with a table-driven test.
6. **Unlinking** needs the same recent sign-in, writes an audit row and sends a notice.
7. **The provider's address is not tracked.** It is stored when the identity is linked and refreshed at a provider sign-in only if the provider still says it is verified; it is shown on the Sign-in methods page and **never used to authenticate
   or to link again**: only `(provider, subject)` signs anyone in.
8. **Recovery and bans.** A suspended account cannot sign in by any method, with one message for all of them. A reviewer starts a recovery and completes it explicitly after `reviewer_recovery_delay_days`. The old mailbox gets a safety notice at start and completion. During the delay, any signed-in session of the account can cancel from the account page. A reviewer can cancel a pending recovery and can suspend a taken-over account while investigating.
   - **Same holder:** completion keeps the pin. If the holder still controls the existing mailbox, the reviewer can retain it and the existing sign-in methods. If the holder has lost it, the reviewer supplies a different mailbox at start.
   - **Control moves:** the reviewer supplies a different mailbox at start. Completion changes the pin.
   - **Replacing a mailbox:** the recipient confirms the different address using a one-use email link. After proof and the waiting period, completion atomically installs the address, revokes every provider identity, passkey, session, API token, recovery code and device approval, and clears pending address changes, outstanding old sign-in links, queued credential mail and registration challenges. The recipient can then ask for an ordinary sign-in link on an active account. A reviewer reinstates a suspended account in a separate action.
   - Every completed recovery sets `recovered_at` and marks the index dirty.
   - A deleted account's credentials and pending recoveries are deleted with it. Its username stays a tombstone.

### 10.5 Mail through Cloudflare Email Service (D173a)

The registry sends **sign-in links, change-of-email notices, new-token notices and the other notices of section 7** through **Cloudflare Email Service**, from the Worker, with **no API key in code** (a Worker binding: `env.EMAIL.send({ to, from, subject, html, text })`; a REST API and SMTP also exist and are not used).
**Facts read on 2026-11-29 from Cloudflare's changelog and pricing pages; the stage's agent and Davis read them again at build and deploy time** (they are prices, quotas and a beta product):

- Email Sending has been **in public beta since 2026-04-16** (an SMTP beta followed on 2026-06-08; the latest change found was 2026-11-24). Beta means the product, its limits and its deliverability may change.
- **Plan:** **Workers Paid** is needed to send to **arbitrary recipients**; it includes 3,000 emails a month, then $0.35 per 1,000. Sends to **verified destination addresses are free on every plan and do not count**; since 2026-11-24 the Free plan can send only to verified destination addresses.
- **Authentication:** Cloudflare sets up SPF, DKIM and DMARC records for an onboarded sending domain (as far as its pages say: Davis checks the records after onboarding). Per-domain **suppression lists** for bounces and complaints exist, and send events can be delivered through **Queues
  event subscriptions**, which the registry uses for bounce handling (below).
- **Not found, so unknown:** the daily sending limits and the deliverability record during the beta. They are a risk (section 23) and a reason for the interface below.
- **Sending from the bare root domain** (for example `tomatolang.com`) **is supported**, as is a sending subdomain (`mail.tomatolang.com`); which one to use is Davis's preference, not a question of feasibility (open question 35).

**How it is built.** Everything goes through the existing **`Mailer` interface** and the `outbox_mail` table (section 5); nothing else in the code knows who sends:

- `CloudflareEmailMailer` calls the binding; `FakeMailer` (an in-memory list the tests read, and a way to inject a bounce) is the one used by every test. **The sender address (`mail.from`, for example `no-reply@tomatolang.com`) and the sending domain (`mail.domain`) are settings, not promises**
  (D169a), so moving to a subdomain is a setting, and moving to another provider is one small adapter with no change to a caller. **Davis accepted the beta** (D173a); **the named fallback, if Email Service proves unreliable, is Resend or Amazon SES** (an adapter of a few dozen lines behind `Mailer`, with its own fake-network test).
- **Local development:** `wrangler dev` simulates the binding; the tests use the fake. **A test that sends a real mail is not allowed** (no-network rule).
- **Bounces and complaints:** a Queue consumer for the provider's send events marks the address `bounced_at` on the account (a hard bounce or a complaint stops further mail to it, and the account page says so); the event handler never logs the address.
- **Content:** a template is plain text and a small HTML part; a link contains the raw one-time token **only in the mail** (the outbox row is sealed and erased when sent, section 5). Subject lines and bodies never contain a password reset (there are no passwords) or a long-lived credential.
- **Inbound mail is unaffected.** Forwarding of `security@`, `support@` and the like stays with **Cloudflare Email Routing** (the domain's MX records stay with Cloudflare); nothing about it changes. Only **sending** is new.
- **Recommended, not decided (open question 35: the only open part of the mail decision):** send from a **subdomain** such as `mail.tomatolang.com`, so the root domain's reputation is protected from the registry's mail, with the visible address `no-reply@tomatolang.com` if the service allows a From address that differs from the onboarded
  domain; the alternative is the bare root domain. The onboarding steps are in section 26.

### 10.6 Apple, in particular

Apple is the awkward one, and each point below is a reason for a rule above:

- **The client secret is a short-lived signed JWT**, made by the Worker for each token request (ES256, header `kid` = the key id; claims `iss` = the Team ID, `sub` = the Services ID, `aud` = `https://appleid.apple.com`, `iat`, and an `exp` of `signin.apple.secret_ttl_s`, default 300 s) from the
  `.p8` private key, which is the Worker secret `APPLE_PRIVATE_KEY`. Nothing is stored; no long-lived secret string exists.
- **The callback is a cross-site `form_post`**, so the `__Host-oauth` cookie for Apple is `SameSite=None` (10.3) and the callback route reads a POST body.
- **Name and email are sent only on the first authorisation** of the Services ID by that person. The first response is therefore the only chance to get the address: the callback **keeps it (sealed, 15 minutes) until the sign-up form or the link is complete**, and a person who
  abandons the form must revoke the app at appleid.apple.com to be sent them again; the page says so. **The registry never stores the name** (it stores no names), only the address and `sub`.
- **The address may be a private-relay address** (`...@privaterelay.appleid.com`). It reaches the person only if the sender is registered with Apple's relay, so it is **not treated as verified, not used to link and not stored as the account's address**: it
  is shown to nobody and kept nowhere (`emailIsRelay`). A sign-up with Apple therefore asks for a real address (outcome 4), and **Apple is linked only from inside a signed-in account** (10.4). Whether to register the sending domain with Apple's relay is open question 26.
- **No PKCE is sent to Apple**: its documentation (read 2026-11-30) lists no `code_verifier` and its discovery document no `code_challenge_methods_supported`. `state` and `nonce` are, and the nonce is what refuses a code taken from another flow.
- **The domain verification file** Apple gives (Apple's current page says no file needs uploading to register a domain; the route stays because it costs nothing) is served by the Worker at `/.well-known/apple-developer-domain-association.txt` from the setting `signin.apple.domain_association` (404 while empty), so adding it needs no deploy.

### 10.7 What is stored, in one place

`provider_identities` holds, for each linked identity: the account, `provider`, `subject`, the **verified** `email` and its `email_hash`, `emailIsRelay` (always 0 in a stored row), `linked_at`, `last_used_at` and `linked_how` (`signed_in`, `verified_email`, `signup`).
Nothing else: no token, no name, no avatar, no claims. It is deleted with the account. `oauth_used` holds hashes of used `state` values until they expire.

### 10.8 How it is tested with no network

- **`FakeProvider`** implements `IdentityProvider` in memory and signs ID tokens with a committed **test** key; it can play: a normal login, an unverified address, a relay address, a first-time-only payload, a replayed code, a wrong `state`, a wrong `nonce`, a wrong `aud`, an expired token, an algorithm of `none`, an unknown `kid`, a provider that is down.
- **Each of the five real adapters is tested against recorded request and response fixtures of that provider's documented shapes**, through the fake `Fetch` (a test that reaches an unmocked address fails). Where a fixture was written from the documentation and not recorded from the real service, it says so in `NOTES.md`: **the first real login of each provider is a smoke test in Davis's launch checklist (section 26)**, not an agent's.
- **A provider that is switched off, or on without its secret, offers no route** (a test).
- **The rules of 10.3 and 10.4 are table-driven**: every combination of (known identity, link purpose, verified, relay, address matches an account, setting on or off, session present, step-up fresh) has an expected outcome in one table, and a test walks it.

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

**Required (decided, D168a):** `signup` and `list_seed`. **A sign-up with a provider is a `signup`** (the username form after the callback, 10.3): the check is the same function (D170a). **Settings, default on, my addition:** `login_link` (a link request sends mail, so it is an email-bombing tool),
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

**So proof of work is never the only defence.** It is combined with, in this order: **email verification** (no account without a clicked link, `email_hash` unique), **limits per IP
and per account** (11.4), **the cap of 25 seeds** (11.5), the reserved words and the lookalike rule, and **a reviewer's manual look at short names** and at the flagged
queues. Each layer is cheap alone and none is trusted alone.

### 11.4 Rate limits

Two layers: **Cloudflare's own rate-limiting rules on the routes** (edge, cheap, per IP burst) and **exact counters in D1** (`rate_counters`, per account and per IP;
IP addresses are stored only as a keyed HMAC, section 16). Defaults are proposals and all are settings:

| What | Default |
| --- | --- |
| sign-ups (**by email link or by a provider**) | 5 per IP per day; 3 links per mailbox per hour and 10 per day |
| provider sign-in start (`/auth/PROVIDER/start`) | 30 per IP per hour; linking and unlinking need a sign-in in the last `signin.stepup_s` |
| view-triggered polls (8.4) | 20 per IP per hour; 30 a minute in all |
| log proofs (24.5) | 600 valid cache misses per IP per hour (cached proofs bypass D1) |
| list a seed | 5 per account per day; 10 per IP per day |
| `refresh` | 1 per seed per minute; 20 per account per hour |
| `ask` | 1 read per seed per minute **for everyone**; 20 per IP per hour |
| a token's requests | 60 per minute, burst 10 |
| reports | 10 per IP per day |
| per-account new quota (optional, **off by default**): fewer listings in the first days | the rising quota of design 9.7 stays as a setting; the **flat cap of 11.5 is the decision** |
| *(stage 5)* a link asked for (sign-up or sign-in, one bucket per IP) | 20 per IP per hour (`rate.signin_link_per_ip_per_hour`); clicks on a link 60 per IP per hour (`rate.link_confirm_per_ip_per_hour`) |
| *(stage 5)* a provider's callback, a provider sign-up form | 60 per IP per hour (`rate.provider_callback_per_ip_per_hour`); 20 per IP per hour (`rate.provider_signup_per_ip_per_hour`; the day's sign-ups per IP are the **same bucket** as an email sign-up's) |
| *(stage 5)* device login: the user-code tries, the polls | 30 per account per hour (`rate.device_approve_per_account_per_hour`); 2,000 per IP per hour (`rate.device_token_per_ip_per_hour`, the interval is the real limit) |
| *(stage 6)* reviewer recovery mailbox confirmation | 20 per IP per hour (`rate.recovery_confirm_per_ip_per_hour`); the owner's veto uses the account change limit |
| *(stage 6)* passkey challenges asked for, passkey sign-in attempts, recovery-code sign-in attempts | 60 per IP per hour (`rate.passkey_options_per_ip_per_hour`); 60 per IP per hour (`rate.passkey_signin_per_ip_per_hour`); 20 per IP per hour (`rate.recovery_code_per_ip_per_hour`) |
| *(stage 5)* changes to an account (a token made or revoked, a method unlinked, preferences, sign-out, deletion) | 60 per account per hour (`rate.account_change_per_account_per_hour`) |

### 11.5 The cap of 25 seeds, and manual verification

- **The cap:** an account may hold at most `package_cap` (default **25**; **a server setting, not a promise**) seeds in the states `pending`, `active` or `suspended`
  (a `withdrawn` seed does not count). **The cap counts the account's seeds however the account was made**: by email link, passkey or a provider (D170a). `accounts.package_cap_override` lets a reviewer set another number for one account.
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

- **What is signed:** only the head (`head.toml`), as an SSH signature in the namespace `tomato-seeds-index-v1` (design 9.3, built in the client as `ssh-keygen -Y verify`). **From D172a the head also carries the transparency log's size and root (`[log]`, 24.4), so the one signature still covers every byte, and the same key signs the log's checkpoint in the signed-note framing.**
  The pieces are covered by the hashes in the head, so **one signature per serial covers every byte**.
- **The algorithm and the code:** ed25519. The Worker signs with WebCrypto (`crypto.subtle`, Ed25519) and **writes the SSHSIG envelope itself** (the `SSHSIG` magic, version 1,
  the public-key blob, the namespace, the hash algorithm `sha512`, and the signature blob: about 60 lines). **The test is the real tool**: the stage's test signs a head and runs
  `ssh-keygen -Y verify` on it, locally, with no network, and the same head goes through the repository's own client (`tomato seed registry add NAME FOLDER --key KEY`).
- **Where the private key lives:** a Worker secret (`INDEX_SIGNING_KEY`, PKCS8, base64). It is **read by one module, whose two functions `signHead` and `signCheckpoint` are called only by the generator** (a test fails if
  another module imports it), never logged, never stored in D1 or R2, never in a backup. Davis makes the key and puts it in the secret himself: `service/tools/keygen` (stage 4) writes
  a key pair and prints the OpenSSH public line, the fingerprint and the PKCS8 text, with no network; **no agent has the production key, and the test key is a different,
  committed, public one** (as `tests/registry/keys/registry` is today).
- **The public key** is in the client's release (`builtin_keys()`, design 9.4) and on the website, with its fingerprint; a client takes keys **from its own settings, never from the index**.
- **Rotation (planned, with notice).** (1) Make key 2. (2) **Ship a client release that lists keys 1 and 2** (the client already accepts several keys). (3) Wait until Davis judges
  enough users have updated (`tomato update` is how they do). (4) Switch the Worker secret to key 2: from then on heads are signed by key 2; a client that has both verifies, one that
  has only key 1 sees E687 and is told to `tomato update`. (5) A later release drops key 1. **The window of step 3 is the honest cost of having the key in the client.** During the window the log's checkpoint carries **both** signatures (24.6).
  Optional, needs a small client change: during the window the service also serves `head.toml.sig.2`, signed by the new key, and a client tries both.
- **Compromise (unplanned).** The online key can only sign heads, so an attacker holding it can publish a head with a new, malicious version under any owner (design 1.1,
  8, 9.4); locks already in use are unaffected because they pin hashes. **With the transparency log (D172a) the holder can append but cannot rewrite the past unnoticed** (24.6). The response: stop the Worker's signing (delete the secret: no new head is published, the old one keeps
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
   the index's bucket, with a lifecycle rule that keeps 90 days). Tables that hold secrets-by-nature (`sessions`, `login_links`, `device_codes`, `pow_used`, `oauth_used`, `rate_counters`) are
   **not** dumped: they are rebuilt by use. **The dump is encrypted before it leaves the Worker** to a **public key whose private half Davis keeps off the service** (the
   Worker holds only the public key, so a stolen Worker secret cannot read the backups; the scheme is a sealed box or `age` written with WebCrypto, chosen in the stage).
2. **An off-account copy:** a script `service/tools/pull-backup` (run on Davis's machine) downloads the newest encrypted dump and keeps it where he keeps his own backups.
3. **The index is a pure function of D1** and the generator is deterministic, so a restored database **regenerates byte for byte the pieces it had**; the public part of the
   registry is also in the audit mirror (section 6). The `previous` chain of heads and the mirror's history are how a restore is **checked**: after a restore, the new head must
   have a `serial` not lower than the last one published (a client refuses a lower one; `registry update --allow-older` is for the rare deliberate case), so a restore **sets the
   serial to at least the last published one** (a rule of the restore tool).
4. **The restore drill is a test, not a document:** stage 11's test fills a local D1 with a fixture, runs the dump, **empties the database**, restores from the dump into a fresh local D1,
   regenerates the index and **compares every piece's hash**, the head's contents **and the log's root and tiles** with the first run. A real restore is also rehearsed once by Davis on a staging copy before launch
   (a checklist item, section 20).
5. **R2** holds the index (rebuildable) and the encrypted dumps (the backup itself); object **versioning** is kept on the head. **What is NOT backed up:** the signing key (it is
   a secret Davis keeps himself; losing it means key rotation, section 12), and the source code of seeds (the registry never had it).
6. **The log after a restore** (24.10): **the published log wins**. The restore tool refuses to start the generator until D1's `log_entries` hash to the **published** root for the published size; missing tail rows are re-created from the R2 entry bundles (or the git mirror's `entries.txt`) and each `version` leaf is checked against its tag. The page texts in R2 are content-addressed and are copied into the backup bucket by the nightly job.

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
| **Accounts** | search by username or by email (hashed to find it; an address is shown masked and revealed in full only by a deliberate action that writes an audit row); suspend, reinstate, reserve or release a username, start a recovery, **set a per-account cap**, see the account's verification record |
| **Poll health** (new) | seeds that fail to be read (by host and by reason), the queue's depth, jobs in the dead-letter queue, the age of the oldest due seed, **poll lag** (seeds overdue past `poll_overdue_s`, by host), seeds `warned` or `unreachable`, the notice counts against their ceilings (27.5), and **sign-in providers that are `misconfigured`** (10.1). Where a host is blocking the Worker it shows first |
| **Settings** (new, admin) | edit any setting of section 17 (each change is an audit row with the old and the new value); the notice rule for the listing policy is enforced by the service (design 18.3) |
| **Policy, reserved words, disposable domains, the audit log** | as design 9.8 |

A reviewer **cannot**: edit or delete a version or a source, publish for an account, give a short name to a seed that did not ask, stop a locked build, see a token or a passkey,
or **see any ID** (there is none in the registry). Two-person approval for changing admins and policy is proposed once a second admin exists.

## 15. Takedown and yank

- **Owner's yank (decided, design 4 and 17):** the owner marks a version `bug`, `security` or `malware` with a reason; `add`, `update` and `search` skip it; **a lock that has it still
  builds**; it can be undone. It is the owner's call and needs the `yank` scope. **Every yank and its undoing is also a leaf of the transparency log** (24.2).
- **A reviewer's emergency yank (decided, D117a):** on a report, a reviewer yanks a version as `security` or `malware`, in public, with a reason, **listing-only**; the owner is told.
  The tag rule of section 4 matters here: **a tag that is deleted or moved changes nothing about a bad version, and only a yank hides it**, so a reviewer who is told of
  a moved tag decides between "keep the first" and "yank the version" (section 14).
- **A bad actor:** a reviewer **suspends the account** (no new listings or yanks, no sign-in to change things); versions already recorded stay as they are, hidden only by a yank.
- **A bad seed pointer that is not a version problem** (an illegal description, a repository the owner does not control, a court or hosting-provider demand to stop listing a pointer):
  the registry stores a pointer and a few strings, never the code, but the design as it stands gives a reviewer **no power to remove a pointer** (design 18.9.3: a reviewer cannot list or
  delist one named seed, only yank a version). **Proposed, not decided (open question 6):** an **admin-only `take down`** of a seed: its file leaves the index at the next serial, a public
  line in `yanks.toml` says `taken_down` with a kind (`legal`, `abuse`) and no more detail, a `takedown` leaf is appended to the transparency log (24.2), D1 keeps the row, and locks keep building (the lock holds the hash). It would be the registry's
  one power over a named seed, so it is Davis's to give or refuse.
- **The process for a report:** the form or `security@` receives it; it is a row in `reports` and the reviewers' queue; the owner is told except where that would cause harm; a decision is
  an audit row with a reason; a yank or a suspension is **public** in the index when it changes the index. **A DMCA-style notice** is treated as a report by the same queue; the registry
  stores no copyrighted code, so the usual answer is to the host. Legal advice is Davis's to take before launch (section 20, stage 13).

## 16. Privacy: what personal data is stored

| Data | Where | Why | Retention |
| --- | --- | --- | --- |
| **Username**, account creation date, the pin | `accounts`; **public** in the index | the owner of a seed | for ever (a tombstone after deletion) |
| **Email address** (as given) and its **keyed hash** | `accounts`, `login_links`, `provider_identities`; `outbox_mail` only until the mail is sent | links, notices (section 27), reviewers' answers; one account per mailbox. **The hash is what every lookup uses; the address is never in a log, the public index, an audit `detail` or an error message** | while the account exists; **deleted at account deletion** (the hash is kept only in the tombstone so the same address cannot reuse a deleted name) |
| **Passkey** public keys and credential ids; recovery-code, token, session, email-link and device-code **hashes** | `passkeys`, `recovery_codes`, `api_tokens`, `sessions`, `login_links`, `device_codes` | sign-in | until revoked, expired or the account is deleted |
| **Pending address change**: the proposed address sealed, its keyed hash, a one-use link hash and dates | `email_changes` | verify the new mailbox and allow the current holder to cancel | until applied, cancelled, replaced, its unused link expires, or reviewer recovery replaces the mailbox or the account is deleted |
| **Reviewer recovery**: the pending dates, a sealed replacement address and keyed hash if the mailbox changes, a one-use link hash and confirmation time | `recoveries`; the actor, dates, outcome and a short note stay in `audit_log` | let the reviewer complete a recovery after the veto window and replacement mailbox proof | until completed, cancelled, its unused link expires, or the account is deleted |
| **WebAuthn user handle**: random, opaque and separate from the username or address | `accounts.webauthn_handle` | bind an assertion to the account that owns the credential | until reviewer recovery replaces the mailbox or the account is deleted |
| **Provider identity**: the provider's stable user id and the **verified** email it gave. **Never** its tokens, a name, an avatar or any claim | `provider_identities` | an optional way into the account (10.1) | until unlinked or the account is deleted |
| **Notices sent**: kind, subject, time (never the address or the text); **when a seed was last viewed** (a time, no visitor, no IP) | `notices`, `audit_log`; `seeds.last_viewed_at` | one notice per problem; the poll schedule | `audit_retention_days`; with the seed |
| **IP address** | **never stored in clear**: a **keyed HMAC** (a secret that rotates each `ip_hmac_rotate_days`, default 30), so a stored value cannot be looked up by trying all addresses and an old value cannot be linked to a new one | rate limits, abuse patterns | `ip_retention_days` (default 90), then deleted |
| **Verification request**: free text, links, the kinds offered | `verification_requests` | a reviewer's decision | text and links **deleted `evidence_retention_days` (30) after the decision**; the decision's note is kept |
| **Who verified, how, when**; a short note | `accounts.verified_*`, `audit_log` | to show the decision was a person's | for the account's life |
| **ID images, ID numbers, scans, call recordings** | **NEVER stored by the registry** (no field, no bucket, no upload route; the reviewer looks elsewhere and deletes) | | |
| **Reports**: text and an optional contact | `reports` | to act on them | closed reports deleted after `report_retention_days` (365), the action in the audit log stays without the text |
| **Audit log**: actor, action, target, reason | `audit_log` | accountability | `audit_retention_days` (default 1,095), then **pseudonymised** (the actor becomes a number), never rewritten before |
| **From a git repository**: the commit date, `tomato.toml`'s name, version, description, licence, modules, requirements, test requirements, `targets`; **the page text** (`SEED.md` or `README.md`, capped); **the release notes** (the annotated tag's message with any address-shaped text removed, or the CHANGELOG section) | `versions`, `version_docs` and R2; public | the index and the seed page (section 28) | with the version |
| **Not stored from git**: commit messages, **author, committer and tagger names and emails**, file contents **other than the page text above** | | | never |
| **Tokens**: last-used time (no IP, no user agent) | `api_tokens` | to show which token is idle | with the token |

- **No third-party tracking, no cookies except the session, the CSRF value and the short-lived sign-in provider cookies of 10.3, no analytics on reads, no download counts** (design 18.4: downloads and installs are not collected; the index is cached static files).
- **Who else sees data:** Cloudflare (as the host: request logs and IPs, under its own policy), Cloudflare Email Service as the mail provider (the address and the message), the sign-in provider a person chooses (it learns the sign-in; the registry learns only the stable id and the verified email), Turnstile (the widget sees the visitor; see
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
| `poll_floor_s` | 86,400 (24 h) | **the daily floor**: the longest interval of any listed seed (8.3, D175a) |
| `poll_hot_s`, `poll_warm_s` | 10,800 (3 h), 21,600 (6 h) | the intervals of the hot and warm tiers |
| `poll_hot_days`, `poll_warm_days`, `poll_viewed_days` | 7, 60, 3 | what puts a seed in a tier |
| `poll_pending_s`, `poll_overdue_s`, `poll_seeds_per_message` | 3,600; 172,800; 1 | a seed with no version yet; past this a seed shows as poll lag; seeds per Queue message |
| `poll_batch`, `verify_per_poll` | 60, 10 | seeds per minute tick (about 300 at 100,000 seeds: section 18), candidates per read |
| `health_warn_failures`, `health_warn_days` | 6, 3 | consecutive failures **and** days before the warning mail (27.2) |
| `health_unreachable_days`, `health_unreachable_grace_days` | 30, 14 | failing this long, and this many days after the warning, mark a seed `unreachable` in the index (listing-only; this replaces `poll_dead_days`) |
| `host_incident_ratio`, `host_incident_min_seeds` | 0.5, 20 | failures of a host this widespread count against nobody |
| `notice_reminder_days`, `notice_reminder_max` | 30, 3 | the gentle reminder for an unresolved health problem |
| `notice_account_per_hour`, `notice_global_per_day`, `notice_safety_global_per_day` | 6, 300, 2,000 | notice limits (27.5) |
| `host_reads_per_minute` (and `host_reads_per_minute.HOST` for one host) | 30 | the per-host politeness bucket, shared by every trigger of a poll |
| `host_wait_s`, `host_backoff_default_s`, `host_incident_window_s` | 60, 600, 3,600 | a due seed whose host's bucket is empty waits this long; how long a host's seeds wait after a 429 with no `Retry-After` (never past `poll_floor_s`); the window in which a host's failing seeds are counted for the incident rule (27.2) |
| `refresh_cooldown_s` | 60 | the floor between two reads of one seed from `refresh`, `ask` or `publish` |
| `tags_max`, `ls_refs_max_bytes` | 2,000; 2 MB | tag list limits |
| `fetch_max_bytes`, `fetch_max_ms`, `pack_max_objects` | 8 MB, 25 s, 5,000 | verifier **per-job read caps** (9.2): the answer's bytes, the wall time, the objects of one answer; they protect the Worker and are **not limits on a seed** |
| `max_file_bytes`, `max_tree_bytes`, `max_files`, `max_depth` | 1 MB, 5 MB, 500, 16 | per-job read caps (9.2): the largest object kept, the most inflated bytes one job reads, **the largest tree (files) for which seed hash v1 is computed (a larger tree has a tree oid and no seed hash; it is not rejected)**, the deepest tree walked |
| `verify_attempts`, `verify_retry_base_s` | 6, 600 | retries of a transient failure, doubled each time |
| `pack_max_delta_depth`, `fetch_max_redirects` | 50, 2 | the longest chain of deltas the pack reader follows; the redirects one request may follow (each is checked as a read URL again, 9.1) |
| `tree_max_entries` | 100,000 | the tree entries the verifier visits in one job (a tree may share a subtree, so this is not the pack's size); a per-job read cap like those above |
| `git_user_agent` | `tomato-seed-registry/1 (+https://seeds.tomatolang.com/about)` | the `User-Agent` of every git request: it names the registry and a contact page, never credentials |
| `manifest_accept_targets` | off | `[seed] targets` (open question 39) is accepted only once the compiler's manifest reader accepts the key |
| `generate_debounce_s`, `generate_min_gap_s`, `index_shards` | 20, 60, 16 | the generator: the wait after a change, the fewest seconds between two serials, the shards |
| `human_check.web`, `human_check.cli` | `turnstile`, `pow` | the one function of 11.1 |
| `human_check.required_for` | `signup`, `list_seed`, `login_link`, `verify_request`, `report` | the first two are decided; the rest are the designer's |
| `pow.maxnumber`, `pow.ttl_s` | set by the measurement of stage 10; 300 | proof-of-work difficulty |
| `rate.*` | the table of 11.4 | every limit of that table |
| `email_key_strip_plus`, `disposable_domains` | on; a list | one account per mailbox |
| `token_default_ttl_days`, `token_max_ttl_days`, `tokens_per_account` | 365, 730, 20 | design 1.3 |
| `session_ttl_days` | 30 | sliding |
| `evidence_retention_days`, `ip_retention_days`, `ip_hmac_rotate_days`, `report_retention_days`, `audit_retention_days` | 30, 90, 30, 365, 1,095 | section 16 |
| `seed_status_cache_s` | 5 | cache lifetime of public catalog, status and dependents answers |
| `short_name_hold_days` | 90 | reservation after a short name is released |
| `rate.registry_change_per_account_per_hour` | 60 | shared quota for source moves, withdrawal, short names and verification requests |
| `pending_seed_ttl_days` | 14 | a listed seed with no version recorded in this time is `withdrawn` (it stops counting against the cap) |
| `backup_retention_days` | 90 | the lifecycle of the backup bucket |
| `index_cache_head_s`, `index_cache_stale_s`, `index_cache_immutable_s` | 30, 300, 31,536,000 | cache freshness and advertised stale period for heads and the current checkpoint, and freshness for immutable files and proofs |
| `index_policy_version`, `index_policy_notice_days`, `index_policy_grace_days` | 1, 60, 90 | published launch policy version, notice and grace periods |
| `generate_lease_s`, `generate_log_page` | 1,200, 2,000 | generator lease (longer than Queue consumer wall time) and D1 leaf scan page |
| `log_proof_window_s` | 3,600 | fixed window of the keyed-IP proof quota |
| `view_refresh_after_s`, `view_refresh_min_gap_s` | 900, 300 | refresh on view (8.4) |
| `view_mark_gap_s` | 3,600 | a view writes `seeds.last_viewed_at` (the warm tier) at most once in this many seconds |
| `queue_retry_base_s` | 30 | the first delay before a job that threw is tried again, doubled each time, up to `queue_max_retries` (29.2), then the dead-letter queue |
| `view_poll_per_ip_per_hour`, `view_poll_per_minute` | 20, 30 | limits on view-triggered polls |
| `signin.PROVIDER.enabled`, `signin.PROVIDER.client_id` | off, empty | the five optional providers (10.1); **a provider's secret is a Worker secret, never a setting**. Apple has no `client_id`: its client id is `signin.apple.services_id` |
| `signin.apple.team_id`, `.key_id`, `.services_id`, `.secret_ttl_s`, `.domain_association` | empty; 300 s | Apple (10.6) |
| `signin.gitlab.issuer` | `https://gitlab.com` | a self-managed GitLab |
| `signin.link_by_verified_email.PROVIDER` | on for `github`, `gitlab`, `google`; off for `microsoft`; Apple can never | 10.4 (open question 25) |
| `signin.stepup_s`, `oauth_state_ttl_s`, `jwks_cache_s` | 600, 600, 3,600 | recent sign-in needed to link or unlink; the life of a callback state; the cache of a provider's keys |
| `signin.pending_ttl_s`, `signin.result_ttl_s` | 900, 120 | the sealed cookie that holds a provider identity until the sign-up form or link is done (10.3); the sealed hand-over of Apple's callback |
| `jwt_skew_s`, `jwks_refetch_min_s`, `provider_fetch_timeout_ms`, `provider_response_max_bytes` | 60, 60, 10,000, 65,536 | the clock skew on an ID token; the fewest seconds between two refetches of a provider's keys; the wall time of one call to a provider; the largest answer read from one |
| `site_origin`, `turnstile.site_key` | `https://seeds.tomatolang.com`, empty | the public origin (links in mail, the providers' redirect URIs); the public Turnstile site key drawn on the forms |
| `site_status_poll_s`, `site_status_poll_for_s` | 5 s, 90 s | time between automatic submission status checks and how long to check before offering manual refresh |
| `site_privacy_effective_date` | empty | the date the public privacy notice takes effect, set at launch |
| `session_touch_s`, `csrf_anon_ttl_s` | 300, 3,600 | a session slides at most this often; the life of the CSRF cookie of a visitor with no session |
| `device_interval_s`, `device_slow_down_s`, `device_poll_max_per_code` | 5, 5, 2,000 | device login: the poll interval, what `slow_down` adds, the polls of one code |
| `passkey.rp_id`, `passkey.challenge_ttl_s`, `passkey_label_max_chars` | empty (the host of `site_origin`), 300 s, 64 | passkeys (10, stage 6): the RP ID a passkey is scoped to (**changing it makes every stored passkey unusable**), the life of a passkey challenge (it works once), the longest passkey label |
| `email_change_window_days` | 7 | days after the new mailbox is confirmed until an address change takes effect |
| `reviewer_recovery_note_max_chars` | 500 | longest reviewer recovery audit note. The form must warn against ID numbers or other private information. |
| `reviewer_recovery_delay_days` | 14 | how long a reviewer recovery waits before completion |
| `recovery_code_chars` | 20 | characters of a recovery code, five random bits each: never fewer than 20 (100 bits, S2) |
| `token_expired_keep_days`, `token_touch_s`, `token_label_max_chars`, `token_seeds_max`, `email_max_chars` | 30, 300, 64, 50, 254 | an expired token is deleted this long after it expired; `last_used_at` is written at most this often; the longest label; seeds one token may be limited to; the longest address |
| `outbox_max_attempts`, `outbox_retry_base_s`, `outbox_send_batch`, `outbox_lease_s`, `notice_digest_gap_s` | 6, 60, 20, 300, 3,600 | the outbox: tries of one mail, the first retry delay (doubled), mails per sender run, the lease on a mail being sent; the wait before folded notices become one digest |
| `mail.provider`, `mail.domain`, `mail.from`, `mail.reply_to`, `outbox_retention_days` | `cloudflare`, set at onboarding, `no-reply@tomatolang.com` (a proposal), none, 7 | the mailer, the sending domain and the visible sender are **settings, not promises** (10.5) |
| `page_text_max_bytes`, `notes_max_bytes`, `seed_page_file` | 65,536; 4,096; `SEED.md` | the seed page (28); `SEEDPAGE.md` is the alternative name, and the name is not promised |
| `verify_extract_api` | off | the optional public-function scan (28.5) |
| `poll_lease_s`, `poll_jitter_pct` | 600, 10 | the lease a tick or a view takes on a seed before it queues the poll (8.3); the jitter of a seed's next poll |
| `username_similar_min_len` | 4 | the shortest username the "one edit away" flag applies to (design 1.2); shorter ones would match almost anything |
| **Every limit on what is stored, read or queued** | section 29 | **section 29 is the table of limits; each is a setting with a default and an error code** |
| `idempotency_ttl_s`, `api_max_body_bytes` | 86,400 (24 h), 65,536 | how long an `Idempotency-Key` is remembered (section 7); the largest request body of `/api/v1/` (added in stage 0, `API.md`) |

**What is deliberately not a setting:** the tag grammar and the rule of section 4 (they are the promise), the index format, the hash algorithm, the `-pre.N` rule, the
rule that the registry never stores ID images, that the verifier never runs a seed's code, **the transparency log's hash construction, its tile height and (after launch) its origin, and the security rules of section 25**.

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
| Email Service (public beta) | only to verified destination addresses (since 2026-11-24) | to arbitrary recipients; 3,000 emails a month included, then $0.35 per 1,000; verified-destination sends are free and do not count; **daily limits not found** |

**What this means for the design:**

- **The poller fits the Free plan** (a read is a few milliseconds and one or two subrequests), and so does the read path, the accounts and the website.
- **The verifier does not fit Free's 10 ms of CPU**: inflating a pack, checking SHA-1 of every object and hashing up to 5 MB of files takes much more. **Plan to be on Workers Paid from the
  day the first seed is verified** (a $5 base: open question 2). Everything else stays far inside the included amounts at the sizes of section 8.3, and the free tiers of the mail
  provider, Turnstile and Access cover the rest. **The cost grows with writes and sign-ups, not with the users of seeds**, because reads are cached static files.
- **D1 numbers on Free** would carry about 30,000 seeds before the 100,000 daily row writes bind (each read writes a row or two); Paid has no such wall at this scale.
- **Local development uses none of this**: it is simulated on the machine (section 19).

**What the daily floor and the tiers cost (D175a).** Arithmetic, to be checked against the real quotas. The mix assumed: **10% of seeds hot (8 polls a day), 20% warm (4), 70% cold (1): about 2.3 polls per seed per day**. View-triggered polls add at most 30 a minute (43,200 a day) and normally far fewer. **The Queue prices below are from memory of Cloudflare's published pricing and were not re-read for this estimate; the stage-3 agent re-reads them (and the other pages of 8).**

| | **10,000 seeds** | **100,000 seeds** |
| --- | --- | --- |
| Scheduled polls a day | about 23,000 (16 a minute) | about 230,000 (160 a minute, 2.7 a second) |
| Queue messages a month (one per poll) | about 0.7 million | about 6.9 million |
| Queue operations a month (about 3 per message: write, read, delete) | about 2.1 million | about 21 million |
| Queue cost on Paid (1 million operations included, then about $0.40 per million: check) | about $0.5 a month | about $8 a month |
| Subrequests a day (1 or 2 per poll) | 23,000 to 46,000 | 230,000 to 460,000 |
| D1 rows written a day (about 2 per poll) | about 46,000 | about 460,000 (14 million a month, inside the 50 million included) |
| D1 rows read a day (about 3 per poll) | about 70,000 | about 700,000 |
| `poll_batch` (seeds per minute tick) | 60 is enough | raise to about 300 |
| The biggest host (say 70% of seeds on one host) | about 11 reads a minute: inside the default bucket of 30 | about 112 a minute: **raise `host_reads_per_minute.HOST`**, and see open question 9 |

- **Plan limits that apply: Workers Paid** (already needed for the verifier). A queue-consumer invocation of 10 polls uses about 20 subrequests and 40 D1 queries, far under Paid's 10,000 subrequests and 1,000 queries, and a poll takes milliseconds of CPU. The tick sends its batch with `sendBatch` (up to 100 messages a call): 2 to 3 calls a minute at 100,000 seeds. **Workers Free cannot carry this**: 10 ms of CPU and 50 subrequests per invocation, 100,000 requests and 100,000 D1 row writes a day, and a Queue allowance far below 23,000 polls a day.
- **Messages can be cut** by putting several seeds in one (`poll_seeds_per_message`, default 1) if the Queue's operations ever matter.
- **What binds first is not Cloudflare but the hosts**: 112 reads a minute against one git host from shared Cloudflare addresses may be throttled, which is why the floor is a target and poll lag is a reviewer's screen (8.3).
- **Mail:** the Paid plan includes 3,000 emails a month. At the default global ceiling of 300 ordinary notices a day (27.5) the worst case is about 9,000 a month, so about $2 of Email Service; in practice far fewer.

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
  speaks smart HTTP), `Human` (the one function of 11.1: fakes for pass, fail, expired), `Mailer` (Cloudflare Email Service behind it, 10.5), `IdentityProvider` (a fake and five adapters tested through the fake `fetch`, 10.2 and 10.8), `Clock`, `Random`, `TurnstileApi` (Cloudflare's published test keys, through a fake `fetch`).
  A test that reaches an unmocked outside address **fails**: stage 0 replaces `fetch` in every test file with a function that rejects, and Miniflare's `outboundService` answers 599 to anything that still gets out (the plugin has no `fetchMock` any more; it points to `msw` for mocking, which this project does not need).
- **Real git, no network:** the verifier and the poller are also tested against **real git servers on `127.0.0.1`**: a small Node server (`service/test/node/tools/githttp.ts`) wraps the installed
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
- **The transparency log is tested by pure functions and vectors first** (`src/log/`, section 24.11): the RFC 6962 and RFC 9162 vectors, an independent naive model, the rewritten-history test, a 1,000-entry log. No network, no Worker needed for those.
- **The mailer is a fake binding:** an object with a `send` method that records the message; `wrangler dev --local` simulates the real binding for a person who wants to look. **A test that sends a real mail is not allowed.**
- **Secrets and logs are scanned by tests** (rule S4 and S5 of section 25): `test/no-secrets.test.ts` fails on a private-key block, a `.p8`, a token-shaped string or a secret-looking assignment outside the committed test keys; and the whole suite's structured logs are captured and scanned for email addresses, tokens and codes.
- **A guard against doing the wrong thing:** `test/no-deploy.test.ts` fails if `package.json` has a script that deploys, publishes or uses `--remote`, if `wrangler.toml` holds an `account_id` or a
  real resource id, or if any source file contains a `.workers.dev` or `cloudflare.com` URL outside the list of documented ones (Turnstile's siteverify, the Access keys, the docs). **There is no `deploy`
  script in the repository until Davis adds one himself.**

## 20. The build plan

Each stage is **one agent task**, reviewed and merged alone, with the stage's tests green. Sizes are rough guesses of hand-written lines (TypeScript, tests counted separately; stage 10 is Tomato).

| Stage | Content | Size (lines) | Depends on | Risk |
| ---: | --- | --- | --- | --- |
| 0 | **Scaffold and harness:** `service/`, wrangler config with placeholder bindings, Vitest pool, the interfaces and fakes (`Clock`, `Random`, `Mailer`, `Human`, `TagSource`, `GitFetcher`), a router, `/healthz`, a **redacting logger**, the no-deploy and **no-secrets** guards, `API.md` from section 7 | 600 + 400 | none | low |
| 1 | **Schema and domain rules:** all migrations of section 5, triggers (no update of versions, append-only audit), the settings reader, pure rules (usernames and skeleton, seed names, tag grammar, semver, error codes) with test vectors shared with the client, **the log leaf format and `appendLog` (24.2), the notice rules and templates (27), the limits of section 29 (a length `CHECK` on every text column, count triggers, the read-only switch, the audit archive)** | 1,500 + 1,100 | 0 | low |
| 2 | **Git reader and verifier:** smart-HTTP v2 `ls-refs` and `fetch` clients, the v0 advertisement fallback, the strict pack reader with limits, tree rules, the seed hash v1, the manifest checks, the URL rules, **the page text, release notes, test dependencies and dependency rows of section 28** | 1,800 + 1,500 | 1 | **high** (hostile input) |
| 3 | **Tag poller and the rule engine:** the Cron tick, the Queue consumer, the tag rules of 4.4, backfill, the schedule, per-host politeness, retries and dead letters, **the daily floor and tiers, refresh on view (8.3, 8.4), the health counters and `unreachable` (27.2)** | 1,400 + 1,300 | 2 | medium |
| 4 | **Generator, signing and the read path:** deterministic tar and TOML, shards, the lease, the head and its SSH signature, `/index/` through the cache, **the transparency log (24): the tree, tiles, checkpoint and proof paths**, `tools/keygen`, `tools/mirror` (with the log copy), the interop test with the real client | 1,800 + 1,400 | 3 | medium (the format must match the client exactly; the log is self-contained in `src/log/`, pure core and vectors first, and the agent may split the stage into 4a and 4b) |
| 5 | **Accounts:** sign-up and sign-in by email link, sessions, CSRF, tokens, device login, the outbox and mailer, the lookalike and reserved rules in use, account deletion, **sign-in providers (10): the interface, the OpenID Connect base and five adapters, the linking rules, the Cloudflare Email Service adapter with bounce handling, the owner's safety notices (27)** | 2,400 + 1,800 | 1 | medium (the agent may do it as two merges: 5a email link, sessions, tokens, device login; 5b providers and mail) |
| 6 | **Passkeys and recovery:** WebAuthn registration and assertion, recovery codes, email change with the cancel window, recovery by a reviewer's decision (the data side; **it revokes every method, 10.4**), passkey notices | 900 + 650 | 5 | medium |
| 7 | **The write API and abuse controls:** the endpoints of section 7, the one human function with Turnstile and proof of work, rate limits, the cap and the verification requests (the data side), idempotency, **the yank's log leaf and notice, the seed-page API (28.6)** | 1,600 + 1,300 | 1, 3, 5 | **high** |
| 8 | **The reviewers' page:** Access validation, roles, every queue of section 14, the settings editor, the audit view, yank and the moved-tag decisions (**with their log leaves and notices**), the masked email with an audited reveal, poll-lag and health views | 1,900 + 1,000 | 3, 4, 7 | medium |
| 9 | **The website:** pages and forms for sign-up, sign-in, tokens, the device page, seed pages, the verification form, reports, the privacy notice and `POLICY.md` text; strict CSP, **the seed page with its sanitising Markdown renderer (28), the Sign-in methods page and provider buttons, notice preferences** | 1,900 + 900 | 5, 6, 7 | medium (the renderer takes hostile text) |
| 10 | **The author's commands in the client (Tomato, in this repository's compiler):** `login`, `logout`, `publish GIT_URL`, `refresh`, `yank`, `unyank`, `request-name`, `verify-request`, the **ask for an unseen version in `add`**, the proof-of-work solver and its measured difficulty, the one retry of a head and signature mismatch, **`tomato seed verify OWNER/NAME@VERSION` and the log checks of `registry update` (24.7), the `[unreachable]` warning, `info --online`**, tests against a local Worker | 2,000 + 1,200 | 7 (the API) | medium |
| 11 | **Operations:** the backup job and the encrypted dump, `tools/pull-backup`, the restore drill test, `wrangler deploy --dry-run` of the bundle (no account), the staging and launch runbooks (**section 26: mail, providers, secrets**), the log's restore rule | 900 + 700 | 4, 7 | low |
| 12 | **After launch, not scheduled:** a **fallback copy of each version in R2** in case a repository is deleted; the offline key and its statement (with a client change); a sandboxed checker (parse and compile, the `!name(` symbols) and the runner of design 18.4; a snapshot tar for mirrors; **optional uploading of code to the registry as a possible later, minor change** | separate designs | launch | medium |
| 13 | **Launch checklist (Davis, not an agent):** the Cloudflare account and resources, the domain and DNS, the mail domain and **Email Service onboarding**, the keys, **the sign-in providers' apps (section 26.3)**, the first deploy to staging, the restore rehearsal, legal reading, **the second human's review of the sign-in code (25.4) and the audit's report (25.3)**, the key in the client's release, the announcement | | 0 to 11 and 14 | |
| 14 | **Security audit (an independent agent; D171a):** an OWASP-style review of the whole service with attack tests in `service/test/audit/`, `service/docs/AUDIT.md`, and `service/docs/REVIEW-SIGNIN.md` for the second human (section 25.3). **Numbered last so that stages 0 to 13 keep the numbers used elsewhere; it runs after 0 to 11 and before 13** | tests + a report | 0 to 11 | medium (it will find things) |

**Order and parallel work:** 0 → 1 → {2, 5 in parallel} → 3 (after 2) → {4, 6, 7 in parallel; 7 needs 3 and 5} → {8, 9, 11} → 10 may start as soon as the API contract of stage 0 is stable and
run against a stub (the client work does not need the finished service), and finishes after stage 7. **Then 14 (the audit), then the fixes it asks for by another agent and its re-run, and only then may 13 (Davis's launch) begin.** About **18,000 lines of TypeScript and Tomato and 12,000 of tests** in all (the audit's attack tests are extra), a guess to be replaced after
stage 1.

**The first usable service** is stages 0 to 4 plus 5 and 7: tags are read, versions recorded, the index served and signed, accounts and listing work. Stages 8 and 9 make it operable by people;
the registry should not be opened to anyone but Davis before stage 8's queues exist, **nor before stage 14's audit and the second human's review (25.3, 25.4)**.

## 21. Build briefs

Each brief is written to be handed to a build agent as it stands. **Every brief starts with the common rules below.**

> **Changes since the briefs were first written (D170a to D176a, the same day), and who must re-read what.** The **common rules** gained the security rules S1 to S10 and a hand-back line, so **every stage agent re-reads them**. **Stage 0 had already been merged when they were added**, and **its brief gained three sentences** (a *redacting logger*, the `no-secrets` guard, and the secret names in `Env`) and **two acceptance items (7) and (8)**: these need a **small follow-up change to `service/`** by whoever picks it up next (the stage 1 agent, or a separate task), which re-reads that brief. Stages 1 to 11 were
> extended (the log leaf and notice rules in 1; the seed-page data in 2; the floor, refresh on view and health in 3; the transparency log in 4; providers, mail and notices in 5; revocation in 6; leaves, the seed API and limits in 7; masked emails and poll lag in 8; the seed page and its renderer in 9; `verify` and the log checks in 10; the runbook and the log restore in 11): **each of those agents reads the brief as it stands when the stage starts**. Stage 14 (the audit) is new.

### Common rules (part of every brief)

> You are building one stage of the seed registry service described in `docs/seed-registry-architecture.md` (read sections 1 to 9, 17 to 19 and 25 first, and the sections your stage names). The
> design it serves is `docs/package-registry-design.md`; the formats the client reads are in `docs/registry.md`; the decisions are D165a to D178a in `docs/decisions.md`.
>
> **Hard rules.** (1) **Do not deploy and do not create anything on Cloudflare or any network host**: no account, no resource, no domain, no DNS record, no secret, no `wrangler login`, no
> `wrangler deploy` except `--dry-run` where the brief says. Do not add a `deploy` script. (2) **No network in any test.** Dependencies are installed once; after that the tests run offline.
> (3) The code is in `service/` (TypeScript, strict); do not touch the compiler, `std/` or the release tooling except where the brief names it (stage 10). (4) **Everything that is a number is a setting**
> (section 17): add the setting with its default and read it through the settings reader; never hard-code a limit. (5) **Every outside call goes through an interface** with a fake (section 19). (6) No
> secret, key or token in the repository except the committed **test** keys, which are public and say so in their names. (7) Keep dependencies few, pinned and licence-checked; say why for each. (8) Write
> what you decided and what you could not verify in `service/NOTES.md` under your stage's name, and **re-read the Cloudflare page for any limit or price you rely on** and record what you found. (9) Do not
> run a release, do not push, do not change `VERSION`. (10) If the doc and the code disagree, fix the doc in the same change and say so. (11) If something here is unclear or looks wrong, **stop and ask**; do not guess a rule of the tag rule or the privacy table. (12) **Limits on everything (section 29, Davis):** every stored or queued thing has a **bounded size AND a bounded count**, enforced in code **and**, where D1 allows, by a `CHECK` on the column and a trigger on the row count; every limit is a setting with a default and a stable error code, listed in section 29; **a new table or a new text column without a documented limit fails the stage's test**. What the registry stores as **metadata** is limited tightly; **the code of a seed is never stored here and its size is not limited**.
>
> **Security rules (D171a, section 25; hard, and the audit stage tests every one).** (S1) **No password exists**; if one seems needed, stop and ask. (S2) **API tokens, session ids, CSRF values, email-link tokens and device codes are random 256-bit values, recovery codes at least 100 bits, and all are stored only as SHA-256 hashes; the raw value is shown once and never logged.** (S3) **A passkey stores only its public key; a provider login stores only the stable id and the verified email, never a provider token, name or profile.** (S4) **An email address is stored (mail needs it) but never appears in a log, the public index, an audit `detail`, a report or an error message; lookups use `email_hash`.** (S5) **Every secret (the Apple `.p8`, OAuth client secrets, the signing, HMAC and sealing keys, the mail and Turnstile keys) is a Worker secret: never in the repository, a setting, D1, R2 or a backup.** (S6) **HTTPS only with HSTS; `__Host-`, `Secure`, `HttpOnly`, `SameSite` cookies; CSRF on every state-changing route; a strict CSP with nonces and no `unsafe-inline`; no remote image, script or style in rendered user text.** (S7) **A rate limit on every write route, declared in the route table and tested.** (S8) **An append-only audit log of sign-ins, changes of method, reviewers' acts and settings.** (S9) **D1 backups are encrypted before they leave the Worker.** (S10) **Bound parameters only; constant-time comparison of secrets; randomness only through `Random`; no answer or timing that tells a stranger whether an address has an account.** A rule that seems to conflict with your brief is a reason to **stop and ask**.
>
> **Hand back:** the branch with the stage's code and tests, `npm test` output, the list of acceptance tests with pass/fail, `service/NOTES.md`, **for each of S1 to S10 that your stage touches, the file and the test that enforce it (one line each)**, and a short list of anything that needs Davis.

### Stage 0 brief: scaffold and harness

**Goal.** A project that builds, tests and runs locally, with every seam in place, so later stages only add code.
**Read.** Sections 3, 7 (for `API.md`), 17, 19, 25.
**Build.** `service/package.json` (scripts: `test`, `test:integration`, `test:interop`, `dev` with `--local`, `typecheck`, `lint`; **no deploy**), `tsconfig` (strict), `wrangler.toml` (bindings for D1 `DB`, R2 `INDEX` and `BACKUPS`, a Queue `JOBS`,
three Cron Triggers, `ENVIRONMENT`, no `account_id`, placeholder ids), the Vitest pool config, `src/index.ts` with `fetch`, `queue` and `scheduled` entry points that dispatch to modules, a small router, the interfaces and
their fakes (`Clock`, `Random`, `Mailer`, `Human`, `TagSource`, `GitFetcher`, `TurnstileApi`), a typed `Env`, a settings reader with the defaults of section 17 (stub table), structured logging with no personal data, **built as a redacting logger: it refuses (it throws in tests) a field named `email`, `token`, `code` or `secret`, and scrubs email-shaped and token-shaped strings out of messages, with tests (S4)**, `/healthz`; the typed `Env` also names the secrets of section 26.4 (names only, no values); `test/no-secrets.test.ts` (S5).
`API.md` is the contract of section 7 as a table of method, path, auth, request and response bodies and error codes; it is what stage 10 and stage 7 build against.
**Acceptance.** (1) `npm ci && npm test` passes offline on a machine with no network (run it with the network blocked and show how). (2) `npm run dev` serves `/healthz` locally. (3) `scheduled` and `queue` handlers are
called by tests with fakes and do nothing yet. (4) `test/no-deploy.test.ts` of section 19 passes, and fails when a deploy script is added (show it). (5) A test that reaches an unmocked address fails. (6) `API.md` has every row of section 7. (7) The redacting logger refuses an email field and scrubs an address and a token out of a message (show it). (8) `test/no-secrets.test.ts` fails when a private-key block, a `.p8` or a token-shaped string outside the committed test keys is added (show it).

### Stage 1 brief: schema and domain rules

**Goal.** The database and the pure rules, with no I/O besides D1.
**Read.** Sections 4, 5, 16, 17; `docs/package-registry-design.md` sections 1.2, 2; `docs/manifest.md` ("Usernames", the name rules E561, E580, E621).
**Build.** `service/migrations/0001_*.sql` and later **(the stage also adds the limits of section 29: a length `CHECK` on every text column, count triggers that read their limit from `settings`, the read-only switch, and `audit_archives`)** (every table and index of section 5; **triggers** that reject an UPDATE of the fact columns of `versions` and of `version_docs`, and any UPDATE or DELETE of `audit_log`, `log_entries` and `log_heads`); the settings reader against the `settings`
table; pure functions: username validation and **skeleton** (`0`→`o`, `1`→`l`, `rn`→`m`, `vv`→`w`, drop hyphens), reserved words (including `std/reserved.txt`, copied by a script with the check that it is in sync), seed-name rules (`-` as `_`, std names refused),
the **tag grammar** of 4.2 and version parsing and ordering (SemVer, `-pre.N`), the error code table, **the log's leaf builders and `appendLog` (24.2: pure; the tree is stage 4), and the notice rules `decideNotice()` with the template registry (27)**.
**Test vectors.** Generate JSON files from the repository's own Tomato code (`tomato seed check`'s name rules, `compiler/src/modnames.tom` and the username checks) into `service/test/vectors/`, with the script that makes them, and test the TypeScript against them in both directions (accepted and refused).
**Acceptance.** (1) Every migration applies to an empty D1 and to the previous schema. (2) An UPDATE of `versions.commit_oid`, `tree_oid`, `content_hash` or `version` fails (stage 2 adds `tree_oid` and the nullable `content_hash` by migration `0007`); so does any UPDATE or DELETE on `audit_log` and on `log_entries`. (3) A second `versions` row for the same `(seed_id, version)` fails.
(4) Username, skeleton, seed-name and tag-grammar vectors pass (at least 200 cases each, including `v1.2.0`, `1.2.0`, `v1.2.0-pre.3`, `v1.2.0-rc.1` (ignored), `v01.2.0`, `1.2`, `v1.2.0+b` (ignored)). (5) Settings: a default is used when a row is absent and a row beats it. (6) A test lists every setting of section 17 and fails if one is missing a default. (7) `appendLog` assigns indexes 0, 1, 2, ... with no gap, also when two batches are submitted together, and a rolled-back transaction leaves no entry; a leaf builder rejects a field with a space or a newline. (8) **No column can hold a token or a password** (a test over `sqlite_master`: no column named `token`, `access_token`, `refresh_token`, `id_token` or `password`, and none that can hold a file) (S2, S3). (9) `decideNotice()` is table-tested: a duplicate, a reminder after the gap, a digest over the account limit, a safety kind that no preference can turn off, a ceiling alarm. **(10) Limits (section 29):** every `TEXT` column has a length `CHECK` and every table has a documented count bound, and **a test fails if one does not**; every limit of section 29 is a setting with a default; a 26th seed of an unverified account, a 1,001st version of a seed, a 21st token and the other per-count limits are refused by their triggers with `limit:CODE`; while the read-only switch is on nothing that grows storage is inserted, and a yank still is. **(11)** The service's follow-ups to stage 0 are done: the settings of section 17, the `no-secrets` test and the logger's refusal of a denied field name.

### Stage 2 brief: git reader and verifier

**Goal.** From a repository URL and a tag, produce either a verified version record or a rejection with a stable reason, **within the limits, without executing anything**.
**Read.** Sections 4.3, 8.2, 9, 19; design sections 6 (the hash, the tree rules), 2, 11; git's protocol documents (`gitprotocol-v2`, `gitformat-pack`, `gitprotocol-http`) as the specification, not from memory.
**Build.** `src/git/url.ts` (the URL rules of 9.1), `src/git/http.ts` (smart HTTP with `Git-Protocol: version=2`, a size-capped streaming body, a wall-time cap, redirects re-checked), `src/git/lsrefs.ts` (v2 `ls-refs` with `ref-prefix refs/tags/` and `peel`; the v0/v1 advertisement parser as fallback), `src/git/pack.ts` (the strict reader of 9.2: object headers, zlib through `DecompressionStream` with a byte cap inside the loop, `OFS_DELTA`, `REF_DELTA`, delta depth cap, SHA-1 of every object), `src/git/tree.ts` (walk, the tree rules), `src/seed/hash.ts` (seed hash v1), `src/seed/manifest.ts` (the checks of 4.3 on a TOML 1.0 parse with a size cap), `src/seed/pagetext.ts` (**the seed page's data of 28.2**: the page text from `SEED.md` or else `README.md` by the setting `seed_page_file`, the size cap and the text check; the release notes from the annotated tag's message with a PGP block cut and address-shaped text replaced, or from the CHANGELOG section for the version; `[test-seeds]`, `targets` if the manifest has it, and the dependency rows), `src/verify.ts` (the job: `verify(seed, tag, tagOid)` → record or rejection code, **appending the `version` leaf in the same transaction as the version row**: stage 1's `appendLog`). The fetch **wants the tag's advertised object** (9.2).
**Large libraries (Davis, section 29 group B, D177a = option C of former question 43).** A seed's code is **never stored** by the registry and **its size is not limited**; only the metadata is. So the verifier **never downloads a whole repository unless it is small** (a Worker has a few tens of megabytes of memory and limited time): **stage A** is a protocol v2 `fetch` of the tag's advertised object with `deepen 1` and `filter blob:none` (the tag, the commit and every tree, no blob); the trees give the **tree oid of the seed's folder** (`COMMIT:SUBDIR`), **always recorded** (`git-sha1:HEX`, or `git-sha256:HEX` for a repository in that format: read `object-format` from the capabilities); **stage B** wants the few metadata blobs by id (`tomato.toml`, then the page text, then `CHANGELOG.md` only if needed), each in its own request; **stage C** (all the blobs, the content scans and **seed hash v1**) runs **only if the tree has at most `max_files` files**, and if it goes over a read cap or the host refuses it the version is **recorded with `content_hash` NULL**, never rejected. A host without `filter` falls back to a plain shallow fetch under the same caps, else `host_unsupported`. The caps of 9.2 and 17 are per-job read caps that protect the Worker; the one rejection they still give is `seed_too_large_to_verify` when stage A itself does not fit. **The client's seed hash v1 is not changed.** Schema: migration `0007_tree_oid.sql` and the `version` leaf of 24.2 carry the tree oid.
**Do not.** Parse or compile `.tom` files, spawn anything, follow a redirect to a non-public or non-https URL, send credentials, store a name, an email or a commit message.
**Acceptance (against `git http-backend` on 127.0.0.1 and in-memory fakes).** (1) A repository with a lightweight tag and one with an annotated tag both verify to the same record, and **the hash equals `tomato seed hash` of the same tree** (vectors made by the repository's tool and by an independent `sha256sum` loop). (2) `tomato.toml` naming another seed or version → the matching rejection code. (3) Rejections with the right codes: symlink, submodule, `..`, `.git`, case collision, binary or non-UTF-8 text file, a private-key block, a `[project]` table, a `git` or `path` dependency. (4) **Limits hold:** a bomb pack, a delta loop, a 10,000-deep delta chain, a 50 MB blob, a 100,000-tag list, a slow host: each stops at its cap in bounded time and memory (assert the peak memory or the byte counters). (5) URL rules: IP literal, `localhost`, port, user-info, `file:`, `ssh:`, redirect to `http:` or to `169.254.169.254`: all refused, and the production configuration refuses `http://127.0.0.1` (test mode only). (6) A host that refuses the wanted object → `host_unsupported`. (7) A mocked-network test proves **no request carries an `Authorization` or cookie header**. (8) Fuzz the pack reader with truncated and flipped-byte packs: it never throws an uncaught error and never loops. (9) **Seed-page data:** a tree with `SEED.md` and `README.md` uses `SEED.md`; with only `README.md`, that; a non-UTF-8 `SEED.md` falls back to `README.md`; a 1 MB page text is cut at the cap and says so; the notes come from an annotated tag's message (a PGP block cut, an address replaced by `[address removed]`, never the tagger's name or email) or else from the CHANGELOG section of that version; `[test-seeds]` and the dependency rows equal the manifest's; a seed in a `path` folder reads that folder's files, not the root's; none of this runs or parses a `.tom` file. (10) **Large and small (D177a):** a tree over `max_files` files and over the byte cap is recorded with a `tree_oid` and **no** `content_hash` and **its blobs are never downloaded** (assert the bytes the host or the fake served, and that no `want` of a blob outside the metadata files was made); a small tree has both, and its `content_hash` still equals `tomato seed hash`; a SHA-256 repository gets `git-sha256:` and its tree oid equals `git rev-parse HEAD^{tree}`; the tree oid of every case equals git's own; the `version` leaf carries the tree and `-` for the missing hash, in the same transaction as the row; a host without `filter` falls back or is `host_unsupported`; a tree whose trees alone exceed the caps is `seed_too_large_to_verify`.

### Stage 3 brief: tag poller and the rule engine

**Goal.** The schedule and every row of the table in 4.4, as tested behavior.
**Read.** Sections 4, 5, 8 (including 8.3 and 8.4), 17, 24.2 and 27.
**Build.** The `scheduled` tick (select due seeds, lease, send `poll` messages), the Queue consumer (`poll`, `verify`), the **rule engine** as a pure function from `(known tags, observed tags)` to a list of actions (tested on its own), the D1 batch that applies them, backfill, the interval formula of 8.3 with jitter from the `Random` interface, the per-host bucket, retries with backoff and a dead-letter queue, the housekeeping tick, `refresh` and `ask` as functions (the routes come in stage 7), **the daily floor, the hot, warm, cold and pending tiers and the spread (8.3), refresh on view (8.4: one trigger function with the lease, the per-seed gap, the per-IP and global limits and the shared host bucket, which the routes of stage 7 and the website call), the health counters and the state machine of 27.2 with the `host_incident` rule and its calls to the `Notifier` (an interface with a fake here, wired in stage 5)**, and `dirty` marking.
**Acceptance (every row is a test, with the real git server and with fakes).** (1) New tag → recorded once, verified, version row, seed `active`. (2) Same tag again → no write beyond `last_seen_at`. (3) **Moved tag** → the version's commit and hash unchanged, a `tag_events` `moved` row, the owner's notice queued. (4) **Deleted tag** → version still listed, `gone_at` set; **re-created at the same commit** → cleared. (5) Re-created annotated tag on the same commit → nothing. (6) `v1.2.0` and `1.2.0` at one commit → one version; at two commits → `conflict`. (7) Manifest mismatch → `rejected` with the code, and not retried. (8) Host error → `retry` with growing delays, then `host_unavailable`. (9) First listing with 200 tags and `backfill_max_versions` 50 → 50 verified, 150 `skipped_backfill`; an `ask` for one of the 150 verifies it. (10) Pre-release tags recorded with `is_pre`. (11) Schedule: with a fake clock, 1,000 seeds are polled, none twice in a lease, a quiet seed is polled once a day, a busy host is throttled, a failing host backs off. (12) A repeated message is harmless (idempotent). (13) A `tag_set_hash` that is unchanged costs one write. (14) **The floor:** with a fake clock over 30 days every listed seed is polled at least once in every 24 hours (within the jitter), hot seeds every 3 hours, a failing seed backs off but never beyond a day, and 10,000 seeds' first polls spread over the day (no minute has more than twice the average). (15) **View refresh:** a view of a fresh seed queues nothing; of a stale one, one poll; **100 concurrent views of one seed cause one poll** (the lease); a view of a pending, suspended or taken-down seed, or a `HEAD`, none; the per-seed gap grows with failures; the per-IP and global limits stop a flood (1,000 views from 10 addresses); an empty host bucket queues nothing; a view's poll moves `next_poll_at`; the page's answer never awaits the poll. (16) **Health:** the state machine of 27.2 on a fake clock: five failures do not warn, six failures over less than three days do not, the sixth over three days does and sends one notice; `unreachable` only after 30 days and 14 after the warning; a success clears everything and sends one "working again" only if a warning was sent; a `host_incident` counts for nobody; a view-triggered failure cannot warn before `health_warn_days`. (17) **Notices:** the same state is mailed once, a changed state again, a reminder after 30 days at most three times. (18) The `version` leaf is in the same transaction as the version row (a rolled-back recording leaves neither).

### Stage 4 brief: generator, signing, read path

**Goal.** The signed index, byte-compatible with the client, from D1.
**Read.** Sections 6, 12, **24**; `docs/registry.md` (the formats), `docs/package-registry-design.md` 9.3 and 9.4; `compiler/src/index.tom` and `regclient.tom` for what the client checks.
**Build.** The deterministic tree writer (TOML serializer with a fixed order; the files of `docs/registry.md`: `config.toml`, `policy.toml`, `owners/`, `seeds/`, `names.toml`, `yanks.toml`; the version's `tree` (git's tree oid, always) and `hash` (only when the registry computed it), the optional version fields `tag`, `tag_moved` and `log` (the index of the version's leaf), and the seed's optional `[unreachable]` table, which the client ignores), the shards and deterministic tar, the pieces and the head (`serial`, `generated`, `previous`, `[[piece]]`, `[log]`), the **SSHSIG signer** over the Worker's Ed25519, the lease and write order of section 6 (pieces, then head), `/index/*` through the Cache API, **the transparency log of section 24** (`src/log/`: the RFC 6962 tree, inclusion and consistency proofs and their verification, tiles and entry bundles, the checkpoint in the signed-note framing signed by the same key, the `[log]` table of the head, the proof paths, the rebuild from `log_entries`, the restore check of 24.10), `tools/keygen`, `tools/mirror` (which also copies the log, recomputes its root and refuses a head that does not extend the last, 24.9), and the interop test.
**Acceptance.** (1) **Determinism:** the same D1 fixture generates identical bytes twice and after a dump and restore. (2) `ssh-keygen -Y verify -n tomato-seeds-index-v1` accepts the head's signature with the test public key, and rejects a head with one byte changed. (3) **Interop:** `tomato seed registry add test FOLDER --key KEY`, `registry update`, `list`, `add dave/thing`, `install`, `verify` all succeed against the generated folder; a second serial updates. Client-side download reuse is a stage 10 check. Stage 4 checks stable piece hashes and mirror reuse. (4) A tree with an unknown field and an unknown file is accepted by the client. (5) A change to one owner rewrites one shard's piece, and the head lists the others unchanged. (6) The head is written last: a test that kills the generator after the pieces leaves the previous head valid. (7) `serial` never repeats or goes down, even with two generators started together (the lease). (8) `INDEX_SIGNING_KEY` is imported by one module only (a test). (9) Cache headers of 6.4; an `ETag` makes a repeated head request a 304. (10) The mirror tool, run against a local folder serving the index, makes one commit per serial in a scratch git repository. (11) **Every test of section 24.11** (items 1 to 8 and 10): the known-answer vectors, the independent model for sizes 0 to 130, domain separation, **a rewritten history is detected** (the consistency proof fails, the client's `registry update` refuses, `tools/mirror` refuses to commit), **an inclusion proof for every entry of a 1,000-entry log**, reproducible tiles, the note and the head agree, append in the same transaction, proof limits. (12) The `[log]` table and the optional fields are ignored by the client as it is now (the interop test of (3) still passes). (13) `INDEX_SIGNING_KEY` is imported by one module that holds both `signHead` and `signCheckpoint` (item 8). (14) `generate_min_gap_s`: a thousand changes in a minute make one serial.

### Stage 5 brief: accounts

**Goal.** Sign-up, sign-in, sessions, tokens and device login, with mail, without passkeys.
**Read.** Sections 7, 10 (all of 10.1 to 10.8), 16, 25, 26.3, 27; design 1.2, 1.3, 1.6.
**Build.** Sign-up and link sign-in (links 15 minutes, single use, stored hashed, the account created on the click), sessions (`__Host-` cookie, hashed, sliding), CSRF, tokens (`tsd_`, hashed, scopes, seed limits, expiry, revoke, a token cannot make a token), device login (the RFC 8628 shape, `slow_down`), the outbox and the mailer adapter (the provider's documented JSON; its network call mocked), `email_hash`, the disposable list, the lookalike rule applied at sign-up with the flag for reviewers, account deletion (tombstone), and the `Human` call sites (using the stage 0 fake); **and, for D170a, D173a and D174a: the `IdentityProvider` interface, the OpenID Connect base adapter, the adapters of GitLab, Google, Microsoft, Apple (its JWT client secret and `form_post` callback) and GitHub (OAuth 2.0), `FakeProvider`, the sealed state and pending cookies, `oauth_used`, the four outcomes of 10.3, the linking and unlinking rules of 10.4 (step-up, the last-method rule, notices), the domain-association route of 10.6, the provider settings; the `CloudflareEmailMailer` behind `Mailer` (10.5) with bounce handling; the `Notifier` and the safety notices of accounts (27); the keyed `email_hash` everywhere an address is looked up**.
**Acceptance.** (1) Full sign-up with the fake mailer: the link works once, expires, cannot be replayed, and the account exists only after the click. (2) A second account for `a+x@b` and `A@b` is refused. (3) A skeleton collision is refused; a one-edit name is created and flagged. (4) Sessions: slide, expire, revoke; a cookie without `__Host-` rules or a missing CSRF value is refused on every state-changing route (a table-driven test over all routes). (5) Tokens are shown once, stored hashed (a test reads the table and finds no usable token), scoped and seed-limited, and expire. (6) **Device login end to end** with a fake CLI loop: pending, `slow_down`, approve, token once, denied, expired. (7) A deleted account's username cannot be taken; its email is gone from every table (a test scans all text columns). (8) No endpoint reveals whether an address has an account (same answer and similar timing). (9) Mail is sent only from the outbox and only through the `Mailer`. (10) **Providers, all through fakes:** the table-driven walk of 10.8 (every combination of known identity, purpose, verified, relay, matching address, setting, session and step-up) gives the expected outcome. (11) Each adapter, against its fixtures, refuses a wrong `state`, a replayed callback, a wrong `nonce`, `aud` or `iss`, an expired token, `alg=none`, an HMAC algorithm and an unknown `kid`; Apple's secret is a JWT with the claims of 10.6 and a short life; GitHub's token is used for its two calls and dropped. (12) **No token is stored**: after every provider flow a scan of all tables finds none, the `provider_identities` row holds only the id and the verified email, and the test logs hold none. (13) **Never link on an unverified email**: an unverified, absent or relay address never links and never signs in to an existing account; Apple never links by email; Microsoft links by email only when its setting is on and the claim is verified. (14) A provider sign-up needs `requireHuman`, counts against the sign-up limits and the cap of 25 exactly as an email sign-up (one test per limit), and creates no account before a verified mailbox exists. (15) The last-method rule holds for every combination. (16) Apple: name and email arrive once and survive an abandoned form (sealed); a relay address is not stored. (17) A provider that is off, or on without its secret, has no route. (18) **Mail:** the Cloudflare adapter calls the fake binding with `to`, `from`, `subject`, `html` and `text` and nothing else; a hard bounce sets `bounced_at`; the outbox row's address and data are erased when sent; a log scan finds no address. (19) **Notices:** each safety notice of 27.4 is queued in the same transaction as its change; safety notices cannot be turned off and ordinary ones can; the digest and the ceilings of 27.5 hold.

### Stage 6 brief: passkeys and recovery

**Goal.** Passkey sign-in and the recovery paths.
**Read.** Section 10; design 1.3, 1.6; the WebAuthn Level 2 specification.
**Build.** Registration and assertion (challenge storage with expiry, origin and RP-ID checks, user-verification flag, sign counter handling, ES256 and EdDSA), the recovery codes (ten, hashed, one use), the email change with the 7-day cancel window and the notice to the old address, and the data side of a reviewer-started recovery (the 14-day delay, the notices, the pin change, **and the revocation of every passkey, provider identity, session and token when the pin changes, 10.4**), and the notices of passkey changes (27.4).
**Acceptance.** (1) Recorded registration and assertion fixtures verify; each of these is rejected: wrong origin, wrong RP ID, a replayed challenge, an expired challenge, a bad signature, a lower sign counter. (2) A recovery code works once. (3) An email change is pending, the old address is told, and cancelling works inside the window. (4) A reviewer-started recovery waits 14 days of the fake clock, notifies, and **changes the pin**; a recovery that does not change control does not. (6) A pin-changing recovery leaves no passkey, provider identity, session or token; a passkey added or removed sends its safety notice. (5) The library choice and its reasons are in `NOTES.md`.

### Stage 7 brief: write API and abuse controls

**Goal.** Every endpoint of section 7, with the human check, limits, the cap and verification requests.
**Read.** Sections 4, 7, 11, 16, 17.
**Build.** The routes of section 7 with `API.md` as the contract, `requireHuman` (the **one function**, with the Turnstile and proof-of-work schemes and the fakes), the proof-of-work challenge and its `pow_used` table, the rate limiters (edge rule configuration as documentation, exact counters in D1), the **cap** with the exact error of 11.5, the verification requests (data side, retention job), the idempotency keys, `ask` and `refresh` using the stage 3 functions, the owner's yank, source change with its rule, **the log leaves of yanks and their undoing (24.2), the owner's notices (27), the seed-page API of 28.6 with its refresh-on-view call into stage 3's function (8.4)**.
**Acceptance.** (1) **The cap:** an account with 25 seeds gets `package_cap_reached` with the message and URL; after a reviewer approves a verification (a test helper) it lists the 26th; `package_cap` changed in settings changes the behavior with no deploy. (2) Turnstile: pass, fail, expired, replayed, and `unavailable` fail closed for sign-up and listing (with Cloudflare's published test values through the fake `fetch`). (3) Proof of work: a solved challenge works once; an edited challenge, an expired one and a wrong purpose are refused; the solver in the test is the reference for stage 10. (4) **One function:** a test fails if any file other than `abuse/human.ts` imports a scheme. (5) Limits: each row of 11.4 is a test with the fake clock. (6) **`ask`:** an unseen version triggers one read; 100 simultaneous asks for one seed cause one read (the floor), and an unlisted seed or a malformed version triggers none. (7) **No endpoint accepts a version, commit or hash from the client** (a test over the request schemas). (8) A verification request accepts text and links only; **no file field, no blob column anywhere in the schema** (a test over `sqlite_master`). (9) Source change is refused unless every recorded version's tag is found at the new location with the same commit. (10) Every write has an `Idempotency-Key` test. (11) A yank appends a `yank` leaf and its undoing an `unyank`, in the same transaction, and queues the notice. (12) The seed API answers every fact of 28.1 from D1; a stale view queues one refresh through stage 3's function and never waits for it; **no write route lacks a rate limit** (the table-driven test of S7).

### Stage 8 brief: the reviewers' page

**Goal.** The page that lets a person run the registry.
**Read.** Sections 14, 15; design 9.8, 18.9.
**Build.** Access JWT validation (the team's keys through an interface; a fake issuer in tests), the role table, the CSRF-protected forms for every queue of section 14, the audit writer and viewer, the settings editor, the emergency yank and unyank, the moved-tag decisions (**keep first**, **yank**, **re-arm a rejected tag**), the verification decisions (with the ID warning), poll health (with **poll lag**, `warned` and `unreachable` seeds, and misconfigured providers), the masked email with an audited reveal, the log leaves of reviewers' yanks and takedowns, and the mail each action sends (27.4).
**Acceptance.** (1) A request without a valid Access token, with a token for another audience, or an expired one gets 403 on every `/admin` route (table-driven). (2) A reviewer cannot use admin routes. (3) Every action writes exactly one audit row with the actor, the reason and the target; a test shows that no action can edit or delete a version, a source or a tag's recorded commit. (4) **Keep the first** closes a moved-tag event and changes nothing public; **Yank** hides the version at the next serial and is public. (5) **Re-arm** works only on a `rejected` tag, never on a `recorded` one. (6) Approving a verification sets `verified_*` and lifts the cap; the evidence text is deleted after `evidence_retention_days` of the fake clock. (7) A setting edited on the page takes effect on the next request and is in the audit log with the old and new value. (8) The page shows no token, passkey or ID. (9) An email is shown masked; revealing it writes one audit row; no provider subject is shown. (10) A reviewer's yank appends a `yank` leaf and notifies the owner (a safety notice). (11) Poll lag lists the seeds overdue past `poll_overdue_s`, by host.

### Stage 9 brief: the website

**Goal.** The public pages and forms.
**Read.** Sections 7, 10, 11, 16; design 1, 17.
**Build.** Server-rendered pages for sign-up, sign-in, the passkey prompts, account, tokens, `/device`, seed pages (the repository, the account and its age, the tag states and reasons for the owner, `repository agrees` as in design 1.4), the list-seed form with Turnstile, the verification form, the report form, the short-name form, `/privacy`, `/policy` (from `docs/` text), a strict CSP with nonces (Turnstile's script origin allowed), no third-party scripts, accessible forms, **the seed page of section 28 (every row of 28.1; the page text of the version rendered by the strict Markdown renderer of 28.4; no remote image, script or style), the Sign-in methods page with the provider buttons (drawn only for providers that are on and configured), the notice preferences (safety kinds shown and fixed) and the banner for a bounced address (27.5)**.
**Acceptance.** (1) Every form has a CSRF token and a test that it is rejected without it. (2) The CSP header is present and has no `unsafe-inline`; a test fetches every page and checks it. (3) A link checker over the rendered pages finds no dead link. (4) The privacy page lists every row of section 16 (a test compares the table's names with the page). (5) The verification form has **no file input** and says in words that IDs are never uploaded. (6) Pages work without JavaScript except the passkey and Turnstile steps. (7) **The renderer:** an XSS corpus of at least 200 payloads and fuzzed Markdown come out inert; raw HTML is escaped; an image is never loaded (`img-src 'self'`, and no `<img>` comes from page text); a `javascript:` link is text; a 1 MB line and 10,000 nested lists are handled inside a time and memory budget. (8) `SEED.md` is used when present, else `README.md`, **per version**: a fixture with three versions and three texts shows each version's own. (9) The seed page shows no download count and no visitor data; a view of a stale listed seed makes one refresh and the page does not wait. (10) A provider's button is absent when it is off or has no secret. (11) The preferences page cannot turn off a safety notice.

### Stage 10 brief: the author's commands in the client

**Goal.** `tomato seed login`, `logout`, `publish GIT_URL`, `refresh`, `yank`, `unyank`, `request-name`, `verify-request`, and the unseen-version ask, in the compiler's own Tomato code.
**Read.** Sections 4.1, 7, 11.3; `docs/registry.md`; design 1.3, 10, 12; `compiler/src/regclient.tom`; `docs/testing.md`.
**Build.** The commands of design section 12 over `curl` through `sys.run` (as the client does), the credential file (`${TOMATO_HOME:-$HOME/.tomato}/credentials.toml`, mode 0600; `TOMATO_REGISTRY_TOKEN` wins), `login` (the device flow, `--token` from standard input), `publish GIT_URL` (name from the local `tomato.toml`; a dry run that runs the checks of design 11 and says what the registry will read; the proof-of-work step), `refresh`, the owner's `yank` and `unyank`, `request-name`, `verify-request` (and the cap message), and **`add NAME@VERSION` for a version the local index lacks: ask the registry (`/api/v1/ask`), wait for the status (a time limit), run `registry update`, retry once**; also **one retry of a head and signature mismatch** and reuse of unchanged index pieces (6.3). **`run`, `build`, `compile` and `test` still never use the network.** Measure the speed of the Tomato SHA-256 and recommend `pow.maxnumber`. **The tree oid (D177a):** the entry may carry `tree` (git's tree oid, always) and `hash` only when the registry computed it; the client keeps checking seed hash v1 when the entry has it, **may also check the tree oid with git** (`git rev-parse COMMIT:SUBDIR` in the repository it fetched into, which covers a committed `builds/` that seed hash v1 leaves out; not a tree rebuilt from the files it wrote), may print both pins in `info`, and a lock line for the tree oid is optional and a later minor change; nothing in the definition of seed hash v1 changes. Update `docs/registry.md`, `docs/manifest.md` and `docs/errors.md` and add new error ids with the usual `tests/errors` rules; **no change to the compiler's language**. **Also (D172a, D174a, D176a): `tomato seed verify OWNER/NAME@VERSION` and the log checks of `registry update` (24.7: the stored log head and proofs, consistency from the stored head, first fetch, no downgrade), the failure messages of 24.8 (E687 for the registry's, a new id for `verify`), the warning for `[unreachable]` in `add`, `info` and `outdated` (it hides nothing), and `info --online` (28.6). `tomato seed verify` already exists and re-hashes the store against the lock: with no argument it keeps that meaning; if the form with `OWNER/NAME@VERSION` cannot share the name cleanly, the agent stops and asks (the name is not promised). This stage does not add a `[seed] targets` key (open question 39).**
**Acceptance.** (1) With a Worker started locally (`wrangler dev --local` on 127.0.0.1) and the registry's address set to it, `login` completes the device flow with the test approval, and `publish` lists a seed from a local git repository served by the `git http-backend` wrapper. (2) The `ask` flow: `add dave/thing@1.2.0` for a tag the index lacks makes the registry record it, the client updates its index and adds it. (3) The cap message prints exactly the line of 11.5. (4) The credential file is created 0600, a token is never printed, logged or written to `tomato.toml`, `tomato.lock` or the index. (5) `yank` and `unyank` work and the next `registry update` shows them. (6) With no network and no registry, every command fails with one clear line and the existing suite (`tomato run dev/test.tom --fast`) stays green. (7) The proof of work solves in the measured time on the reference machine and the recommended number is in the notes. (8) **The log, against a local Worker:** `registry update` stores the log head and on the next update verifies the consistency proof; a registry whose log was rewritten (the test of 24.11.4) is refused with the message of 24.8 and the old copy keeps working; `tomato seed verify dave/thing@1.2.0` passes, fails against an edited index entry, says "not checked" offline with no stored proof (a distinct exit status), and passes offline once a proof is stored; a head with no `[log]` after one with a log is refused. (9) `add`, `install` and every build still do not touch the log or the network. (10) `[unreachable]` prints the warning and hides nothing.

### Stage 11 brief: operations

**Goal.** Backups, the restore drill and the runbooks. **Nothing is deployed.**
**Read.** Sections 6.7, 12, 13, 16, 18, 19, 24.10, 26; Cloudflare's pages for D1 export, Time Travel and R2 lifecycle (record what you find).
**Build.** The nightly backup job (NDJSON per table, paged, the excluded tables, encrypted to a public key, written to the backup bucket), `tools/pull-backup`, `tools/restore` (loads a dump into a fresh D1 and **sets the serial to at least the last published**), the restore drill test, the retention and pseudonymisation jobs of section 16, `wrangler deploy --dry-run --outdir` of the bundle (no account needed; show the output), the **staging runbook** and **launch checklist** (`service/docs/RUNBOOK.md`) written for Davis: what to create in Cloudflare and in what order, which secrets to set, DNS and mail records (**section 26: Email Service onboarding, each sign-in provider's app, the secrets and settings, the per-provider smoke tests**), the first deploy, smoke tests, what to watch, how to roll back, how to rotate the key, how to restore.
**Acceptance.** (1) **The drill:** dump, empty the database, restore into a fresh one, regenerate the index: **every piece hash and the head contents equal the first run**. (2) A dump is unreadable without the private key (a test decrypts with the right key and fails with another) and contains no row of the excluded tables. (3) The retention jobs delete or pseudonymise exactly what section 16 says on a fake clock. (4) The dry-run bundle builds with no network and no credentials. (5) The runbook lists every secret and binding used by the code (a test compares the list with `Env`) and every provider's setup steps (a test compares the providers in the code with the runbook's headings). (6) **The drill includes the log:** after a restore from an older dump the published root is reproduced from R2's entry bundles (24.10), and a dump that cannot reproduce it stops the restore. (7) The backup job copies the new page-text objects, and the dump contains no `outbox_mail` address or data.

### Stage 12 and 13

Stage 12 (after launch) and stage 13 (Davis's launch checklist) are not briefs (stage 14, the audit, has the brief below). Stage 12's items each need their own design note first: the R2 fallback copy (what is stored, by what hash, how a client may use it, who may see it), the offline key
and its client change, the sandboxed checker and runner, and the code-upload change (a minor change to the decisions: D165a says it is not in scope now).

### Stage 14 brief: the security audit (D171a)

**Goal.** An independent review of the whole service, with attack tests, **before anyone but Davis may use it**.
**You must be independent.** You wrote none of this code, you do not fix it quietly, and you do not mark a finding "accepted" (only Davis does, in writing). **Read.** Sections 9, 10, 24, 25, 26 and everything under `service/`.
**Do.** (1) Walk the checklist of 25.3 and, for each item, write the test that tries to break it, in `service/test/audit/`: an attack the service resists is a passing test; a **finding** is an attack that succeeds, and its test is kept failing until it is fixed. (2) Run the scans: secrets in the tree and in the history; the whole suite's logs for emails, tokens and codes; the schema for a column that could hold a token, a password or a file; the dependencies and their licences; every route for a CSRF check, a rate limit and a role check (a table, not a sample). (3) Write **`service/docs/AUDIT.md`**: scope, method, the findings (id, severity, place, how to reproduce it by test, a recommended fix, status) and **a list of what you did not check**. (4) Write **`service/docs/REVIEW-SIGNIN.md`** for the second human (25.4): the sign-in files in the order to read them, their size, and at least 15 concrete questions to ask of them. (5) After the fixes (a different agent), re-run everything and update the statuses.
**Do not.** Deploy, create anything on Cloudflare or any network host, use the network except the one dependency install, or relax a rule of 25.2.
**Acceptance.** (1) Every item of 25.3 has a line in AUDIT.md (*pass*, *fixed*, *accepted by Davis* or *open*) and a test or a reason. (2) These attacks at least have tests: replay of an email link, a device code, a proof-of-work solution and an OAuth `state`; a provider sign-in with an unverified or relay address into an existing account; link by email where it is off; session fixation; CSRF on every route; every SSRF address form of 25.3 against the production configuration; a pack bomb, a delta loop and a tar traversal; a tampered log, a rewritten history and a proof request that asks for unbounded work; the cap and the limits under concurrent requests; XSS payloads in a page text, a tag message and a manifest description; header and link injection in a mail template; an enumeration of addresses and usernames by answer and by timing. (3) The scans are clean or their findings are listed. (4) **No high or critical finding is open.** (5) A person who did not write the code can follow REVIEW-SIGNIN.md.

## 22. Open questions for Davis

These are listed, **not decided**. Each says what the designer recommends and what changes with the answer.

1. **Where does `service/` live?** A folder of this repository (shared fixtures and vectors, one review) or its own repository (separate releases, no npm in this repository). *Recommended: a folder; it can move without a code change.*
2. **Workers Paid from the first verified seed?** The Free plan's 10 ms of CPU cannot run the verifier (section 18); Paid has a $5 monthly base. *Recommended: Paid at launch.*
3. **Confirm the default numbers** of section 17: 25 seeds, backfill of 50, a poll every 6 hours rising to 7 days for quiet seeds, the limits of 11.4. All are settings and none is promised.
4. **Verification: how big is a verified cap, who may verify, and does it expire?** (`verified_cap` 500; Davis and named reviewers; no expiry proposed.) And whether a second person must approve.
5. **DECIDED (D173a): the mailer is Cloudflare Email Service** (in public beta; Davis accepts that), behind `Mailer`, with Resend or Amazon SES as the named fallback. Still open: apex or subdomain sending (question 35). Cloudflare sets up SPF, DKIM and DMARC at onboarding; Davis checks them.
6. **A power to take a seed pointer down** (section 15) for a legal demand or abuse that a yank does not answer: admin only, public, listing-only. It is the registry's one power over a named seed, and design 18.9.3 says reviewers have none. *Recommended: yes, admin only, with a public line and no detail.* If accepted it is also a `takedown` leaf of the transparency log (24.2).
7. **Is "verified" carried by the signed index** (a field in the owner's file and in `tomato seed info`)? **The seed page and the API show a verified badge (D176a)**; until this is answered the signed index says nothing.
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
25. **Which providers may link by a provider-verified email** (10.4). *Recommended: GitHub, GitLab and Google on; Microsoft off (its address claim is weak); Apple never (a possible relay address).* All are settings.
26. **Apple's private relay** (10.6): require a real address when a person signs up with Apple (as written), or also register the sending domain with Apple's relay so mail to relay addresses is delivered. *Recommended: require a real address.*
27. **May an account switch the email link off** (passkey- or provider-only)? The last-method rule (10.4) is built for it, but the switch is not. *Recommended: not at launch.*
28. **More providers later** (Discord and others are excluded now): one more is configuration plus a small adapter (10.2); a self-managed GitLab or any OpenID Connect issuer is configuration. Which, if any, and when?
29. **Who is the second human** who reads the sign-in code before launch (for example Ian or John), and **whether to pay for an outside review** after the agent's audit (25.3, 25.4).
30. **Which other events are leaves of the transparency log** (24.2): owner pin changes, short names, source moves, suspensions, tag-moved flags, `unreachable`. *Recommended: not now; the leaf format has room.*
31. **Witnesses** (24.9): whether to seek independent cosigners of the log's checkpoints, or only run mirrors. *Recommended: mirrors only at launch.*
32. **Proofs for a plain-file mirror, and when a client checks** (24.5, 24.7): should the client compute proofs from the tiles itself so a mirror of files only is verifiable, and should `add` and `update` check inclusion by default (a setting) or only `verify`? *Recommended: only `verify` and the consistency check of `registry update`; tiles later.*
33. **One key or two** (24.4): the index key also signs the log's checkpoint (as written, different framing), or a separate log key with its own rotation. *Recommended: one key.*
34. **The restore rule for the log** (24.10): the published log wins and a missing tail is re-created from R2 and the mirror. Confirm.
35. **Mail: send from the bare root domain (`tomatolang.com`) or a subdomain (`mail.tomatolang.com`)?** Both are supported by Email Service. *Recommended: a subdomain, so the root's reputation is protected, with the visible address `no-reply@tomatolang.com` if the service allows a From address that differs from the onboarded domain (to check at onboarding, 26.2).* Davis's preference.
36. **Notification defaults** (27): six failures over three days before a warning, `unreachable` after 30 days and 14 after the warning, a reminder every 30 days at most three times, 6 notices an hour per account and 300 a day in all. And whether an `unreachable` seed should stop counting against the cap. *Recommended: confirm the numbers; keep counting.*
37. **Poll schedule and refresh-on-view defaults** (8.3, 8.4): the 24-hour floor, tiers of 3 and 6 hours, a view refresh when older than 15 minutes with 20 polls an hour per IP and 30 a minute in all, a serial at most every 60 seconds. And whether the floor may be a target (poll lag) rather than a guarantee for a host that throttles.
38. **What a client does with `unreachable`** (27.2): a warning only (as written) or a refusal of a new `add`. *Recommended: a warning only.*
39. **`[seed] targets`** (28.4): a new, optional, **unstable** key naming `native`, `wasm` and `browser`. It needs the compiler's manifest reader to accept it (today an unknown key of `[seed]` is an error), so it is a language-side decision and **not made here**.
40. **Public functions and doc comments on the seed page** (28.5): a lexical scan in stage 12, off at launch. Wanted at launch?
41. **Download counts** (28): none now (privacy design); an opt-in count could come later. Wanted at all?
42. **The page-text file name** (28.1): `SEED.md` (proposed) or `SEEDPAGE.md`; a setting, not promised; and whether `tomato seed check` should say which file will be shown.

43. **DECIDED (D177a, Davis, 2026-11-29): option C.** A library can be large; only the registry's metadata must be small. The registry **always records git's tree oid** of the seed's folder at a version's commit (`COMMIT:SUBDIR`, the root tree for a seed at the root; the algorithm named: `git-sha1:` today, `git-sha256:` in a new repository), which hashes every file and is read from the commit with **no blob downloaded**, and records the client's **seed hash v1** (`content_hash`) **only when the tree is small enough to read** (`max_files` and the read caps, settings). A tree over them has a tree oid and no seed hash and is never rejected for its size. The metadata (manifest, page text, CHANGELOG) is fetched by a separate partial fetch (9.2). The options not taken: (A) seed hash v1 only, so a large seed has no pin the registry vouches for; (B) the tree oid only, which needs a client change before any seed is pinned and drops today's guarantee for small ones. **The client's seed hash v1 is not changed.** What is left for stage 10 and later, not built: the client checking the tree oid with git (`git rev-parse COMMIT:SUBDIR`), and an optional `tree` line in the lock.

## 23. Risks, stated plainly

| Risk | What reduces it | What is left |
| --- | --- | --- |
| **The verifier takes strangers' bytes** | https only, public hosts, no credentials, streaming caps, our own strict pack reader, no code run, hostile-input fixtures, fuzzing | a bug in the reader; the reason it is small and read in one sitting |
| **A git host throttles the Worker's shared addresses** | per-host bucket, backoff, `TagSource` interface, `refresh` | owners of seeds on a blocking host wait for a manual `refresh` or a poller elsewhere |
| **The signing key** | one module, a secret, rotation, the chain of heads, an independent mirror, **the transparency log (a rewrite shows)** | a compromised Worker signs a bad version for a new `add`; locks pin hashes (design 1.1) |
| **A tag moved or deleted by an author or an attacker** | the rule of section 4: first recorded wins, flagged, a yank is the only hide | an owner's mistake costs a new version number |
| **Registry up-time** | `run` and `build` never use it, the index is cached and mirrorable, the lock pins hashes | `add` of a new version waits for the registry |
| **Proof of work is cheap for an attacker** | it is one layer among five (11.3) | a determined attacker with many mailboxes; the cap and the reviewers' queues bound the harm |
| **First-come usernames** | design 1.2 and 1.8 | unchanged from the design |
| **The numbers are guesses** | everything is a setting; the first weeks' data decide | the defaults may be wrong at first |
| **Sign-in through a provider** (a provider account taken over, a weak verified-email claim, a mistake in the linking rules) | optional and off by default; link only from a signed-in account or by a verified email, never an unverified or relay one; Microsoft off for email linking; step-up; notices; the audit; a second human's review | a provider that wrongly calls an address verified |
| **Cloudflare Email Service is in beta** | behind `Mailer`, a fallback adapter (Resend or SES), bounce handling; passkeys and recovery codes do not depend on mail | unknown daily limits and deliverability until it is used |
| **The security rules are only as good as their tests** | a test for each rule, an independent audit stage, a second human's review | what none of the three finds |
| **The log is only as good as who watches it** | tiles anyone can copy, a git mirror that recomputes the root, clients that check consistency on every update | until a monitor exists, a rewrite is seen only by clients that kept an older head |
| **Mail volume and false alarms** (owner notices, refresh on view) | one notice per problem, limits, the host-incident rule, a days condition for warnings | a host that fails in a way that looks like the owner's fault |
| **Rendering a stranger's text** (the page text of a seed) | a strict renderer built from the parse tree, no raw HTML, no remote loads, a strict CSP, an XSS corpus | a bug in the renderer; the CSP is the second line |
| **Scope: the service is a large piece of work** | the stages of section 20, each tested alone, the first usable service is small (0 to 5 and 7) | about 30,000 lines of code and tests |

## 24. The transparency log (D172a)

**Why.** The signed head says "this is the index now"; it does not let anyone **prove something is in the registry**, nor catch a registry (or someone holding its signing key) that **rewrites history**: lists a malicious version for one asker, drops a version, or edits a past entry. Davis's decision: the
registry keeps an **append-only Merkle tree transparency log**, like Go's checksum database and Certificate Transparency. Every new version entry, and every yank and takedown event, is appended as a **leaf** when the verifier (or the yank) records it. The signed head carries the tree's **size and root hash**. The
registry serves a short **inclusion proof** for any entry and a **consistency proof** between any two heads, so **history cannot be rewritten without it showing**; clients verify what they install; **independent mirrors can watch**; and the git copy of the index (section 6.7) becomes a public copy of the log.
It **detects** a bad registry; it cannot prevent one (the lock's hashes still do the preventing: design 1.1).

**How to read this section.** It is written from RFC 6962, RFC 9162 and the C2SP specifications `tlog-tiles`, `tlog-checkpoint` and `signed-note` **as I know them**. The agent of stage 4 reads those texts and records every difference in `NOTES.md`; **where this section and a specification disagree about bytes, the specification
wins and this section is fixed in the same change.** Everything in 24.4 to 24.9 is **detail, not promised** (24.12).

### 24.1 The hash construction (RFC 6962, unchanged)

I chose **no variation**: the construction of RFC 6962 section 2.1 with **SHA-256**, because every transparency-log tool already speaks it, known-answer vectors exist, and the domain separation is what stops a leaf being passed off as an inner node.

- **Leaf hash:** `SHA-256(0x00 || leaf)`. **Node hash:** `SHA-256(0x01 || left || right)`. The **empty tree's** root is `SHA-256("")` = `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`; the tree of one empty leaf has the root `SHA-256(0x00)` = `6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d`.
- **Shape:** for `n` leaves, split at the largest power of two **strictly less than** `n`; the left part is a perfect tree. Entries are numbered from **0**.
- **Proofs:** an **inclusion proof** is the audit path of RFC 6962 section 2.1.1 (at most `ceil(log2 n)` hashes: 20 hashes, 640 bytes, for a million entries); a **consistency proof** is the one of section 2.1.2. The **verification algorithms** are written independently from RFC 9162 sections 2.1.3.2 and 2.1.4.2 (same hashes).
- **No hash agility.** A different algorithm would be a **new log** with a new origin, not a change to this one.

### 24.2 What is a leaf

A leaf is **one line of UTF-8 text ending in `\n`**, hashed as a whole. Fields are separated by one space and contain no space or newline. The first field is the **leaf format** (`v1`), so a later format can be added; **a reader that does not know a format still counts and hashes the leaf** and ignores its meaning.

```
v1 version dave/thing 1.2.0 9f2c1d...(40 hex) git-sha1:7e3a...(40 hex) sha256:ab12...(64 hex) 2026-12-01T10:15:00Z
v1 version dave/big 3.0.0 41aa90...(40 hex) git-sha1:c0de...(40 hex) - 2026-12-01T11:00:00Z
v1 yank dave/thing 1.1.0 security reviewer 2026-12-07T08:00:00Z
v1 unyank dave/thing 1.1.0 owner 2026-12-08T09:30:00Z
v1 takedown dave/thing legal 2026-12-09T12:00:00Z
```

| Kind | Fields after the kind | Appended when |
| --- | --- | --- |
| `version` | seed (`owner/name`), version, commit (40 or 64 hex), **tree** (git's tree oid of the seed's folder, `COMMIT:SUBDIR`, always: `git-sha1:` and 40 hex or `git-sha256:` and 64 hex), **hash** (`sha256:` and 64 hex, or `-` when the registry did not compute seed hash v1 because the tree was too large to read), listed time | the verifier records the version (section 9.4), **in the same transaction** as the `versions` row |
| `yank` | seed, version, kind (`bug`, `security`, `malware`), by (`owner` or `reviewer`), time | an owner's or a reviewer's yank is made |
| `unyank` | seed, version, by, time | a yank is undone |
| `takedown` | seed, kind (`legal`, `abuse`), time | **only if** the takedown power is accepted (open question 6) |

- The `version` leaf holds exactly what a client needs to rebuild it from the index: the seed's file name, the entry's `version`, `commit`, `tree`, `hash` (or its absence) and `listed` (the service's clock, the same value as the entry's `listed`). A client can therefore **recompute the leaf itself** and does not trust a leaf the registry hands it.
- **A leaf never holds a name, an email, a reason or any free text.** The log is permanent and cannot be edited; it holds only what the signed index already makes public (usernames, seed names, versions, commits, hashes, kinds). Free text of a yank stays in the index's `reason` and in D1. (What cannot be erased is said in section 16.)
- **Order is the order of D1's `log_entries.idx`**, assigned in the transaction that records the event. Which other events deserve a leaf (owner pin changes, short names, source moves, suspensions) is open question 30; the leaf format has room.

### 24.3 Where the tree is stored, and why

**D1 holds the leaves (the source of truth); R2 holds the tree as static, immutable tiles, in the C2SP `tlog-tiles` layout.** I chose tiles in R2, and not rows in D1 and not Go's checksum database layout, for these reasons:

- **Tiles are static files, so everything is cacheable for ever** (`public, max-age=31536000, immutable` for a full tile) and a **mirror or monitor copies files** instead of calling the Worker; D1 is never read to serve a proof. The answer to a flood is the cache, as for the pieces.
- **A D1 table of tree nodes** would hold about twice as many rows as entries, each a billed write, and could not be mirrored by copying.
- **Go's sumdb tile paths** (`/tile/H/L/K`) are the older layout of the same idea with no entry bundles. `tlog-tiles` is the newer written specification with a fixed tile height of 8 (256 hashes, 8 KiB), **entry bundles** (the leaves themselves, so a mirror can rebuild and check everything) and tools written for it. The hashing is identical.
- **The tree in R2 is a cache of D1's leaves**, like the pieces: it can be rebuilt byte for byte from `log_entries` (a test), so losing R2 loses nothing.

**Layout under the index URL** (`log/` beside `head.toml`): `log/checkpoint`; `log/tile/L/N` (the hashes of level `L`, tile `N`, 32 bytes each; canonical decimal `L` from 0 to 63 in C2SP (the Worker's safe-integer tree sizes use 0 through 6); `N` written as three-digit groups with an `x` before all but the last, for example `x001/x234/067` for tile 1,234,067); `log/tile/entries/N` (the **entry bundle**: up to 256 leaves, each with a
two-byte big-endian length in front); and for a tile that is not yet full the same path with `.p/W` (the width, 1 to 255). **A full tile and a partial tile of each width are written once and never overwritten or deleted.** Tiles are written before the checkpoint that needs them (24.4).

### 24.4 The signed head of the log: the checkpoint, and the `[log]` table

Two forms of one fact, written by the generator in one step from the same `(size, root)`:

1. **The checkpoint** `log/checkpoint`, a **C2SP signed note** (`tlog-checkpoint`): three lines of body, a blank line, then the signature lines.

   ```
   seeds.tomatolang.com/log
   1042
   q2yPzQ...base64 of the 32-byte root=

   — seeds.tomatolang.com/log Az3grl...base64 of (4-byte key hash || 64-byte Ed25519 signature)
   ```

   The first line is the **origin** (the log's unique name; it is written once at launch and **is not a setting afterwards**: a new origin is a new log); the second the **size**; the third the **root**. The signature covers the three body lines. **The same Ed25519 key that signs the head (section 12) signs the note**: the two signatures use different framing (`SSHSIG` with a namespace, and a signed note),
   so one cannot be taken for the other. A separate log key is open question 33.
2. **The `[log]` table in `head.toml`**, covered by the head's one SSH signature (so the head's signature still covers every byte):

   ```toml
   [log]
   origin = "seeds.tomatolang.com/log"
   size = 1042
   root = "ab12...64hex"
   ```

**Why two.** **The client's trust path is unchanged**: its only signature tool is `ssh-keygen -Y verify`, which cannot check a bare Ed25519 note signature, so the client reads the log's size and root from the **signed head**. The **checkpoint** is the standard form that **monitors, mirrors and any tlog tool** read. A test asserts they agree
and that the note verifies with an **independent** Ed25519 check (Node's `crypto`, not the Worker's code path). Older clients ignore `[log]` (unknown fields are ignored, section 2). The head's `previous` chain stays: it is a cheap tamper check for anyone with only two heads.

**Order of writes** (section 6.3, extended): new tiles and entry bundles, then the pieces, then `log/checkpoint`, then `head.toml` **last**: a client never sees a head whose log is missing, and a checkpoint a little ahead of the head is harmless. **The log's size in a head is the number of leaves D1 held when the generator read them**; entries that arrive later wait for the next serial (the status
call says `log_pending` until then; 20 seconds by default).

### 24.5 What the registry serves

All under the index URL (so under any host that serves the index), **all derived from the tiles, with D1 used only for the quota on valid proof cache misses**:

| Request | Answer |
| --- | --- |
| `log/checkpoint`, `log/tile/...` | the files above |
| `log/proof/inclusion/SIZE/INDEX` | the **inclusion proof** of leaf `INDEX` in the tree of size `SIZE`: a small TOML (`format = 1`, `kind`, `size`, `index`, `path = ["hex", ...]`) |
| `log/proof/consistency/OLD/NEW` | the **consistency proof** from size `OLD` to size `NEW`, in the same shape |

A proof for a given `(SIZE, INDEX)` or `(OLD, NEW)` **never changes**, so it is cached as immutable. A request outside the latest published size, or with `INDEX >= SIZE` or `OLD > NEW`, is a 404 with a code; the per-IP limit counts valid misses (11.4). A proof reads at most `log_proof_max_tiles` distinct R2 tiles.
**The proof format, the paths and the checks are not promised** (24.12). A plain-file mirror that cannot run the Worker's code serves only the tiles; a client that wants proofs from such a mirror would compute them from the tiles itself (open question 32).

### 24.6 Key rotation

The log's origin and tree **do not change when a key changes**; only who signs. **During a rotation window the checkpoint carries two signature lines, one by each key** (a signed note may have several), so a monitor that knows either key accepts it, which is simpler than the head's single `head.toml.sig`. The head keeps its rotation steps of section 12 (a client that lists both keys accepts either). The Worker holds the next key as `INDEX_SIGNING_KEY_NEXT`
only during the window. A compromised key can be used to **append** (a malicious version), never to rewrite the past undetected: any monitor or client that kept an earlier checkpoint will fail the consistency check against a rewritten tree (24.7).

### 24.7 What a client verifies, and when it may skip

A client keeps, for each registry, the **last log head it accepted** (`seeds/index/NAME/log-head`: size, root, serial) and the **proofs it fetched** (`log-proofs/`). Nothing below runs in `run`, `build`, `compile` or `test` (D117a), nor in `add` or `install`, which still read only the local copy and the lock.

| Command | What it checks | It may skip, with one line saying so, when |
| --- | --- | --- |
| `tomato seed registry update` (built; extended in stage 10) | after the head's signature and serial (as now): the head has a `[log]` table if an earlier one had; the new size is **not smaller** than the stored size; **the same size has the same root**; for a larger size, the **consistency proof** from the stored head to this one verifies; only then the local copy and the stored log head are replaced | the **first fetch** of a registry (nothing stored: it stores this head, "log: first seen"); a registry whose heads **never** had a `[log]` ("log: none"). Never when an earlier head had a log and this one has none |
| `tomato seed verify OWNER/NAME@VERSION` (new form; stage 10) | rebuilds the `version` leaf from the local index entry, gets the **inclusion proof** for its position in the stored log head's tree (from the stored proofs, else from the registry) and verifies it against the stored root | **offline**, with a stored proof: it checks that proof, with no network. **Offline with none**: it says "not checked" and exits with a status that means "could not check", **never as if it passed**. A version with no `log` position in the index (listed before the log began) is reported as "not in the log" |
| `tomato seed add`, `update`, `install` | unchanged (they never touch the log); whether they should also verify inclusion by default is open question 32 | |

The head's signature remains what makes a head trusted; the log makes a signed head **accountable**.

### 24.8 Failure messages

Plain, one idea each, naming the registry and the numbers; the exit status is the usual 1 and nothing is changed on disk (the old copy keeps working). Registry failures use E687 ("does not verify") with these lines; the failure of `verify` has its own id that the stage allocates.

- `registry NAME: the log does not continue the one this computer saw: it was at size 1040 (root ab12...), the new head says size 1042, and the registry's consistency proof does not check out. History may have been rewritten. Nothing was changed. See docs/registry.md.`
- `registry NAME: the log got smaller: this computer saw size 1042, the head says 1040.`
- `registry NAME: two different logs of size 1042 (roots ab12... and cd34...). The registry shows different histories to different people.`
- `registry NAME: the head has no log, but earlier heads of this registry had one.`
- `registry NAME: the head's log is for another log (origin X, this computer saw Y).`
- `OWNER/NAME 1.2.0 is NOT in the registry's log: the proof does not lead to the root (size 1042, root ab12...). The index entry may never have been logged, or the index was changed.`
- `OWNER/NAME 1.2.0 has no place in the log (it was listed before the log began, or the registry does not log it).`
- `OWNER/NAME 1.2.0: not checked: no stored proof and no network (use: tomato seed verify OWNER/NAME@1.2.0 while online).`

To accept a registry that **announces a new log** on purpose, the user removes and adds the registry again; that forgets what this computer saw (an explicit command is the stage's choice). `registry update --allow-older` skips only the serial check: the log check still runs, so a restore that lost log entries is caught, not hidden.

### 24.9 Mirrors, monitors, and the git copy

- **Monitors** (anyone) read `log/checkpoint` and the tiles, check each new checkpoint is consistent with the one before, and read the entry bundles to see every version, yank and takedown. Nothing needs the registry's cooperation beyond serving files.
- **The git repository of section 6.7 is a public copy of the log.** `service/tools/mirror` also writes `log/checkpoint` and **`log/entries.txt`, the leaves in order, one a line**, **recomputes the root from the lines itself**, requires that the new `entries.txt` is the old one **with lines appended and nothing else changed**, requires the checkpoint's note signature to verify against the
  registry's key, and **refuses to make a commit if any check fails** (it exits non-zero and says which). Because the file only grows, `git log -p` shows exactly which version or yank entered at which serial.
- **Witnesses** (independent parties that cosign checkpoints) are a later possibility the note format already allows; none is part of the launch (open question 31).

### 24.10 After a restore

D1 can be restored to an older state than what was published (section 13). **The published log wins**: the restore tool refuses to let the generator run until D1's `log_entries` hash to the **published** root for the published size. Any missing tail rows are **re-created from the R2 entry bundles** (and, failing that, from the git mirror's `entries.txt`), and each such `version` leaf is checked
against the tag it names (the verifier re-reads the commit: its hash must equal the leaf's, otherwise the seed is flagged for a reviewer). A restore that cannot reproduce the published root stops and says so. This is part of the restore drill (stage 11).

### 24.11 Acceptance tests (the brief of stage 4 and the briefs of stages 10 and 11 carry them)

1. **Known-answer vectors.** The two values of 24.1; and the **RFC 6962 / Certificate Transparency test vectors** (the eight-leaf tree used by the CT reference implementations and `transparency-dev/merkle`: its roots and its inclusion and consistency proofs), copied into `service/test/vectors/` **with their source and the date they were fetched** (one networked step, with `npm ci`; the tests then run offline).
2. **An independent model.** A deliberately naive recursive implementation written straight from RFC 6962 section 2.1 in the test code agrees with the real one for **every size from 0 to 130, every leaf's inclusion proof, and every `(old, new)` consistency proof**; proofs with a flipped hash, a dropped or added hash, a wrong size or a wrong index **fail** to verify.
3. **Domain separation.** A leaf whose bytes are `0x01 || h1 || h2` does not produce the hash of an inner node.
4. **A rewritten history is detected.** A log of 100 entries is published (checkpoint A). Then (a) one past leaf is changed in D1 with the triggers dropped by the test and the log constructed as a separate signed size-120 history (the ordinary generator refuses to overwrite the established prefix); (b) a fork: two different leaves at the same index; (c) a shorter log. In each case the **consistency proof from A fails** or cannot be made, the **client's `registry update` refuses** (E687 with the message of 24.8), and **`tools/mirror` refuses to commit**.
5. **An inclusion proof for every entry in a 1,000-entry log**, fetched through the Worker and verified against the signed head and signed-note checkpoint (stage 4). The CLI proof verifier is covered in stage 10.
6. **The tree is reproducible.** Rebuilding every tile from `log_entries` gives the same bytes; a full tile replaces its partial ones without any being rewritten; the same fixture gives the same checkpoint after a dump and restore (24.10).
7. **The note and the head agree.** The checkpoint's size and root equal `head.toml`'s `[log]`; the note verifies with an independent Ed25519 check; the head's SSH signature verifies with `ssh-keygen`.
8. **Append in the same transaction.** A `version` leaf is appended exactly once, in the transaction that records the version; a rolled-back recording leaves neither a version nor a leaf; a yank appends a `yank` leaf and its undoing an `unyank`; `log_entries` rejects UPDATE and DELETE (stage 1).
9. **Client end to end** (stage 10): `tomato seed verify dave/thing@1.2.0` passes against a local Worker, fails against a copy whose index entry was edited, says "not checked" offline with no stored proof, and passes offline once a proof is stored.
10. **Limits.** A proof request outside the published size, with a bad index or `OLD > NEW`, answers a 404 with a code and reads no more than a few tiles.

### 24.12 What is promised, and what is not (D169a)

**Promised in 1.x (short):** the log is **append-only**: an entry that was logged is never removed or changed, and each head's log is consistent with the one before.
**Not promised: the exact proof format**, the proof and tile paths, the entry bundle layout, the leaf's fields and its format number, the checkpoint's extension lines, the `[log]` table's field names, the set of leaf kinds, when a client checks, and which commands check. A client that cannot read a newer proof **says so and skips**; it does not fail a build. **Freeze less than more.**

## 25. Security rules and the audit (D171a)

These are **hard rules**: they are in the common rules of every build brief (section 21), each is enforced by a test, and a final **audit stage** (stage 14) has an independent agent try to break them. A rule that a stage cannot meet is a reason to **stop and ask**, not to relax it.

### 25.1 What is stored, and in what form

| Value | How it is stored | Notes |
| --- | --- | --- |
| **Passwords** | **none exist**, anywhere | If one is ever added (a new decision and a new audit): **Argon2id**, a per-user salt, and a pepper held as a Worker secret; Workers' CPU limit makes that a real design question, not a default |
| **API tokens** (`tsd_` and 32 random bytes) | **only the SHA-256 hash** (`api_tokens.token_hash`); the raw value is **shown once**; the list shows a short prefix | 256 random bits, so a plain SHA-256 is enough (no salt or stretching needed) |
| **Session ids** and their CSRF values | **only SHA-256 hashes**; the cookie holds the raw id | random, 256 bits |
| **Email-link tokens** | **only the hash** (`login_links.token_hash`); 15 minutes, single use | the raw token exists in the mail only (the outbox row is sealed and erased when sent) |
| **Device-login codes** | the long `device_code` (256 random bits): **only its hash**. The short `user_code` (8 characters, typed by a person, 10 minutes, a few attempts per code) is stored **only as a hash** too | **the one named exception to "256 bits"**: it is short because a person types it; its defences are its life, its attempt limit and that it grants nothing without a signed-in approval |
| **Recovery codes** | **only hashes**; ten, **at least 100 random bits each** (typed by a person, so not 256), shown once | |
| **Passkeys** | **only the public key**, the credential id, the counter and the transports | the private key never leaves the person's device |
| **Provider logins** | **only the stable user id and the verified email** (10.1) | never a token, a name or a profile |
| **Email addresses** | **stored in clear** (mail cannot be sent otherwise) in `accounts`, and until sent in the sealed outbox; **a keyed hash** (`email_hash`: HMAC-SHA-256 under `EMAIL_HMAC_KEY`) is what **every lookup** uses | an address **never appears in a log, the public index, an audit `detail`, a report, or an error message** (tests scan for it) |
| **IP addresses** | only a keyed HMAC that rotates (section 16) | |
| **Secrets** (Apple `.p8`, OAuth client secrets, the signing keys, the HMAC and sealing keys, the mail and Turnstile keys) | **Worker secrets only**; never in the repository, a setting, D1, R2, a log or a backup | the committed **test** keys are public, say so in their names, and are a different set |

### 25.2 The hard rules

1. **No password exists** (25.1). 2. **Hashes at rest** for every random credential in the table. 3. **A passkey stores only a public key**; **a provider login stores only the stable id and the verified email**. 4. **An email is stored but never logged, never in the public index, never in an error message**; lookups use the keyed hash.
5. **Every secret is a Worker secret** and is never in the repository (a scan test fails the build on a private-key block, a `.p8`, a token-shaped string or a secret-looking assignment outside the committed test keys, in the tree and in the history of the stage's branch).
6. **HTTPS only**: the Worker answers plain HTTP with nothing but a redirect, and every response carries **HSTS** (`max-age` of a year, `includeSubDomains`; `preload` only if Davis decides). 7. **Cookies** are `__Host-` prefixed, `Secure`, `HttpOnly`, and `SameSite=Lax` (the single reasoned exception is Apple's callback cookie, 10.3).
8. **CSRF protection** on every state-changing route: a token tied to the session, checked in a table-driven test over **every** route; the provider callbacks' sealed `state` is the only other defence.
9. **A strict Content-Security-Policy** with nonces and no `unsafe-inline` or `unsafe-eval`, `default-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`, `object-src 'none'`, with Turnstile's origin the only third party; also `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` on every account page and API answer.
10. **A rate limit on every write**: each route that changes state declares its limit in the route table, and a test fails if a route has none (11.4).
11. **An append-only audit log** (triggers reject UPDATE and DELETE) of every sign-in, every change of method (passkey, provider, token, email), every reviewer's act and every setting change; it holds **no email, token or code** in `detail`.
12. **D1 backups are encrypted** before they leave the Worker, to a key Davis keeps off the service (section 13).
13. **Every query uses bound parameters** (a lint-style test greps for string-built SQL), **every comparison of a secret or a hash is constant time**, **all randomness comes from `crypto.getRandomValues`** through the `Random` interface, and **no error message or timing tells a stranger whether an address or a username has an account** (where a username is public by design, it may).
14. **The service runs nothing it is given** (9.3) and **fetches only what 9.1 allows**: the SSRF rules belong to the audit as well as to stage 2.

### 25.3 The audit stage (stage 14, the last agent task)

**What it is.** After stages 0 to 11 are merged and **before** Davis's launch checklist (stage 13) may start, **an independent agent**, which wrote none of the code and which should run on a different model from the builders where one is available, **reviews the whole service against OWASP-style checks and tries to break it with tests**.
It reports; it does not quietly fix: **fixes are a separate change** by another agent, and the auditor re-runs its tests afterwards. The auditor's attack tests are **kept** in `service/test/audit/` as regression tests.

**The checks** (each becomes a line of `service/docs/AUDIT.md` with *pass*, *fixed* or *accepted by Davis*, and a test where one is possible): **authentication** (every sign-in path including each provider: state, nonce, PKCE, redirect URI, account linking, Apple's once-only data; link and device-code replay, enumeration, timing); **session management** (fixation, expiry, revocation, CSRF);
**access control** (every route against every role, scope and seed limit: tokens cannot make tokens, a token cannot act for another account, a reviewer cannot do an admin's act, Access JWT validation); **injection** (SQL, HTML, header, TOML and tar-path injection; the CSP in the real pages); **SSRF in the git fetcher** (decimal, octal and IPv6 address forms, IDN and `localhost.` tricks, DNS names that point at private addresses,
redirects, user-info, ports, the production configuration refusing test mode); **tar and git-pack handling** (bombs, delta loops and chains, path traversal, links, case collisions, a pack that lies about its size, truncated and flipped-byte input); **business-logic races** (the seed cap and the rate limits under concurrent requests, a one-time link, a device code or a PoW solution used twice, idempotency keys);
**cryptography** (randomness source, constant-time compares, JWT and ID-token validation, the SSH and note signatures, the log's proofs); **the transparency log** (a rewritten history is caught, proof endpoints cannot be made to do unbounded work); **data at rest and in logs** (the whole test run's logs and every table are scanned for emails, tokens and codes); **secrets** (the repository and its history, the bundle); **dependencies** (the lockfile, each package's
licence and need); **configuration** (headers, cookies, the no-deploy guard, the list of secrets against the runbook); **denial of service** (the Worker's CPU and subrequest limits against hostile input).

**Hand-back:** `service/docs/AUDIT.md` (findings by severity with a reproducing test for each, status, and what was not checked), the attack tests, and **`service/docs/REVIEW-SIGNIN.md`**: a guide for a human reviewer (below) listing the sign-in files, their size, the order to read them and the questions to ask.
**The stage closes** only when every high or critical finding is fixed and re-tested and Davis has read and accepted the rest in writing.

### 25.4 A second human reviews the sign-in code before launch

**Before the registry is opened to anyone but Davis, a second human (for example Ian or John; Davis chooses and asks) reads the sign-in code**: email link, passkeys, the providers, sessions, tokens, device login, account linking and recovery (about the files `REVIEW-SIGNIN.md` lists), and writes down what they found. It is a launch-checklist item (stage 13) and a **gate**, not an agent's task:
an agent's audit is not a substitute for a person who can be asked "would you sign in with this?". Whether to pay for an outside review afterwards is open question 29.

## 26. Operations runbook content: what Davis sets up at deploy time

**Nothing in this section is done by a build agent, and nothing here exists yet.** It is the content of `service/docs/RUNBOOK.md` (stage 11 writes the file from this section and from what the code needs), **in the order Davis does it**. **Every console step below is written from memory of the providers' consoles and must be read again against the provider's current
documentation when it is done**; the names of the pages move.

### 26.1 Order

1. **Cloudflare account**, the **Workers Paid** plan (the verifier needs it, section 18; Email Service needs it to send to arbitrary recipients). 2. **Resources**: the D1 database, the R2 buckets (`INDEX`, `BACKUPS`), the Queue (and the dead-letter queue), the three Cron Triggers. 3. **The domain and DNS** for `seeds.tomatolang.com` and the **mail domain** (26.2). 4. **Turnstile** widget(s) for the site's hostname. 5. **Cloudflare Access** application for `/admin` and the reviewers' list.
6. **Keys**: the index signing key (`service/tools/keygen`), the backup key pair (the private half stays with Davis), `SEAL_KEY`, `EMAIL_HMAC_KEY`, `IP_HMAC_KEY`, `POW_HMAC_SECRET`. 7. **Provider apps** (26.3), one at a time, each switched on only after its first real login worked on staging. 8. **Secrets** (26.4). 9. **First deploy to staging**, smoke tests (26.5), the restore rehearsal, then production.

### 26.2 Email Service onboarding (D173a)

Mail goes through **Cloudflare Email Service** (10.5). **Steps** (the console names and the exact record values come from Cloudflare when he does it; re-read its Email Service documentation for the current limits, price and steps):

1. **Choose the sending domain**: the bare root (`tomatolang.com`) or a subdomain (`mail.tomatolang.com`, recommended, open question 35). A subdomain keeps the root's reputation apart from the registry's mail; the visible From address (`mail.from`, for example `no-reply@tomatolang.com`) is the setting that decides what people see.
2. **Onboard the sending domain** in the Cloudflare dashboard (Email Service, sending domains) and let Cloudflare **add the SPF, DKIM and DMARC records** to the zone (the zone must be on Cloudflare DNS). **Verify the domain** there and look at the records it made. **Do not remove the MX records**: **inbound forwarding of `security@` and `support@` stays with Cloudflare Email Routing**, and sending does not change that.
3. **Plan**: Workers Paid, so mail reaches arbitrary recipients (sends to verified destination addresses are free on every plan; the Free plan can send only to those).
4. **The binding**: the Worker's `EMAIL` binding for Email Service is added to the production configuration (the repository holds a placeholder only; the binding's configuration block is whatever Cloudflare's current documentation says). **No API key** is needed or stored.
5. **Settings**: `mail.domain`, `mail.from` (and `mail.reply_to` if wanted) on the reviewers' page.
6. **Bounces and complaints**: create the **event subscription** to the mail-events Queue, and check the suppression list for the domain.
7. **Smoke test**: send a sign-in link to Davis's own address (a verified destination), then to a second, unverified address on Workers Paid; read the headers for SPF, DKIM and DMARC *pass*; send to a Gmail and a Microsoft address and look at where it lands (**deliverability during the beta is unknown**).
8. **If Email Service proves unreliable**: switch to the fallback, **Resend or Amazon SES**: one adapter behind `Mailer` and the provider's own onboarding (a domain and DNS records), the setting `mail.provider`, no change to any caller.

### 26.3 Sign-in providers: what to create (each is optional; switch one on only after its smoke test)

The **callback address** of each is `https://seeds.tomatolang.com/auth/PROVIDER/callback` (the host is the one in `settings`). Each secret goes in 26.4, each id in the setting named here.

| Provider | Create | Copy where |
| --- | --- | --- |
| **GitHub** | an **OAuth App** (Settings, Developer settings): homepage the site, callback as above; scope asked by the registry: `read:user`, `user:email` | client id to `signin.github.client_id`; the client secret to the Worker secret `OAUTH_GITHUB_CLIENT_SECRET` |
| **GitLab** | an **application** on gitlab.com (User settings, Applications): redirect URI as above, **confidential**, scopes `openid`, `email` (and `profile`); for a self-managed GitLab, also `signin.gitlab.issuer` | application id to `signin.gitlab.client_id`; secret to `OAUTH_GITLAB_CLIENT_SECRET` |
| **Google** | in Google Cloud: a project, the **OAuth consent screen** (external, then **published to production**, or its test users expire), and an **OAuth client of type Web application** with the callback as an authorised redirect URI; scopes `openid`, `email`, `profile` | client id to `signin.google.client_id`; secret to `OAUTH_GOOGLE_CLIENT_SECRET` |
| **Microsoft** | in the Microsoft Entra admin centre: an **app registration**, supported account types **any organisation and personal accounts**, a **Web** redirect URI as above, a **client secret** (it **expires**: put its end date in a calendar; at most two years) | application (client) id to `signin.microsoft.client_id`; the secret value to `OAUTH_MICROSOFT_CLIENT_SECRET` |
| **Apple** | see below | see below |

**Apple** (needs the paid Apple Developer Program):

1. Create an **App ID** with the **Sign in with Apple** capability.
2. Create a **Services ID** (this is Apple's "client id"): enable Sign in with Apple for it, add the **domain** `seeds.tomatolang.com` and the **return URL** `https://seeds.tomatolang.com/auth/apple/callback`.
3. Apple gives a **domain verification file**: paste its **text** into the setting `signin.apple.domain_association` (the Worker serves it at **`/.well-known/apple-developer-domain-association.txt`**; no deploy), then press Verify in Apple's console.
4. Create a **key** with Sign in with Apple enabled for the App ID: download the **`.p8`** (Apple shows it **once**) and note the **Key ID**; note the **Team ID** (the membership page).
5. Put the `.p8` text in the Worker secret `APPLE_PRIVATE_KEY`; set `signin.apple.services_id` (the client id), `signin.apple.key_id` and `signin.apple.team_id`. **The client secret is not created by hand**: the Worker makes a short-lived signed JWT from the key for each request (10.6).
6. (Optional, open question 26) Register the mail domain and sender with Apple's private relay so mail to relay addresses is delivered.

### 26.4 Secrets, settings and bindings

**Secrets** (set with `wrangler secret put`, by Davis; the stage-11 test compares this list with `Env`): `INDEX_SIGNING_KEY` (and `INDEX_SIGNING_KEY_NEXT` during a rotation), `SEAL_KEY`, `EMAIL_HMAC_KEY`, `IP_HMAC_KEY`, `POW_HMAC_SECRET`, `TURNSTILE_SECRET`, `OAUTH_GITHUB_CLIENT_SECRET`, `OAUTH_GITLAB_CLIENT_SECRET`, `OAUTH_GOOGLE_CLIENT_SECRET`, `OAUTH_MICROSOFT_CLIENT_SECRET`,
`APPLE_PRIVATE_KEY`; **plus** the backup **public** key and the Access team domain and audience (not secret, but configuration). **The names are the designer's; the code's `Env` is the truth.** None is ever written to the repository, a log or a setting.
**Settings** (reviewers' page, section 17): each provider's `enabled` and `client_id`, `signin.link_by_verified_email.*`, `signin.apple.*`, `mail.*`.

### 26.5 Smoke tests for the sign-in side, per provider

On **staging**, for each provider switched on: (1) sign up a new account with it (username form, Turnstile, recovery codes); (2) sign out and sign in with it; (3) from an email-link account, connect it and disconnect it; (4) try to remove the last method (refused); (5) read the account's row and the audit log: **no token, no name, only the stable id and the verified email**; (6) for Apple, sign up with "hide my email" and confirm the form
asks for a real address. Then the **second human's review** (25.4) and the audit report (25.3) are read **before production**.

### 26.6 Rotation and recovery

The index key (section 12), the **Apple key** (create a new `.p8` and Key ID, set the secret and the setting, delete the old key), a **Microsoft or other client secret** (create the new one, set it, delete the old), the sealing and HMAC keys (rotate `IP_HMAC_KEY` as section 16 says; rotating `EMAIL_HMAC_KEY` needs a re-hash job, so it is a stage of its own), and what to do if any secret leaks (rotate it, revoke sessions and tokens if it was `SEAL_KEY`, read the audit log).

## 27. Owner notifications by email (D174a)

A small system that tells an owner, by mail to the account's **verified email** (through the `Mailer`, section 10.5), when something about their seeds or their account needs them. **Everything numeric below is a setting, with a default that is the designer's proposal for Davis to confirm (D169a); none is promised.**

### 27.1 Three groups, two classes

| Group | Events | Class |
| --- | --- | --- |
| **Seed health** (27.2) | the git URL has stopped working for some time (a **warning**); the seed is marked **unreachable**; it **works again** | ordinary |
| **Integrity** (27.3) | a recorded tag now points at **another commit** (a moved tag); a **new tag's manifest does not match** its seed or version (rejected) | the moved tag is **safety**; a rejected tag is ordinary |
| **Account safety and decisions** (27.4) | a new API token; the email changed (to the **old** address, with the 7-day window of design 1.6); a sign-in method added or removed (a provider linked or unlinked, a passkey added or removed); a recovery started or finished; a recovery code used to sign in; a **reviewer's yank or a takedown** of your seed; a reviewer's decision on a short name or a verification request | all **safety** except the decisions on requests, which are ordinary |

- **Safety notices cannot be turned off.** An **ordinary** notice can be, per kind, on the account page (`accounts.notify_off`, a list of kinds; safety kinds are refused there).
- **A notice goes to the account's verified address only**, never to a provider's address and never to an Apple relay address.
- **No personal data beyond what is needed**: the mail names the seed (`owner/name`), what happened in a sentence, the repository's **host name** (the full address is on the seed's page), the date, and the one command or page that fixes it. **No token, code or credential ever appears in a notice**; a "not you?" line points at the sign-in page (which then needs a sign-in), never at a one-click link. A mail never contains another person's address.
- **The templates are plain text with a small HTML part**, in one registry file (`src/mail/templates.ts`), each with its kind, class and the exact fields it may use; a test checks that no template can print a field that is not on its list.

### 27.2 Seed health: failures, a warning, `unreachable`, and recovery

**The counters live in D1** (section 5, `seeds`): the poller (section 8) counts **consecutive failed checks**; `poll_failures` already exists, and the columns `first_failure_at`, `last_failure_at`, `last_failure_kind`, `last_ok_poll_at`, `health` (`ok`, `failing`, `warned`, `unreachable`), `warned_at` and `unreachable_since` are added. **A success at any time sets `health = ok`, clears the counters and records `last_ok_poll_at`.**

**What counts as a failure** (and its kind, which the mail names): the repository answers **404 or 410** (`gone`), **401 or 403** (`private`: the registry reads public repositories only), a redirect it may not follow (`moved`), a DNS failure, a timeout or a 5xx (`unreachable`), or a host with no smart-HTTP (`unsupported`). **A failure caused by the host's own trouble does not count**: when more than
`host_incident_ratio` of the seeds of one host (at least `host_incident_min_seeds` of them) failed in the last hour, those failures are recorded as `host_incident` and **do not count toward the thresholds** (so one outage of a big host does not send thousands of mails), and a `429` or `Retry-After` is a back-off, never a failure.
**As built (stage 3; `src/poll/health.ts`).** "Failed in the last hour" counts the host's listed seeds whose **latest** read failed (their `last_failure_at` is inside `host_incident_window_s`, default one hour, and they have not read well since); the seed being polled counts itself; at least `host_incident_min_seeds` of them must have failed. **A caution for Davis (open question 37):** with the daily floor and the spread of 8.3 each seed is read about once a day at its own minute, so in any hour only a small part of a host's seeds read at all, and the rule as worded would rarely fire for a long outage; a window as long as the interval (`host_incident_window_s` = 86,400) would. The default is the document's hour; the number is a setting. A warning is repeated on every failure of a warned seed with the same state (the Notifier mails it once and reminds after `notice_reminder_days`), the state being the episode (the time the failures began) and the kind of failure, so a problem that comes back months later is a new notice. The housekeeping tick also marks a warned seed `unreachable` when its time has come, without a new failure.

**The steps** (a state machine on `seeds.health`, run by the poller and the housekeeping tick):

1. **`ok` to `failing`:** the first failed check (no mail).
2. **`failing` to `warned`:** when `poll_failures` ≥ `health_warn_failures` **and** `now - first_failure_at` ≥ `health_warn_days`. Mail 1, **"the repository stopped working"**, with the kind of failure and the fix: *check that the repository still exists and is public; if it moved, run `tomato seed publish NEW_URL` in the seed's folder (the registry accepts a new location only if every recorded version's tag is found there at the same commit, section 7); else the
   seed page shows the last answer.* (Defaults: **6 failures over at least 3 days**: at the 6-hour base interval of section 8.3 that is a day and a half of failures, so the days condition is what matters.)
3. **`warned` to `unreachable`:** when it has failed for `health_unreachable_days` in all **and** at least `health_unreachable_grace_days` have passed **since the warning mail** (so the owner always has had a warning and time). Mail 2, **"marked unreachable"**. The seed's file in the index gets an **optional `[unreachable]` table with `since`** (a new index field that older clients ignore: section 2).
   **It is listing-only, like a yank:** nothing is removed, **every recorded version stays**, a lock or a store that already has the seed **builds as before**, and the registry keeps polling it at the floor (once a day). Defaults: **30 days** and **14 days** after the warning. (This replaces the old `poll_dead_days`, section 8.3.)
4. **Any step back to `ok`** is automatic on the next successful check. If a warning or an unreachable mail was sent, **mail 3, "working again"** goes out and an unreachable flag leaves the index at the next serial. If neither was sent (a short blip), nothing is sent.

**What a client does with `[unreachable]`** (stage 10, not promised): `add`, `info` and `outdated` print "the registry has not been able to read this repository since DATE; it may not be fetchable"; nothing is hidden or refused. The audit log records every change of `health`; whether `unreachable` should be a leaf of the transparency log is part of open question 30.

### 27.3 Integrity events

- **A recorded tag now points at another commit** (the moved tag of section 4.4): the owner is told **at once** (a safety notice: it may mean the repository was taken over), the event goes to the reviewers' queue, and the mail says that **the first recorded commit and hash stay**; no step depends on a count or a delay.
- **A new tag's manifest does not match** (`manifest_name_mismatch`, `manifest_version_mismatch`, `not_a_seed` for a tag the owner just pushed): an ordinary notice, **once per tag**, with the reason code in words and the next step (publish the next version; a reviewer may re-arm on request).
- **A flood of bad tags cannot flood the owner:** more than `notice_account_per_hour` ordinary notices to one account in an hour are **folded into one digest mail** at the end of the hour.

### 27.4 Account safety and decisions

Sent from the code that makes the change, **in the same transaction as the outbox row** (so a change without its notice cannot be committed): a new API token (name, scopes, expiry, never the token); **a change of email** (to the **old** address, with the cancel window of design 1.6, and the verification link to the new one); a provider linked or unlinked, a passkey added or removed, a recovery started or finished (to the current address before completion); a recovery code used to sign in; **a reviewer's yank or a takedown** of the owner's seed (the kind and the public reason, as in `yanks.toml`);
and, as ordinary notices, a **short name approved or refused** and a **verification request accepted, refused or needing more** (with the reviewer's reason, which is the owner's own business and is not stored in the notice).

### 27.5 Guard rails (hard, and tested)

1. **One notice per problem.** `notices` has `UNIQUE (account_id, kind, subject_key, state_key)`: the same problem in the same state is never mailed twice; a new state (a different failure kind after a warning, a tag moved again to another commit) is a new notice. Resolving the problem (`ok` again) is its own notice ("working again") only when an earlier one was sent.
2. **A gentle reminder after a long gap, only for an unresolved health problem** (`notice_reminder_days`, default 30; at most `notice_reminder_max`, default 3). Nothing else repeats.
3. **Rate limits, per account and global.** Ordinary notices: `notice_account_per_hour` (default 6, the rest folded into a digest) and `notice_global_per_day` (default 300: beyond it ordinary notices **wait until the next day**, which also keeps the plan's included mail in view, 10.5). **Safety notices are not digested or delayed by these**, but have a hard ceiling `notice_safety_global_per_day` (default 2,000)
   whose breach is an alarm on the reviewers' poll-health page, not a silent stop.
4. **Safety notices cannot be turned off**; ordinary ones can (27.1).
5. **Every notice is recorded in the audit log**: `notice.sent`, `notice.suppressed` (with the reason: preference, duplicate, throttled, bounced address) or `notice.digested`, with the account id, the kind and the subject, **never the address or the text**.
6. **A bounced or complaining address** (`accounts.bounced_at`, section 10.5) gets no more ordinary notices; safety notices are still attempted (they may be the only warning of a takeover) and the account page shows a banner asking for a working address.
7. **The failure counters and the notice rows are in D1**, are ordinary rows (no secret), and are covered by the backup (section 13): after a restore, a `notices` row prevents a repeat of a mail already sent.

### 27.6 What each stage owns

Stage 1: the columns, the `notices` table, the pure decision function `decideNotice()` (send, suppress, digest, remind), the template registry. Stage 3: the failure counters, the `host_incident` rule, the health state machine and its calls to the `Notifier`. Stage 5: the `Notifier` that writes the outbox, the safety notices of accounts (token, email, methods), the preferences. Stages 6, 7 and 8: the notices of their own acts (passkeys and recovery;
owners’ yank and unyank; reviewer decisions and takedown). Owners’ yank and unyank notices use the ordinary quota and omit the free-text reason. Stage 9: the preferences page and the banner. Stage 10: the warning for `[unreachable]`. The acceptance tests are in each stage's brief (section 21).

## 28. The seed page (D176a)

The page of one seed on the website (`https://seeds.tomatolang.com/seeds/OWNER/NAME`, and `.../versions/VERSION`), **mirrored by the API** (`GET /api/v1/seeds/OWNER/NAME`, section 7) **and by `tomato seed info`**. **Everything on it comes from the manifest, the tags and the files that the verifier already reads (section 9); no seed code runs.** The layout, the order and the extra fields are **not promises** (D169a); the signed index stays lean and carries only what a client needs to resolve and verify.
**No download counts and no install tracking**: the privacy design (design 18.4, section 16) collects none, and the page shows none. A count could come later **only as an opt-in** (open question 41); nothing here designs it.

### 28.1 What the page shows, and where each piece comes from

| Piece | Comes from | Stored in | In the signed index? |
| --- | --- | --- | --- |
| **Header:** `owner/name`, the **short name** if a reviewer granted one, the **description**, the **latest version**, the **license** | the manifest of the latest listed version (`[seed] description`, `license`); the short names table; "latest" is the highest listed stable version (a pre-release only if there is no stable one, and it says so) | `versions.description`, `versions.license`, `short_names` | the version and short name already; description and licence **no** (display only) |
| **Owner** with a **verified badge** | `accounts.username`, `accounts.verified_at` | `accounts` | the username and pin already; **the badge on the page and in the API only**; whether the signed index carries it is still open question 7 |
| **Git URL** and the **install command** (`tomato seed add owner/name`, or `...@VERSION`, and the `import` line of the modules) | `seeds.git_url` and the version's `modules` | `seeds`, `versions` | `[[source]]` already |
| **Status badges:** `unreachable since DATE`, `yanked (kind)`, `tag moved since release`, `taken down` (a tombstone with its kind and nothing more), a pre-release label | `seeds.health` (27.2), `yanks`, `tags.moved_*`, `seeds.status` | `seeds`, `yanks`, `tags` | `[unreachable]`, yanks and `tag_moved` (optional fields) |
| **The page text**, rendered: **`SEED.md`** if the seed has one, else **`README.md`** | the file in the **seed's folder** (the folder that holds its `tomato.toml`: the repository's root, or its `path` folder when the repository holds several seeds) **at that version's commit**, read by the verifier at tag time; **size-capped** (`page_text_max_bytes`, 64 KB; longer is cut and says so). **Each version has its own page text**: `/seeds/OWNER/NAME` shows the latest version's, `.../versions/V` shows that version's | `version_docs` in D1 and the text in R2 (28.3) | **no** |
| **Every version:** the version, **date** (the commit's date and the time it was listed), **commit**, **tree oid**, **content hash** (when the registry computed it), **pre-release or yanked state** (with the yank's kind and reason), **release notes**, and a link to that version's page text | `versions`, `yanks`; **release notes** are the **annotated tag's message** if the tag has one, else the **section for that version of `CHANGELOG.md`** in the seed's folder (the heading `## 1.2.0` or `## [1.2.0]`), capped at `notes_max_bytes` (4 KB) | `versions.notes`, `versions.notes_source` | **no** |
| **Per version: the minimum tomato version** and **the targets it supports** (`native`, `wasm`, `browser`) **if the manifest says so** | `[seed] tomato`; `[seed] targets` is **not an existing manifest field**: it is **proposed**, unstable and optional (28.4) | `versions.tomato_min`, `versions.targets` (NULL when absent) | `tomato` already; `targets` no |
| **Per version: dependencies** (`[seeds]`, the seeds with their **minimum versions**) **and test dependencies** (`[test-seeds]`), **shown separately** | the manifest; **`[test-seeds]` is the manifest's existing development-dependency table** (used only by `tomato test`, `docs/manifest.md`), so **no new field is needed** | `versions.requires` (already), `versions.requires_test`, and the derived `dependencies` rows (28.3) | `seeds` already; test dependencies **no** |
| **Dependents ("used by")**: how many listed seeds, and which, **require this seed** (and how many more use it **only in tests**) | counted from **the latest listed version of each listed seed's** `dependencies` rows (`kind = seeds`, then `kind = test`); only listed seeds count, yanked versions do not | `dependencies`, `seeds.dependents_count` (a cache, refreshed daily and on a new version) | **no** |
| **Modules it provides** | the manifest's `modules`, or the module files the verifier already lists | `versions.modules` | already |
| **Public functions with their doc comments** | **optional, not at launch** (28.5) | `versions.api` (JSON, NULL) | no |
| **Health:** last checked, the date of the last release, and notices | `seeds.last_ok_poll_at`, the newest `versions.listed_at`, `seeds.health`; **public:** last checked, last release, `unreachable`, a moved tag, yanks. **The owner also sees** the rejected tags with their reasons, a failing check and the notices sent to them (27) | `seeds`, `tags`, `notices` | no |
| **Last viewed** (used only by the schedule, 8.3) | the page and the API calls | `seeds.last_viewed_at` | no |

A view of this page **may queue a background refresh** of the seed (8.4): the page is answered at once from D1 and says "checked N minutes ago".

### 28.2 What the verifier now reads and stores (stage 2's outputs)

In addition to section 9.3's list, at the tag's commit and within the existing limits (**no `.tom` file is parsed or run**), and with the staged fetch of 9.2 (the files below are the metadata blobs of stage B, so none of this needs the whole library):

- from **`tomato.toml`**: `description`, `license`, `[test-seeds]` (as `requires_test`), and `targets` if present and accepted (28.4);
- **the page text of this version, for every version recorded**: `SEED.md` in the seed's folder if it exists and is usable, else `README.md` (**the file name is the setting `seed_page_file`, default `SEED.md`; `SEEDPAGE.md` is the alternative if Davis prefers it, and the name is not promised in 1.x**). Which file was used is stored (`source`). Under the same size and text rules as `tomato.toml`: a file that is not valid UTF-8 text, or has a NUL byte, is **not used** (and then the other one is tried); with neither the page says "no page text". A change of the setting affects only versions recorded afterwards: **what was recorded stays**;
- from `CHANGELOG.md` in the seed's folder, **only the section for this version**, for `notes` (the whole file is not stored);
- **the annotated tag's message** (the body of the tag object the fetch already wanted, 9.2), **never the tagger's name or email**, never a commit message: a trailing PGP signature block is cut off, and **anything shaped like an email address is replaced by `[address removed]`** before it is stored (a test); the whole is capped at `notes_max_bytes`;
- the `dependencies` rows, one per entry of `[seeds]` and of `[test-seeds]`.

**What it still does not store:** a commit message, an author's or committer's name or email, or the text of any other file. (Section 16 is updated: **the page text of a version is public content the owner published and is kept with the version**; it is not personal data taken from git's metadata.)

### 28.3 D1 additions (the rows are in section 5)

`versions` gains `description`, `license`, `requires_test`, `targets`, `notes`, `notes_source` (all written when the row is inserted and covered by the same no-UPDATE trigger: **a recorded version never changes**, notes included). A new table `version_docs` holds, **for every version, one row**: `version_id` (**UNIQUE**), `source` (`SEED.md`, `README.md` or the other configured name), `sha256`, `size`, `truncated` (0 or 1); it too has no UPDATE path. **The text itself is in R2, content-addressed** under `pagetext/SHA256.md` (`put` if absent), so the many versions whose page text did not change share **one object** and D1 stays small (a per-version copy in D1 would, at 100,000 seeds of ten versions of 8 KB each, be about 8 GB of a 10 GB database). The text is public, is re-readable from the repository while it exists, and is copied by the nightly job into the backup bucket (new objects only). A new table `dependencies` holds one row per requirement. `seeds` gains `dependents_count`, `last_viewed_at` and (with 27.2 and 8.4) the health and view-refresh columns.

### 28.4 The page text, its rendering, and what is never loaded

- **The registry renders the page text (`SEED.md` or `README.md`) itself, at view time, from the stored Markdown** (so a fix to the renderer applies to every stored README at once), with a **small, strict CommonMark subset written for this** (headings, paragraphs, emphasis, lists, block quotes, code and fenced code, tables, links, horizontal rules). The output is **built from the parse tree, never by passing text through**.
- **No raw HTML**: any HTML in the page text is escaped and shown as text. **No `<script>`, `<style>`, `<iframe>`, `<object>`, forms, event attributes or inline styles can come out** of it. Links are `https:` and `mailto:` only, with `rel="nofollow noopener noreferrer"` and no `target`; `javascript:`, `data:` and relative links are shown as text.
- **No remote images and no remote scripts or styles.** An image `![alt](url)` is shown as a link labelled with its alt text, **never loaded**: a visitor's browser contacts nothing but the registry, and the CSP says `img-src 'self'` (section 25). Heading ids are prefixed so a page text cannot clash with the page's own ids.
- **The same rules for `SEED.md` and `README.md`**, **tested against an XSS corpus** (the common cheat-sheet payloads, nested and malformed Markdown, huge nesting, a million-character line) and fuzzed; every payload comes out inert **and the strict CSP is the second line of defence**.
- **Release notes and the CHANGELOG are rendered the same way** (notes as plain text in a pre-formatted block).
- **`[seed] targets` is proposed, not decided** (open question 39): a list of `native`, `wasm`, `browser`. It would be an **optional, unstable** key of `[seed]`, **and today the compiler's manifest reader refuses an unknown key of `[seed]`**, so the verifier accepts `targets` only once `docs/manifest.md` and the compiler do; until then the page says "targets: not stated". Nothing in this document changes the compiler.

### 28.5 Public functions and doc comments (optional, later)

Listing a seed's public functions with their doc comments would need the verifier to look inside `.tom` files. A **bounded, purely lexical line scan** (as for the `!name(` symbols, 9.3) would be cheap, but what a doc comment is depends on the language's own convention and a scan can be wrong, so it is **not in the launch**: it is **optional, behind a setting that is off** (`verify_extract_api`), built with stage 12's symbols scan and a sandboxed checker; the field `versions.api` and the page's place for it exist so that turning it on is not a schema change (open question 40).

### 28.6 `tomato seed info` and the API

- **The API** `GET /api/v1/seeds/OWNER/NAME` answers the table of 28.1 as JSON (the page text of the version as Markdown with its `source`, not HTML); `GET .../versions/V` one version in full; `GET .../dependents?after=CURSOR` the "used by" list, paged. Cacheable for a few seconds; **a view triggers the refresh of 8.4**. **Not promised** (section 2).
- **`tomato seed info NAME[@VERSION]`** reads the local index as it does now (owner, repository, versions, yanks, requirements) and prints `unreachable` and the other optional index fields it knows. **A new flag `--online`** asks the registry's API and prints the page's facts (description, licence, targets, notes, test dependencies, dependents, health; **not** the page text): stage 10, not promised.


## 29. Limits and storage budget (Davis, 2026-11-29)

**The rule (D178a, common rule 12).** Nothing the service stores or queues is unbounded. Every stored or queued thing has **a bounded size and a bounded count**, enforced **in code** (so a caller gets a stable error code) **and**, where D1 allows, **in the database**: a `CHECK` on the length of every text column (a hard ceiling that sits above its setting), a trigger on the row count of every per-owner table (the limit read from `settings`, with the same default as the code: a test compares the two), and a **read-only switch** that stops writes before a plan's limit is reached. **Every limit is a setting** (D169a: a number, not a promise), with the exceptions of 29.5 (a name's shape, a hash's width: they follow the grammar). **A new table or text column without a documented limit fails `test/unit/limits.test.ts`** (every column bounded, every table has a documented count bound, every setting of this section exists with a default, and no setting can be raised past its column's ceiling).

**The two groups (Davis).** **A real library can be large; the registry's metadata must be small.**

- **Group A, what the registry stores or reads as metadata: tight limits** (29.1 and 29.2): the manifest, the page text, the release notes, the CHANGELOG it reads, descriptions, dependency lists, version rows, notices, mail, audit and log rows, accounts and everything they own.
- **Group B, the code of a seed: no limit, because the registry never stores it** (29.6). It stays in git. The verifier's read caps protect the Worker; they are not limits on a seed's size, and the verifier must not need to download a whole repository (stage 2's brief; open question 43).

### 29.1 Group A: sizes of what is stored or read (error codes are API.md's; a tag rejected for a manifest limit gets the code as its `reason`)

| Setting | Default | What it bounds, and what is raised | Enforced by |
| --- | ---: | --- | --- |
| `manifest_max_bytes` | 65,536 | the `tomato.toml` the verifier reads (bytes); `manifest_too_large`, the tag is `rejected` | verifier (stage 2) |
| `description_max_chars` | 500 | `[seed] description`; `manifest_field_too_long`, tag rejected | verifier; `CHECK` 1,000 on `versions.description` |
| `license_max_chars` | 100 | `[seed] license` | verifier; `CHECK` 200 |
| `manifest_string_max_chars` | 256 | any other string of the manifest (names, versions, a module name, a requirement) | verifier |
| `manifest_deps_max` | 100 | entries of `[seeds]` and of `[test-seeds]`, each; `too_many_dependencies` | verifier; trigger `dependencies_per_version`; `CHECK` on the JSON bytes |
| `manifest_modules_max` | 200 | modules of a seed; `too_many_modules` | verifier; `CHECK` on the JSON bytes |
| `manifest_targets_max` | 8 | `targets`; `too_many_targets` | verifier; `CHECK` |
| `page_text_max_bytes` | 65,536 | `SEED.md` or `README.md` **per version**: longer is **cut** and `version_docs.truncated` says so (stored in R2 by hash, so identical texts share one object) | verifier; `CHECK` on `version_docs.size` |
| `notes_max_bytes` | 4,096 | release notes (tag message or the CHANGELOG section) **per version**: cut | verifier; `CHECK` 65,536 on `versions.notes` |
| `changelog_file_max_bytes` | 262,144 | the largest `CHANGELOG.md` read to find one version's section: a bigger file gives no notes (never a rejection) | verifier |
| `git_url_max_chars`, `subdir_max_chars` | 512, 256 | the URLs and subdir of a seed; `bad_git_url`, `invalid_name` | route; `CHECK` |
| `report_text_max_bytes`, `report_contact_max_chars` | 4,096, 256 | a report; `body_too_large` | route; `CHECK` 8,192 and 256 |
| `verification_text_max_bytes`, `verification_links_max_bytes` | 4,096, 2,048 | a verification request's free text and links (deleted `evidence_retention_days` after the decision) | route; `CHECK` 8,192 and 4,096 |
| `reviewer_recovery_note_max_chars` | 500 | reviewer recovery note characters, `recovery_note_invalid` for an empty or oversized note | data-layer validation; audit detail size check |
| `api_max_body_bytes` | 65,536 | the largest body of any `/api/v1/` request; `body_too_large` | router |
| `body_max.seeds`, `body_max.ask`, `body_max.source`, `body_max.yank`, `body_max.names`, `body_max.verification`, `body_max.reports`, `body_max.tokens`, `body_max.device` | 4,096; 1,024; 4,096; 4,096; 2,048; 16,384; 16,384; 2,048; 1,024 | the body of each endpoint (the smaller of this and the global limit applies); `body_too_large` | router |
| `page_size_default`, `page_size_max` | 50, 200 | rows a list call returns, and the most however many are asked (a cursor, never an offset past the end) | routes |
| `queue_message_max_bytes` | 4,096 | a job message (Cloudflare allows 128 KB; ours are a few dozen bytes) | the producer |

Stage 7's random request IDs and domain challenges are 22-character base64url strings. Each registry_idempotency row holds
64-character request and key digests, a 22-character claim, a response up to 4,096 bytes and a Retry-After value up to 16 characters.
`yank_reason_max_chars` defaults to 500 and applies to public yank reasons.

### 29.2 Group A: counts

| Setting | Default | What it bounds | Error code | Enforced by |
| --- | ---: | --- | --- | --- |
| `package_cap`, `verified_cap` | 25, 500 | seeds of one account (a reviewer's `package_cap_override` beats both) | `package_cap_reached` | route; **trigger `seeds_package_cap`** |
| `versions_per_seed_max` | 1,000 | versions of one seed | `version_limit_reached` | verifier; trigger |
| `tags_max`, `ls_refs_max_bytes` | 2,000; 2,000,000 | tags **read** in one poll, and the size of the answer | `too_many_tags` (a flag; what is held stays) | poller |
| `tag_rows_per_seed_max` | 4,000 | tag rows **kept** for a seed (including gone ones) | `tag_limit_reached` | trigger |
| `backfill_max_versions`, `verify_per_poll` | 50, 10 | tags verified on a first listing; candidates per read | (the rest are `skipped_backfill`) | poller |
| `tag_events_per_seed_max` | 500 | moved-tag rows of one seed (a repository that moves tags forever fills no more than this; the flag stays on) | `tag_events_limit_reached` | trigger |
| `yanks_per_version_max` | 20 | yanks and undoings of one version | `yank_limit_reached` | trigger |
| `accounts_per_day_max`, `rate.signup_per_ip_per_day` | 500, 5 | sign-ups in a day in all, and per IP; **an account per mailbox** is the `email_hash` `UNIQUE` | `signups_paused`, `rate_limited` | trigger `accounts_per_day` (a counter row); route |
| `tokens_per_account`, `token_default_ttl_days`, `token_max_ttl_days` | 20, 365, 730 | API tokens (not revoked) and their life | `token_limit_reached` | trigger; route |
| `passkeys_per_account`, `recovery_codes_per_account` | 10, 10 | passkeys; recovery codes | `passkey_limit_reached`, `recovery_codes_limit_reached` | triggers |
| `email_change_window_days`, `rate.email_change_per_account_per_day` | 7, 5 | one pending address change per account, the veto period, and requests per account per day | `rate_limited` | unique account key; route; transaction guard |
| `recoveries_open_max`, `reviewer_recovery_delay_days` | 1,000, 14 | pending reviewer recoveries in all and days until completion; one pending recovery per account | `recoveries_full`, `recovery_conflict` | trigger; unique account key; transaction guard |
| `rate.recovery_confirm_per_ip_per_hour` | 20 | attempts to confirm a replacement mailbox; the link uses `link_ttl_s` | `rate_limited` | route |
| `sessions_per_account`, `session_ttl_days` | 20, 30 | sessions (sign-in removes the oldest first, in the same batch) and their sliding life | `session_limit_reached` | trigger; code |
| (five providers) | 5 | provider links of one account: `UNIQUE (account_id, provider)` | | schema |
| `webauthn_challenges_open_max`, `webauthn_challenges_per_account_max`, `passkey.challenge_ttl_s` | 20,000, 5, 300 | passkey challenges open in all, and registration challenges open for one account (each works once and expires; deleted by housekeeping) | `webauthn_challenges_full`, `webauthn_challenge_limit_reached` | triggers; route |
| `device_codes_per_account_max`, `device_code_ttl_s`, `rate.device_per_ip_per_hour` | 5, 600, 10 | pending or approved device-login codes of one account; their life; starts per IP | `device_code_limit_reached` | trigger; route |
| `device_codes_open_max` | 20,000 | device-login codes open in all (a start needs no sign-in, so the total is bounded as well as the starts per IP; an IPv6 address counts as its /64) | `device_codes_full` | trigger |
| `link_ttl_s`, `rate.link_per_mailbox_per_day` | 900, 10 | an email link's life; links per mailbox per day | `rate_limited` | trigger `login_links_per_mailbox` |
| `outbox_per_account_max`, `outbox_retention_days` | 50, 7 | mails waiting for one account; a mail is erased after this even if unsent | `outbox_full` | trigger; housekeeping |
| `notices_per_account_max`, `notice_account_per_hour`, `notice_account_per_day`, `notice_global_per_day`, `notice_safety_global_per_day` | 500, 6, 24, 300, 2,000 | notice rows of an account; notices an hour and a day per account (the rest are folded into a digest or suppressed as `throttled`); in all a day (ordinary ones wait, safety ones alarm) | `notice_limit_reached` | trigger; `decideNotice()` |
| `audit_per_actor_per_day` | 2,000 | audit rows one account, token or reviewer writes in a day (see 29.4) | `audit_rate` | **trigger `audit_log_per_actor_per_day`** (a counter row) |
| `log_leaves_per_day_max` | 20,000 | transparency-log leaves in a day (the log cannot be trimmed, so what feeds it is capped) | `log_leaves_per_day` | trigger `log_entries_per_day` (a counter row) |
| `index_piece_max_bytes` | 32,000,000 | bytes in a deterministic index tar | `index_piece_too_large` | generator |
| `log_proof_max_tiles` | 24 | distinct tiles fetched for one proof | `log_proof_limit` | Worker |
| `index_keep_serials`, `index_shards`, `generate_min_gap_s` | 200, 16, 60 | serials whose piece rows and `heads/` files are kept; shards (a hard 300 pieces a serial); serials are at most 1,440 a day | `index_pieces` | trigger; generator |
| `verification_requests_per_account_max`, `rate.verification_open_per_account` | 20, 1 | requests of an account, all time; open at once | `verification_open` | trigger |
| `rate.name_requests_open_per_account`, `short_names_per_seed_max` | 5, 3 | open short-name requests of an account; active short names of a seed | `name_requests_open`, `short_name_limit_reached` | triggers |
| `short_name_requests_per_account_max`, `short_name_requests_keep_days` | 100, 365 | cap retained short_name_requests per account and trim closed requests without an active grant | `name_requests_open` | trigger plus bounded housekeeping |
| `idempotency_rows_max`, `idempotency_ttl_s`, `idempotency_lock_s` | 20,000, 86,400 s, 60 s | bound registry_idempotency acknowledgement rows, expire keys and reclaim lost in-progress requests | `idempotency_full`, `write_in_progress` | trigger, claim and housekeeping |
| `pow_used_max` | 20,000 | cap consumed proof challenges while waiting for expiry | `pow_full` | trigger and bounded housekeeping |
| `reports_open_max`, `rate.report_per_ip_per_day` | 5,000, 10 | open reports in all; per IP a day | `reports_full`, `rate_limited` | trigger; route |
| `reserved_words_max`, `disposable_domains_max` | 5,000, 20,000 | rows of the reviewers' lists; the `settings` table holds at most 1,000 rows (a fixed trigger) | `reserved_words_full`, `disposable_domains_full`, `settings_full` | triggers |
| `rate_counter_keep_s`, `housekeeping_delete_batch` | 172,800, 1,000 | `rate_counters`, `pow_used`, `oauth_used` and expired links, sessions and codes are deleted by the five-minute housekeeping, this many rows per table per run | | housekeeping (stage 3) |
| `poll_failures_max` | 10,000 | a seed's failure counter stops counting here (a column `CHECK` holds it under 1,000,000) | | poller; `CHECK` |
| `queue_max_inflight`, `queue_max_retries`, `poll_batch` | 1,000, 5, 60 | jobs sent and not finished (past it the producer sends no more and the next tick tries again); retries of a message before the dead-letter queue; seeds a tick sends | `queue_full` | producer (stage 3) |
| `verify_attempts`, `verify_retry_base_s` | 6, 600 | tries of a transient failure of one tag | `host_unavailable` | verifier |

### 29.3 The storage budget, the alerts and the read-only switch

| Setting | Default | Meaning |
| --- | ---: | --- |
| `storage.d1_limit_bytes` | 500,000,000 | the D1 database size limit **of the plan in use** (Free: 500 MB; Paid: 10 GB, read 2026-11-29): Davis raises it when the plan changes |
| `storage.r2_limit_bytes` | 10,000,000,000 | the R2 storage the plan includes (Free: 10 GB-month) or Davis budgets |
| `storage.alert_pct`, `storage.readonly_pct` | 70, 90 | at this percent of a limit an **alert** is raised (the reviewers' page, a safety mail to the reviewers); at this one the service goes **read-only** |
| `storage.measure_max_pages` | 100 | the most pages (1,000 objects each) of an R2 listing one size measure reads per bucket: past it the sum is a lower bound and a warning is logged |
| `storage.measure_interval_s` | 3,600 | how often the housekeeping job measures (`meta.size_after` of a D1 write, the sum of the sizes in R2) and writes `service_state` |
| `service.read_only` | false | **the manual kill switch**: true stops the writes below |

**What read-only stops** (triggers `*_read_only`, `limit:read_only`, the API answers `503 service_unavailable` with `reason: read_only`): every insert that **grows storage on a person's behalf**: accounts, links, passkeys, recovery codes, pending address changes and reviewer recoveries, sessions, tokens, device codes, provider links, seeds, tags, versions, their page and dependency rows, tag events, verifications, verification requests, short names and their requests, reports. **What it does not stop**, on purpose: **yanks and their log leaves** (a safety act), audit rows, mail and notices (a safety notice is still sent), the index bookkeeping, rate counters, `settings` and `service_state` (so the switch can be turned off), and **every read**, so users keep installing from the signed index. The measuring job sets `read_only` when a measure passes `storage.readonly_pct` and clears it **only by hand** after housekeeping or a plan change (no flapping). `evaluateStorage()` (`src/db/storage.ts`) is the pure rule, tested.

### 29.4 What cannot be trimmed: the audit log and the transparency log

- **The audit log is append-only, so it is limited at the source** (the per-actor trigger of 29.2: 2,000 rows a day for any one account, token or reviewer; the system's rows are bounded by the jobs that write them) **and archived by size and age**: a daily job (stage 11) writes every audit row older than `audit_archive_after_days` (90) as one **NDJSON object in R2** (`audit/FIRST-LAST.ndjson`, the backup bucket, encrypted like a backup), records it in **`audit_archives`** (id range, count, SHA-256, key), and **only then** may the rows it covers be **deleted** from D1: the trigger refuses a DELETE of any row that no archive covers. Rows older than `audit_retention_days` (1,095) are **pseudonymised** (the one allowed update) **before** they are archived, so the archive never holds a name for longer than section 16 says. D1 therefore holds about three months of audit rows; R2 holds the rest.
- **The transparency log cannot be trimmed at all** (24: a logged entry is never removed). Its D1 rows are about 330 bytes and its growth is capped by `log_leaves_per_day_max` (20,000 a day, far above what versions and yanks produce); R2 holds its tiles (8 KiB each). It is the one thing whose storage only grows, and the budget of 29.3 covers it.

### 29.5 Fixed by the grammar (not settings)

A username is 2 to 32 characters, a seed name 1 to 64, a version or a tag name at most 64 (and each number of it at most nine digits, so it fits an integer), an email address at most 254, a hash 64 hexadecimal digits, a git object id at most 64, a leaf of the log at most 512 bytes, a checkpoint at most 2,048, a passkey's credential id at most 1,400 characters. A challenge hash and a recovery mailbox or link hash fit 64 characters, a WebAuthn handle fits 128, and each sealed pending address fits 1,024. Challenge purpose and email-change state fit 16, and a transaction guard name fits 32. They are `CHECK`s because the formats say so; a setting could only get them wrong.

### 29.6 Group B: the code of a seed (no limit here)

The registry **stores no code** and **sets no limit on the size of a seed**: a large library stays in git and its owner's host answers for it. What the verifier **reads** is a different matter: `fetch_max_bytes`, `fetch_max_ms`, `pack_max_objects`, `max_file_bytes`, `max_tree_bytes`, `max_files` and `max_depth` (sections 9.2 and 17) are **per-job read caps that protect the Worker's memory and time**, and **under this rule they must not be what rejects a large seed**: stage 2 fetches only the manifest and the page-text files (a partial fetch), and a large seed is pinned by git's tree oid (D177a, 9.2), with the seed hash v1 only when the tree is small. **What the caps still reject** is a seed whose trees alone (no blob) do not fit the caps of stage A; such a seed is `rejected` with the code `seed_too_large_to_verify` **and the owner is told that this is a limit of the verifier, not of the seed**, and not with a reason that blames the seed.

### 29.7 The Cloudflare limits this relies on (read from Cloudflare's documentation on 2026-11-29; re-read by each stage that relies on one)

D1: a database is **500 MB on Free, 10 GB on Paid**; a string, BLOB or row is at most **2 MB**; a statement at most **100 KB** and at most **100 bound parameters**; **100 columns** a table; a query runs at most **30 s**; **50 (Free) or 1,000 (Paid) queries per Worker invocation**, a `batch()` counting as one; a query result at most **50 MB**; Time Travel 7 days (Free) or 30 (Paid). R2: no limit on a bucket's size or object count, **1,024 bytes** of key, **8,192 bytes** of object metadata, one write a second to one key; Free includes **10 GB-month**, 1 million writes and 10 million reads a month. Queues: **128 KB** a message, **100** messages a batch, **100 retries**, a backlog of **25 GB** a queue (a full queue refuses a `send`), retention **24 hours (Free)** or up to 14 days, consumers at most 15 minutes of wall time. **Our limits sit far below these** (a row is at most about 500 KB and usually a few KB, a message a few KB) **so that the plan's limit is never what stops the service**; the exception is the size of the database itself, which is why 29.3 stops writes at 90% of it.
