# Seeds: packages and a registry for Tomato: design

Status: **proposal for Davis to review. The local part is built (the manifest, path and git seeds, the store and the `tomato seed`
commands: D95a, D101a). The registry client (stage 4) is built against the registry described here, a signed index read over HTTPS
(D158a); the registry service itself is designed in this document and is not built: nothing exists on Cloudflare, and no language rule
changes until Davis answers the questions at the end.** The source facts about the compiler were read on `main` at `a58ae90b` (v0.51).

**Update, 2026-11-29 (D157a in `docs/decisions.md`): the registry is a service with its own accounts.** Davis's direction: the registry is a
**Cloudflare Worker** at `https://seeds.tomatolang.com` (the address is a setting), **nothing requires GitHub or any git host**, and the
registry has **its own accounts and usernames**: the username is the owner (`dave/thing`). This **supersedes**:

- D117a's "owners are git-host owners, no key-only owners" (the owner is now a registry account; there are still no key-only owners);
- the git repository as the index, and the pull request, the merge bot and the push-hook acceptor of D100a and sections 1.5 and 18.9 of the
  earlier text: the index is **written by a service** and **read as static files**;
- owners that are domains, handles granted on a pull request, owner and maintainer signing keys, key chains and the owner's own server
  (D141a, D146a, D148a): an account replaces all of them, and one **registry key** signs the whole index.

What stays: **seed source code stays on any git host and the registry stores only a pointer** (a git URL, a commit and a content hash); **using
a seed needs no account**; the lock pins content hashes; `tomato run` and `build` never fetch (D117a); the `# seeds:` header of a single file
(D117a); Davis's open-use model and ramp (D89a: usable at once, listing automatic under a policy that rises, section 18); a maintainer's
emergency yank is listing-only (D117a; the maintainers are now the registry's **reviewers**); short names are decided by a person who usually
accepts (D100a; the pull request is replaced by a **reviewer queue**, section 9.8). **Davis's principle is "freeze less than more"**, so every
number, endpoint and field below that is not marked *decided* is a proposal, and the client reads the index so that a new field never breaks it
(section 9.3).

What the earlier updates (D89a, D100a, D117a, D124a, D141a, D144a, D146a, D148a) built and decided is in `docs/decisions.md`; where they say
git repository, domain owner, handle, maintainer key, pull request or the owner's own server, **this document replaces them**.

**Update, 2026-11-29 (D165a to D169a in `docs/decisions.md`): how the service is built, and that versions come from git tags.** Davis decided that
**nothing requires GitHub** and seed code stays on any git host (the registry stores only a pointer; uploading code is not in scope now, and a fallback
copy of each version in R2 is a post-launch idea: D165a); that accounts are **email link and passkeys, with `tomato seed login` by device flow** (D166a);
that **publishing needs no GitHub Action, CI or webhook**: the owner lists a seed once and **versions are found from git tags** (`vMAJOR.MINOR.PATCH` or
without the `v`) that the registry reads itself, on a schedule, on `refresh` and `publish`, and when a user asks for an unseen version; a tag becomes a
version only if `tomato.toml` at that commit names the same seed and version; **a recorded version never changes, a moved tag is refused and flagged, a
deleted tag removes nothing** (D167a); that abuse is met by **Turnstile (web) or a proof of work (command line) behind one function, 25 seeds per account,
and manual verification beyond that, never storing ID images** (D168a); and that **limits, intervals and caps are settings, not part of the 1.x promise**
(D169a). **`docs/seed-registry-architecture.md` is the architecture and build plan of the service** (components, D1 schema, read path, write endpoints,
the tag poller, the verifier, keys, backups, the reviewers' page, privacy, the staged plan, the build briefs and the open questions). Sections 1.3, 9, 10,
12, 15, 17 and 19 below are changed to match; where the two documents differ, the architecture document is the newer.

**Update, 2026-11-29 (D170a to D176a): providers, security rules, a transparency log, mail, notices, the schedule and the seed page.** Davis decided that
the registry offers **optional sign-in with GitHub, GitLab, Google, Apple and Microsoft** besides the email link and passkeys, each switched on by a setting,
behind one provider interface with a generic OpenID Connect adapter as the base; the **username, not the provider, is the owner**, and only the provider's
stable id and verified email are stored, never its tokens (D170a); a set of **hard security rules** in every build brief (no passwords; random credentials stored
only as hashes; emails never in logs; secrets only as Worker secrets; HTTPS, strict cookies, CSRF, strict CSP, rate limits, an append-only audit log, encrypted
backups), a final **audit stage** by an independent agent, and a second human's review of the sign-in code before launch (D171a); an **append-only Merkle
transparency log** of every version, yank and takedown, with a signed head, **inclusion and consistency proofs** and `tomato seed verify OWNER/NAME@VERSION`, the
proof format not being promised (D172a); **mail through Cloudflare Email Service** behind the `Mailer` interface (D173a); **owner notifications by email**
(D174a); **every listed seed polled at least once a day, and refreshed in the background when a stale seed page is viewed** (D175a); and a **seed page** with
`SEED.md` or else `README.md` as its text per version, and no download counts (D176a). Sections 1.3, 9.3, 9.4, 9.9, 12 and 19 below are changed to match, and
`docs/seed-registry-architecture.md` sections 24 to 28 carry the detail.

## The requirement

Davis wants to share Tomato code the way other languages share packages, with these decisions already taken:

- A package is called a **seed**. (`basket` was considered; it is kept for a bundle or workspace of seeds, section 16.)
  `tomato seed add owner/name`.
- Names are `owner/name` from day one. There are **no flat global names**, so nothing can be squatted the way names on PyPI and crates.io
  are. **The owner is a registry username** (D157a): `dave/thing` is the seed `thing` of the account `dave`.
- **Nothing depends on GitHub.** The registry is a Cloudflare Worker with its own accounts, sign-in and tokens; no sign-in, repository check or
  review step needs GitHub, GitLab or any other host. **Seed code stays where its author keeps it**, on any git host (self-hosted, Gitea,
  GitLab, Codeberg, Sourcehut, plain ssh or https); **the registry stores only a pointer** (URL, commit, content hash) and the seed's
  metadata. A host is storage, never an identity.
- **Using a seed needs no account.** Reading the index, `tomato seed add`, `install`, `search` and `info` work for anyone. An account is for
  **publishing, yanking, endorsing and asking for a short name**.
- **Listing is automatic for an account holder** under the rising-bar policy (section 18): publish a version and, when the automatic checks
  pass, the seed is in the index. No person decides it.
- **Short names** (`tomato seed add json5`) are **requested and approved through the service**: a request from the web form or the command
  line goes to a reviewer queue, and a reviewer (at first Davis) usually accepts (section 9.8 and 18.9).
- **A seed that is not in the index is unlisted.** Using one needs an explicit flag and the full git URL: `tomato seed add --unlisted --git URL`.
  A bare `owner/name` that the index does not have is refused with one line that says how to add it; **host shortcuts** (`gh:`, `gitlab:`,
  `codeberg:`, `srht:`) name **listed** seeds only; the `# seeds:` header of a single file follows the same rule (section 1.7).
- Users do not type long names every day: short names come from a local alias layer and, for a listed seed a reviewer gave one, from the
  registry; `tomato.lock` pins what was chosen.
- The manifest is `tomato.toml` and the lockfile `tomato.lock`, with content hashes. Configuration in general is TOML
  (the huge-float limits were its first user, D77g: `[limits]` in `tomato.toml` and `config.toml`, fixed constants since D161a; section 13).
- Written policies: no squatting, a way to reclaim abandoned work, yank instead of delete (section 17).
- **`tomato run` and `tomato build` never fetch** (D117a): only `tomato seed add`, `install` and `registry update` use the network, and a
  missing seed is an error that says to run `tomato seed install`. A single `.tom` file names its seeds in a header line,
  `# seeds: dave/thing>=1.2` (section 5).
- **The index can be mirrored by anyone**: it is a few static files, signed once by the registry, so a mirror on any web server or a disk
  gives the same answers and a client trusts the signature, not the place (section 9.4).
- **Homebrew-like use (2026-11-26):** any listed seed is usable as `owner/name` at once, with no approval; the listing starts with **no
  requirements** beyond structural validity, and requirements are raised over time by a versioned policy, never in a way that breaks a lock
  (section 18).

The service's address is `https://seeds.tomatolang.com` and the site's is `tomatolang.com`; the index location is a setting (section 13), so a
company or a mirror can use its own.

## Recommendation in short

1. **The registry is a service with its own accounts; the username is the owner.** An account has a unique, immutable, lowercase username
   (`dave`), an email, optional passkeys and API tokens. Names stay `owner/name`, so a name can only be taken inside one's own username; the
   one shared namespace is the usernames themselves, protected by a lookalike rule and reserved words (section 1).
2. **Sign-up and sign-in are by email link and, recommended, a passkey; the command line uses API tokens** created on the website or by a
   device-login flow. No passwords. **Optional extra ways in: GitHub, GitLab, Google, Apple and Microsoft** (D170a), none required (section 1.3).
3. **Ownership of a repository is shown by a two-way link, never by a host's login.** The registry's entry points at the repository; the
   repository's own `tomato.toml` at the published commit must name the same `owner/name`, and the registry's verifier reads it. `tomato seed
   info` shows both ends (section 1.4).
4. **The index is a small set of static files, signed once.** A Cloudflare Worker writes accounts, seeds and versions to **D1**, a verifier checks
   each version's source, and a generator writes the index as immutable **pieces** (tar files of TOML, in **R2**) plus a tiny signed **head**.
   Reads are cacheable `GET`s that never touch the database (sections 9.2 and 9.3).
5. **One registry key signs the head; clients take the key from their own settings.** A mirror is any host that serves the same bytes, and a
   hostile mirror can only serve an old copy, which the head's serial number lets a client refuse (section 9.4). The per-statement owner and
   maintainer signatures of the git design are gone.
6. **`owner/name` is what is stored; short names only help typing.** `tomato.toml` and `tomato.lock` always hold the full `owner/name`; an alias
   is a shortcut in the user's own configuration, and a **short name** is a label a reviewer gives to one listed seed (section 1.7).
7. **A seed is plain Tomato source, pinned by a content hash**, found by git URL plus commit in the author's own repository. No install scripts,
   no build scripts, no native extensions (sections 6 and 8).
8. **Imports do not change.** A seed's module is imported with the existing `from name import x` or `import name`. The compiler learns one more
   place to look for a module file, after the project's own folder and before `std/` (section 5).
9. **Versions resolve by minimal version selection (MVS), not semver ranges** (section 4). The compiler has one flat module namespace, so a
   program can hold only one copy of a seed, and that is the case MVS handles best.
10. **`tomato seed` is part of the compiler's own program, written in Tomato** (D101a; section 14); a program can run `tomato seed ...` like any
    command (D117a). The registry service is a separate, small TypeScript program that is **not part of this repository's build** (section 9).
11. **Use is open, listing is a ratchet, unlisted is explicit.** Anyone uses a listed seed as `owner/name`. The listing starts with structural checks
    only and `policy.toml` raises the bar for **new** listings with a notice period (section 18). A seed outside the index is used with `--unlisted`
    and its full git URL. The two human powers are a **short name** and an **emergency yank**, both by a reviewer, both public (sections 9.8, 18.9).
12. **Stages** (section 15): the first three need no registry; the client is built (stage 4); the service is stage 5.

## What exists today

Read from the source (nothing here is new behavior):

- **Imports are by a single identifier.** The parser (`compiler/src/parser.tom:340-351`) reads `from NAME import a, b`
  and `import NAME` with `NAME` one token. There is no dotted name, no string path, no `as`, and no re-export
  (D24b and D24c in `docs/decisions.md` leave aliases and re-exports open). `import m` makes `m.x` a single `NAME`
  token through `qualify` (`parser.tom:227`).
- **Modules are found by name only, through two places.** `read_module(dir, std, name, line)`
  (`compiler/src/compiler.tom:12774`) opens `{dir}{name}.tom` (`dir` is the folder of the main program) and, if that
  fails, `std_path(std, name)`. A project's own file therefore **shadows** a standard module of the same name, with no
  warning. On failure the error lists the standard modules (`std_modules()`, line 12765).
- **One program holds one copy of each module.** `load_items` (line 12852) keeps a `loaded` list by module name, loads
  each module once, and places a module's declarations after those of the modules it imports. Declarations are keyed
  `module.name` (`key_of`, line 12296), the main program and `builtin` being plain. Two different files that are both
  called `json5` cannot coexist in one program.
- **`dir` is always the main program's folder**, not the importing module's: a module imported from the project folder
  finds its own imports there too. There is no subfolder lookup.
- **The compiler is a whole-program compiler of text**: `tomatoc FILE ENTRY STD MODE` prints LLVM IR; there is no
  separate compilation, no object or interface file, and warnings are collected per module (`collect_warnings`,
  line 12805), shown as the file name `{module}.tom` (`source_path`, line 12815).
- **`!name(...)` foreign declarations exist only in std modules** by convention (D27b; `docs/next-features.md` says "FFI
  exists as `!name(...)` declarations in std modules only"). There is no compiler check that forbids them in a user module, and
  none is wanted (except for the runtime's `tomato_*` functions, D112a: E611 outside `std/`, E612 for a seed): Davis's decision (D94b, a default he leaned to, "like in Python you can have C") is that a seed **may** use
  them. Sections 8 and 11 say how that is made visible instead.
- **The `tomato` command is a POSIX shell script** (`native/tomato`) that calls `bin/tomatoc`, then clang. `tomato update`
  already downloads over https only, with a pinned sha256 (`curl_safe`, `native/tomato:52-55`), using `curl`, `tar` and
  `shasum`/`sha256sum`.
- **The standard library could not start a process when this was written** (it can now: `sys.run`, D98a, and `sys.run_async` and `sys.spawn`, D98b, 2026-11-27). `std/os.tom` has files, folders, environment and `stat` (with a
  `mode`); `std/sys.tom` has argv, exit and `run`. `std/toml.tom` (TOML v1.0.0),
  `std/hashlib.tom` (sha256 in Tomato) and `std/requests.tom` (libcurl through `dlopen`, native only) exist.
- **The browser** (`site/wasm/tomato.js`) has a fixed list of standard modules and no project folder; its `compile`
  takes an optional `extra` map of module files (the command-line repl uses it). Programs on the website cannot import
  their own modules today, and a seed would not change that until stage 7 of section 15.

## Vocabulary

| Word | Meaning |
| --- | --- |
| **seed** | a package: a folder of `.tom` files plus a `tomato.toml` with a `[seed]` table (the manifest's tables: section 2) |
| **account**, **username** | a person's or organisation's sign-in at the registry, and its unique, immutable, lowercase name (section 1.2) |
| **owner** | the username a seed is published under: `dave` in `dave/thing` (D157a) |
| **reviewer** | a person the registry's administrators have made one (at first Davis): decides short names, may hide a version with an emergency yank (listing-only), suspends an abusive account; section 9.8 and 18.9.3 |
| **registry** | the service (a Cloudflare Worker with D1 and R2) at `seeds.tomatolang.com`, or another one a user names (section 9) |
| **index** | what the registry publishes: a signed `head.toml` and pieces of TOML files, readable by anyone from any mirror (section 9.3) |
| **version entry** | the registry's record "version V of owner/name is commit C of git URL U with hash H" |
| **pin** | the opaque mark of an owner in the index that changes when control of the account moved by a reviewer's act; `tomato.lock` keeps it (section 1.5) |
| **listed**, **unlisted** | in the index (and so found by `add owner/name`), or not (added with `--unlisted` and a full git URL, section 1.7) |
| **store** | the user's local, content-addressed folder of fetched seeds (`~/.tomato/seeds/`) |
| **test seeds** | `[test-seeds]` in `tomato.toml` (D94b): seeds used only by `tomato test`; `[seeds]` is for every build |
| **build table** | `[build]` (defaults) or `[build.ENTRY]` in a project's `tomato.toml`: `mode` and `output` of one entry point's build; the flags win |
| **project** | a folder with a `tomato.toml` that has a `[project]` table (a program that uses seeds) |
| **basket** | reserved for a bundle or workspace of seeds in one repository; not designed here (section 16) |

## 1. Names, accounts and ownership

### 1.1 What changed, and what it costs

The git design made the owner something a program could prove with no one's help (a domain, or a handle a maintainer granted), kept the
registry untrusted, and signed every statement with the owner's key. Davis replaced it (D157a): the registry has **its own accounts**, so the
owner is a username the registry vouches for, and the registry is trusted to say who owns what. Said plainly:

| | Git design (D117a to D148a) | Service with accounts (D157a) |
| --- | --- | --- |
| Who an owner is | a domain that serves a key, or a handle a maintainer granted | a username on the registry |
| What proves it | the owner's key, checked by every client | the registry's key signs the index; the registry checked who signed in |
| Getting an owner | a domain (money) or a reviewed pull request | sign up (an email, a minute) |
| Lost key | re-root with a delay and a veto | email, passkey or recovery codes; a person for the rest (section 1.6) |
| Trusted to be honest | nobody but the owner's key and domain | the registry and its signing key, for who owns a name and what is listed |
| What a bad registry can do | hide, replay an old state | also publish a version under a name; the lock's hash still pins what is already used |
| Needs | a git host and a bot | a Worker, a database, an email sender |

What the registry **cannot** do to a user who already locked a seed does not change: the lock holds the content hash, and a build checks it.
What a compromised registry **can** do is serve a new version of a seed for a **new** `add` or an `update`, which is why `update` stops
when an owner's pin changed (section 1.5), and why the head is signed by a key that is kept off the web path as far as possible (section 9.4).
This is the same trust a user already gives PyPI, crates.io and npm; the difference from the earlier design is stated, not hidden.

### 1.2 Usernames, seed names and what is reserved

- A **username** is `[a-z][a-z0-9-]{1,31}`: lowercase ASCII letters, digits and hyphens, 2 to 32 characters, starting with a letter. It has **no
  dot**, so `owner/name` splits on the one slash and a username never looks like a host name. It is **not** `local`, `std` or `tomato`, not a
  std module name or one std keeps (`std/reserved.txt`), and not a word the service keeps (`admin`, `api`, `www`, `seeds`, `registry`,
  `support`, `security`, `root`, ...: the list is a setting of the service, section 9.8). *Decided for the shape:* it is the handle shape of
  D124a, built; the rest is proposed.
- **Usernames are immutable and never reissued.** There is no rename. An account that is deleted or banned leaves its username as a tombstone
  that nobody can take (a reissued username would let a stranger become `dave/*` under every project that names it). To move, create a new
  account and publish a `[moved]` notice (section 1.5).
- **The lookalike rule.** Two usernames have the same *skeleton* when they are equal after lowercasing, `0`→`o`, `1`→`l`, `rn`→`m`, `vv`→`w`
  and dropping hyphens. A sign-up with the skeleton of an existing username (or of a reserved word) is **refused** with a message that says
  to choose another. A sign-up one edit away from an older username is **allowed and flagged**: the index marks the newer owner
  `similar = "older"` and `tomato seed add` prints a warning with both ages (section 18.7), and the sign-up shows in the reviewers' queue.
  (This is the first-come namespace that the git design avoided by using domains; it is the price of one-minute sign-up, and it is
  bounded by the reviewers' power to reserve a name for its real holder, section 9.8.)
- A **seed name** is `[a-z][a-z0-9_-]{0,63}`. Two names in one owner are the same name when `-` is replaced by `_` (`json-5` and `json_5` cannot
  both exist), and the name with `-` turned into `_` is the seed's **module name** stem (section 5), so it must be a valid Tomato identifier.
- A name that is also a standard module (`json`, `math`, ...: `std/reserved.txt`) is refused for every owner, and so is anything beginning
  `std_` or `builtin`, so today's imports never change meaning when a seed appears (section 5). Built: D115a, `compiler/src/modnames.tom`.
- `owner/name` in text has exactly one slash, so it splits unambiguously. An owner part that has a dot (the form of the git design) is **not an
  owner**: `acme/json5` is refused with a line that says owners are usernames now.

### 1.3 Accounts: sign-up, sign-in, tokens

**Proposed** (the details are the service's and may change; none of this is in the lock or the manifest):

- **Sign-up** is a web form: a username and an email address. The service sends a one-time link (valid 15 minutes, single use, stored hashed);
  clicking it creates the account, then asks for a **passkey** (WebAuthn, a discoverable credential) and shows ten **recovery codes** once.
  A Turnstile challenge guards the form (section 9.7; D168a), and a command-line client that cannot show one answers a proof-of-work challenge instead, behind one internal function (`docs/seed-registry-architecture.md` section 11). No password exists anywhere.
- **Sign-in** is a passkey, or a one-time email link when there is no passkey. A session is a `__Host-` cookie (`HttpOnly`, `Secure`,
  `SameSite=Lax`), stored hashed in D1, 30 days sliding.
- **Optional sign-in providers (D170a):** the registry can also offer sign-in with **GitHub, GitLab, Google, Apple and Microsoft** (not Discord or others now). Each is **off until a
  setting switches it on**, all sit behind one provider interface (a generic OpenID Connect adapter as the base), and **the registry username, not the provider, is the owner**. The registry
  stores the provider's stable user id and the verified email, **never its tokens**. An account may have several methods; an identity is linked only from inside a signed-in account or by a
  provider-verified email (never an unverified one; Apple only from inside an account); the last method cannot be removed; Turnstile and the 25-seed cap apply to provider sign-ups
  equally (architecture section 10.1 to 10.8).
- **Why none of them is required:** Davis's rule is that nothing requires GitHub, and a host login as the *only* way in would also make that host the
  identity. *Why email and passkeys:* email is the one recovery root every person has; passkeys give a phishing-resistant sign-in with nothing
  to leak; a password database is a liability the registry does not need. A further provider (any OpenID Connect issuer) is configuration plus a small adapter,
  one more way to reach the same account.
- **API tokens** are for the command line and CI. They are made on the website, or by `tomato seed login` (the device flow below), are
  `tsd_` and 32 random bytes in base32 (256 bits plus a checksum), **shown once**, and stored as a SHA-256 hash (as are session ids, email-link tokens and device codes: architecture section 25). A token has **scopes**
  (`publish`, `yank`, `names` for short-name requests, `read-account`), an optional list of seeds it is limited to, an expiry (default
  one year, at most two) and a last-used time. At most 20 per account. A token can be revoked at any time, and a stolen token is limited by its scopes
  and seeds. Tokens are used as `Authorization: Bearer ...` over https only.
- **Device login.** `tomato seed login` asks the service for a code, prints `https://seeds.tomatolang.com/device` and a short user code, waits
  while the user approves it in a signed-in browser (the approval screen names the requested scopes), and stores the token it receives in
  `${TOMATO_HOME:-$HOME/.tomato}/credentials.toml` (mode 0600, one entry per registry name). `tomato seed login --token` reads a token
  from standard input instead, and **`TOMATO_REGISTRY_TOKEN` in the environment wins over the file** (CI). `tomato seed logout` removes the
  entry and revokes the token. A token is never written to `tomato.toml`, `tomato.lock` or the index.
- **What the registry keeps and shows.** Public (in the index): the username, the date the account was made, the owner's pin (section 1.5), a
  `similar` mark, and what the account published. **Private:** the email (never published, never in a log or an error message; used to send links and notices, and looked up by a keyed hash), credentials and
  recovery-code hashes, tokens' hashes, the stable ids and verified emails of linked providers, sign-in history. The registry sends no mail except links, security notices and the answers of
  reviewers.

### 1.4 How ownership of a repository is shown

The registry stores a pointer (`[[source]]`: a git URL and, for a repository that holds several seeds, a folder). The question "does this
account own that repository?" has no host-independent answer: a host login would make that host the identity (GitHub must not be needed), and
git has no accounts. The design therefore shows ownership as a **two-way link** that anyone can check, and never as a claim by a host:

1. **Registry to repository.** The seed's entry names the git URL; the account that made it is the owner of the entry.
2. **Repository to registry.** The seed's own `tomato.toml` at every published commit must say `[seed] name = "dave/thing"`, the same
   `owner/name` (section 2). **The verifier refuses a version whose manifest at that commit names another seed** (section 9.6). Only someone
   who can commit to a repository can put a name in it, so pointing `eve/thing` at `dave`'s repository fails while the repository says
   `dave/thing`; a fork that renames itself `eve/thing` is a different seed by a different person, which is what a fork is.
3. **The client checks it too.** When `add` or `install` fetches a registry seed, the repository's `tomato.toml` at that commit must name the same `owner/name`, the same version, the same `[seeds]` and the same modules as the registry's entry,
   or the fetch stops with E684 (built, D158a). **What the website shows** (proposed): the repository URL, the account and its age, `repository agrees: yes (the verifier read tomato.toml at 9f2c1d, which names dave/thing)`, the first and the
   latest listing date, and, as a **hint only**, whether the URL's host account has the same name as the username (`github.com/dave/thing` and `dave`): it is printed as `same name as the host's account` and is never a rule. `tomato seed info`
   shows the repository URL and the dates the index holds (built).

The remaining hole is plain: whoever signs up as `dave` first can list a seed named `dave/x` from a repository whose manifest says `dave/x`,
even if that repository is another person's. The defences are the same as for every first-come username (reserved names, the lookalike
rule, reports, the reviewers' power to reserve a name for its holder and to yank, section 9.8) plus **an optional proof for disputes**: a
reviewer may ask the account to put a challenge string, shown on its account page, in a file of the repository at a commit
(`.tomato-registry-claim`), which only someone who can commit there can do, and the answer is shown on the seed (`repository claim: verified
2026-12-03`). The challenge is a **proposal**, used for disputes, recovery (section 1.6) and, if Davis wants it, for short names; it is
never required to publish.

### 1.5 The owner's pin, `[moved]`, and what a lock pins

The index holds, for every owner, a short opaque **pin** (`pin = "p-4kq9x2"`, section 9.3). The pin **changes when control of the account
moves to someone else by an act of the reviewers**: an account recovery with no credential left, a transfer after a dispute, an adopted
abandoned name (section 1.6). It does not change on sign-in, on a new passkey, on a new email or on a new token. `tomato.lock` records the pin
of each registry seed's owner. `tomato seed update` stops with "the owner changed" (E686) when a new version's owner has another pin,
unless `--accept-owner-change OWNER` names that owner, which keeps the property of the git design that a stranger who ends up with a name
cannot reach existing users unseen. `add` of a new seed shows the owner's age and any `recovered` date.

A seed that continues under another `owner/name` carries `[moved] to = "other/name"` in its entry: a notice shown by `add`, `info` and
`outdated`, **never an automatic redirect**.

### 1.6 Recovery, abandonment, bans, and deletion

- **Lost passkey, email works:** an email link signs in; register a new passkey. **Lost email, passkey works:** sign in; change the email (the
  new address is verified, and the old one is told, with a 7-day window to cancel the change). **Lost both:** a **recovery code** (one-time,
  shown at sign-up) signs in. **Lost everything:** a request to `security@` or the support form. A reviewer decides with evidence (control of
  the email address, a challenge file in the seed's repository, section 1.4), waits **14 days** with notices to the old email and a public
  `recovered` date on the owner (section 9.3). During the wait, any signed-in session of the account may cancel from its account page.
  A transfer of control and a same-holder recovery that replaces a lost mailbox both require proof of a different mailbox by link.
  On completion the reviewer installs the proved address and revokes the old credentials and pending sign-in and address changes.
  The pin changes only when control moves to someone else (section 1.5). When the same holder keeps their mailbox, the existing credentials stay in place.
  A separate reviewer act reinstates a suspended account, when appropriate.
- **Abandoned and squatted usernames.** A name inside an owner can only be used by that owner. A username with **no seed and no sign-in for two
  years** may be released by a reviewer after two notices to its email, and a username that is **reserved for a real holder** (a project
  or a company, with the evidence a reviewer asks for) is given to them with a **new pin**. Both are public acts with a reason (section 9.8),
  both **hold the username for 90 days** before it can go to someone else (**proposed**), and neither touches a lock. A username with a seed that
  anyone uses is **never released**.
- **Bans.** An account that publishes malware or abuses the service can be **suspended** by a reviewer: it can no longer publish or sign in
  to change things, its existing versions stay as they are (a version is hidden only by a yank, section 17), and its username becomes a tombstone.
- **Deletion.** An account may delete itself only when it has **no listed seed**; otherwise the seeds are yanked first or moved. Its username
  becomes a tombstone (section 1.2).

### 1.7 Short names, aliases, and what is not in the index

The user's configuration (section 13) has an `[aliases]` table; `tomato seed alias json5 acme/json5`, `alias --list` and `unalias json5` edit it.
**`tomato seed add json5` (a bare name, no slash) is resolved in this order, and `add` says which step answered:**

1. **The user's alias**, if there is one: it expands to the full name and proceeds as `add acme/json5`.
2. **The registry's short name** `json5` (section 18.9): the one listed seed a reviewer gave that name. Short names come only from the registry the
   user's configuration names, so a project cannot make a user's tool pick a different seed.
3. **Neither: the candidates list.** The client searches the index for seeds called `json5` and prints them (owner, first-listed date, versions),
   and stops with exit status 1; the user picks one by its full name or sets an alias. There is no popularity ranking and no default owner.

The manifest and the lock record the **full name** (`owner/name`), never the alias or the short name.

**Unlisted seeds (decided, D157a).** A seed the index does not have is **unlisted**. It can be used, but only deliberately:

- `tomato seed add --unlisted --git URL (--rev COMMIT | --tag TAG | --branch BRANCH) [--subdir DIR]` adds one by its **full git URL**. The flag says
  the user knows the seed is outside the registry's checks; `add` prints that the seed is **unlisted** (no registry vouches for it, no
  yank can reach it). `--git` without `--unlisted` is refused with a line that says to add it. `--path DIR` (a folder for development)
  needs no flag, since it names no registry seed. Unlisted seeds are allowed only in a project, never in a seed that is published (section 2).
- **A bare unlisted `owner/name` is refused.** `tomato seed add dave/thing` when the index has no `dave/thing` stops with one line:
  `dave/thing is not listed in the registry tomato; to use an unlisted seed: tomato seed add --unlisted --git URL --rev COMMIT`.
  It does not guess a host or look anywhere else.
- **Host shortcuts** (`gh:USER/REPO`, `gitlab:USER/REPO`, `codeberg:USER/REPO`, `srht:~USER/REPO`; D117a, section 6) are typing aids **for listed
  seeds only**. `tomato seed add gh:dave/thing` expands the shortcut to its URL and **looks for a listed seed whose source is that
  repository**; if there is one it is added exactly as `add dave/thing` would be (a shortcut with `--rev`, `--tag` or `--branch` is refused:
  versions come from the registry, `add dave/thing@1.2.0`); if there is none it is refused with the line above. A shortcut never makes an unlisted seed.
- **The `# seeds:` header of a single `.tom` file follows the same rule** (section 5): its entries are listed seeds, `owner/name>=VERSION`; an entry
  the index does not have is refused with the same one line, and there is no header form for an unlisted seed in this version (a program that needs
  one lives in a project, where `--unlisted` records it). The grammar for an explicit unlisted entry in a header is open (section 19).

### 1.8 What remains, honestly

| Risk | What reduces it | What is left |
| --- | --- | --- |
| **Squatting a username** | immutable, never reissued; reserved words; the lookalike rule; reviewers reserve a name for its holder; email and Turnstile on sign-up; a rate limit per address | a person who signs up as someone else first, until a reviewer acts. First come is back at the owner level, deliberately |
| **Squatting a seed name** | cannot happen inside an owner (names are `owner/name`); a short name is decided by a person | nothing new |
| **Typosquatting**, `acrne/json5` | the full name stored once and never retyped; owner age and `similar` shown at `add`; the skeleton rule refuses the clear cases | a user who types the wrong owner the first time and does not read the summary |
| **Spam and flooding** | email-link sign-up, Turnstile, per-address and per-IP limits, new-account quotas that rise with age (section 9.7), a verifier that rejects empty or hostile seeds, reviewers' suspend | an attacker who spends real effort on many addresses |
| **Malware** in a seed | no code runs at install; hash pins; the owner's yank and a reviewer's **listing-only** emergency yank; reports (section 17) | a bad version already locked still builds (D117a), and a malicious *owner* stays an owner until suspended |
| **An account taken over** (email or token stolen) | passkeys, token scopes and seed limits, the 7-day email-change window, a notice to the email on every new token or publish from a new token, `update`'s pin check | a thief with a publish token can publish a new version; users who `update` get it. Yank and suspend are the answer |
| **The registry is compromised** | the head's signing key is kept as a Worker secret that can only sign heads, a second key held offline can rotate it (section 9.4); locks pin hashes; a mirror and a serial number expose a rolled-back index | a new `add` or `update` from a compromised registry can bring in what the attacker published; this is the trust any registry has |
| **Abandonment** | not detected | consumers see the last version date in `tomato seed outdated` |

## 2. The manifest: `tomato.toml`

**Built (D95a, 2026-11-26): this section's reader, the `tomato` check, `[build]` and path seeds; see `docs/manifest.md` for what the
code does today** (the registry, git, the store and everything that needs them are not built).

One file for a seed and for a project (decisions D92a, D92c and D94b, 2026-11-26 and 27; D94b replaced D92b's per-entry tables). A folder has **either** `[seed]` (a published
package) **or** `[project]` (a program that uses seeds), never both. Keys with a `/` are quoted, as TOML requires.

```toml
# a seed that is published
[seed]
name = "acme/json5"           # owner/name
version = "1.2.0"                      # MAJOR.MINOR.PATCH, optional -pre.N
tomato = "0.52"                        # the oldest compiler that builds it
description = "JSON5 reader and writer"   # optional
license = "MIT"                        # an SPDX id
modules = ["json5", "json5_pretty"]    # optional: all of src/*.tom otherwise (section 5)

[seeds]                                # a minimum version of each seed it imports from
"other/strutil" = "0.4.1"

[test-seeds]                           # only `tomato test` in this seed reads it (D94b)
"other/fixtures" = "1.0.0"
```

```toml
# a project: a program that uses seeds
[project]
name = "todo-app"
version = "0.3.0"
tomato = "1.0"                         # the oldest compiler that builds it

[seeds]                                # packages and their minimum versions
"acme/json5" = "1.2.0"
"dave/scratch" = { git = "https://git.example.net/dave/scratch.git", rev = "9f2c...40hex" }   # unregistered; also tag = "v1" or branch = "main" (what `seed update` follows) and path = "seeds/scratch" (D103a)
"local/thing" = { path = "../thing" }                                                                  # unregistered

[test-seeds]                           # only `tomato test` reads it (D94b)
"other/fixtures" = "1.0.0"

[build]                                # defaults for every build (D92c)
mode = "release"

[build.main]                           # only when building entry `main`
output = "bin/todo"

[build.test]
mode = "debug"

[seed-store]
vendor = "vendor"                      # use ./vendor instead of the store (section 6)
```

Rules:

- `[seed]` has `name`, `version`, `tomato`, and optionally `description`, `license` and `modules`. (All three are optional;
  `description` and `license` are rewarded by the listing score of section 18.) `[project]` has `name`, `version` and `tomato`.
- **The layout (D94b).** In every project and every seed the code is in `src/`, the tests are in `tests/`, what a build writes
  is in `builds/`, and `tomato.toml` is at the root. A project's program is `src/main.tom`; a seed's modules are the `.tom` files
  directly in `src/` (the lookup inside `src/` is flat, section 5). `tests/` and `builds/` are never part of a build, and a
  top-level `builds/` is left out of a seed's content hash (section 6) and of git (`tomato init` writes the `.gitignore`).
- `[seeds]` lists the seeds used by every build. `[test-seeds]` (D94b, which replaced D92b's per-entry `[seeds.ENTRY]` tables)
  lists those only tests use, in the same forms; there is no `[dev-seeds]`. A table below either one (`[seeds.test]`) is an
  error that points at `[test-seeds]`. A requirement
  `"acme/json5" = "1.2.0"` means **at least 1.2.0, and the same compatible line** (section 4). There is no range
  syntax, no `^`, no `<`.
- **Which tables a build reads.** `[seeds]` always, and `[test-seeds]` too when the build is for tests: `tomato test` asks for it,
  and the option `--test-seeds` of `run`, `build` and `compile` does the same by hand.
- **The same seed in two tables** (`[seeds]` and `[test-seeds]`): the higher minimum wins; if one table says
  `git` or `path` and the other a version, or the two forms differ, it is an error.
- **A published seed's `[test-seeds]` is read only by `tomato test` inside that seed**,
  never by a user of the seed and never in the index entry. The rule that `git` and `path` need a project holds for it too.
- The `git` and `path` forms are **unregistered** (a `git` form is an **unlisted** seed, added with `--unlisted`, section 1.7). They are accepted only in a project, and the verifier
  rejects them in a seed that is published: a registered seed depends only on registered seeds, so the index is closed under its `[seeds]` and a
  seed's graph can always be resolved from the index.
- `tomato` is also a minimum (`tomato version` is compared; an older compiler stops with a clear message).
- **Build tables (D92c).** `[build]` holds defaults for every build and `[build.ENTRY]` (`[build.main]`, `[build.greet.loud]`)
  holds the settings of one entry point, with the dotted names of the `@` markers. 1.0 has **two
  keys only**: `mode` (`"debug"` or `"release"`) and `output` (a path; in the file it is relative to the project folder, an `--output` flag is relative to where the command runs; the agent's choice, not yet confirmed by Davis). `target` (`native`,
  `wasm`, ...) is **reserved** and not accepted yet: it waits until a WebAssembly build from a project is real. An unknown
  key in the bare `[build]` and in every `[build.ENTRY]` is an error, and so is a reserved one, with a message that says so. A `[build.ENTRY]` that names no entry (`[build.mian]`) is a valid table, so `tomato seed check` should warn about it (not built). `tomato build` builds `src/main.tom` with every entry in the program, and `tomato build --entry ENTRY` a program with that one entry (D94b: the entry is no longer a word of the command). `tomato run` and `tomato test` read the same tables for the entry
  they compile (`tomato test` is entry `test`, so `[build.test] mode = "debug"` applies to it) and use `mode`; `output` matters
  only to `build`. (That `run` and `test` read the tables is the agent's reading, not yet confirmed by Davis.) Precedence for one build, highest first: the flags `--mode` and
  `--output`, then `[build.ENTRY]`, then `[build]`, then the built-in default (`debug`, and the output path the front end
  picks today). A table applies to entry `x` if it is `x` or a prefix of it (`[build.test]` covers `test.parse`), and the
  most specific table wins, key by key. The tables **below** `x` are not used: `mode` and `output` hold one value per build.
  (So put `output` in the exact entry's table; one in a prefix table gives every entry below it the same path.) `[build]` is read
  only in a project's `tomato.toml`, **never in a seed** (neither a seed that a project uses nor a seed's own manifest;
  a seed's `[build]` is ignored, so `tomato build` in a published seed's folder uses the flags and the built-in defaults; unconfirmed), the same rule as `[limits]` (D92a item 6). The user's `config.toml` may hold `[build] mode` as the lowest default (D99a, 2026-11-27; easy to change); `output` and `[build.ENTRY]` only in a project.
- Unknown top-level tables are an error, not ignored, so a typo in `[sedes]` is caught (a typo in a `[build.ENTRY]` name is a valid table). `[limits]` is
  **reserved** for the configuration work (section 13), `[build]` is defined above, and `[seed-store]` holds the project's
  vendor folder (the former `[seeds] vendor`; `[seeds]` is now only the list of seeds).
- In a **seed that is used**, only its `[seed]` and its `[seeds]` are read (not `[test-seeds]`). Its other tables (settings, `[limits]`, `[build]`) are
  ignored: a library cannot change how the program that uses it is built or limited.

## 3. The lockfile: `tomato.lock`

Written and rewritten only by `tomato seed`, sorted by name so diffs are small, and **committed** by projects. It holds
everything needed to rebuild and to check the sources, and nothing that is a preference.

```toml
# tomato.lock: generated by `tomato seed`, do not edit
version = 1
index = "tomato"                        # the registry's name in the user's config, not its URL

[[seed]]
name = "acme/json5"
version = "1.2.0"
source = "registry"
git = "https://git.example.net/acme/json5.git"
commit = "9f2c1d...40hex"
hash = "sha256:ab12...64hex"
pin = "p-4kq9x2"                       # the owner's pin in the index when this was locked (section 1.5)
modules = ["json5", "json5_pretty"]
seeds = ["other/strutil 0.4.1"]

[[seed]]
name = "other/strutil"
version = "0.4.1"
source = "registry"
git = "https://git.other/strutil.git"
commit = "..."
hash = "sha256:..."
key = "SHA256:..."
modules = ["strutil"]

[[seed]]
name = "other/fixtures"         # only in [test-seeds] of this manifest
version = "1.0.0"
source = "registry"
git = "https://git.other/fixtures.git"
commit = "..."
hash = "sha256:..."
key = "SHA256:..."
modules = ["fixtures"]
test_only = true

[[seed]]
name = "dave/scratch"           # unlisted: not in the registry, added with --unlisted
version = "0.0.0"
source = "git"
git = "https://git.example.net/dave/scratch.git"
commit = "9f2c...40hex"
hash = "sha256:..."
modules = ["scratch"]
```

- **The hash is the content hash of section 6**, not the commit's hash. A git commit id is sha1 and is no defence
  against a collision or a rewritten history; the content hash is sha256 over the files.
- **`path` (built, D103a)** is the folder of the repository that holds the seed, for a git source whose repository holds several seeds (section 6): the lock keeps it beside `git` and `commit`, the hash covers the files below it only, and the
  manifest's `{ git, rev, path }` says it. It is the `path` of the `[[source]]` statement of the index (section 9) for a registered seed, and the one thing here that changes what a `git` and `commit` mean, so **the lock's format
  version is 2 when (and only when) an entry has it**: a Tomato that reads version 1 only stops with "not version 1 or 2" instead of hashing the whole repository, and every lock that needs no path stays version 1 and byte for byte as before.
- `commit` and `git` are *where it came from*, kept so the source can be fetched again; the build trusts `hash`.
  If a host lost the repository, any copy that produces the same hash is the same seed.
- **`test_only = true`** (D94b, which replaced D92b's `entries`) appears only on a seed that only `[test-seeds]` lists. A seed that
  some `[seeds]` requirement reaches, directly or through another seed, has no such field. The lock holds all seeds, so
  `install`, `vendor` and `verify` cover every build.
- **`symbols`** (**built for local and git seeds, D101a**; the index listing's record of them is not) lists the `!name(...)` foreign symbols the seed's modules declare, as `tomato seed
  add` showed them and the user agreed to them (section 8). A new symbol in a later version is not in the list, so `seed add` and
  `seed update` ask again.
- `pin` records who the owner was: the owner's pin in the index when the entry was locked. `tomato seed update` refuses a new
  version of a seed whose owner now has another pin, unless told `--accept-owner-change` (section 1.5).
- A lock does **not** record whether a version is **yanked or unlisted** (by the owner, or by a reviewer's emergency yank,
  section 18.9.4): that is index data, and `run`, `build`, `install --locked` and `verify` ignore it, so a yank never changes
  what a lock builds.
- A lock does **not** record the URL of the index, the compiler version, or any setting. It does record the registry's
  *name* so a mirror under a different URL is the same registry.
- `tomato seed install --locked` fails if the manifest would produce a different lock. This is the CI mode.

## 4. Version resolution

### What the compiler forces

A program can hold **one copy of a module**, keyed by its name (section "What exists today"), and the name is the
seed's name. Cargo and npm solve "A needs json5 1.x, B needs json5 2.x" by linking both; Tomato cannot without new
language rules (renaming a module per importer). So resolution has exactly one outcome per seed: one version, or an
error. That decides the comparison.

### Compared

| | Minimal version selection (Go) | Semver ranges (Cargo, npm) |
| --- | --- | --- |
| A requirement means | "at least V" in a compatible line | "any version matching the range" |
| The result is | the **highest minimum** anyone asked for | the **highest version** satisfying every range (a solver) |
| Without a lockfile | same answer every time | answer changes when a new version appears |
| Solver | a fixed-point loop, about 100 lines | backtracking, or PubGrub, 1,000 lines or more |
| New versions | never picked up by themselves | picked up at the next resolve |
| Upper bounds (`< 1.5`) | cannot be written | can be written (and over-used: they create conflicts) |
| Security fixes | need an explicit `update` | arrive silently, and so do new compromises |
| Two incompatible lines | error | error (here), with one copy allowed |
| Needs the whole graph's metadata | yes: each version entry lists its seeds | yes |
| Trust in `owner`'s semver discipline | needed only when bumping | needed on every resolve |

**Recommendation: MVS.** In a world where versions are immutable and hash-pinned, a build that picks up code no one
asked for (ranges) is the wrong default; the lock then records *hashes*, not *choices*, which is a simpler job. It is
also the only one of the two whose solver is small enough to write, test and trust in Tomato.

### Rules

- **Compatible line.** Versions are semver 2.0.0. For major version 1 and up the line is the major number; for
  `0.y.z` the line is `0.y` (a minor bump in 0.x is a breaking change). Pre-release versions (`1.3.0-pre.1`) are never
  picked unless a requirement names one exactly. (The registry lists only the `-pre.N` form, D167a; a manifest may write another word, which the registry
  does not list.)
- **Resolution.** Start from the project's requirements. Repeat: for each seed, take the highest version required
  anywhere; add the requirements of **that version's entry** (listed in the index entry, so no source is fetched to
  resolve); until nothing changes. Two requirements on different lines of one seed are an error that names the
  chain of requirers on each side. Nothing is downgraded and nothing is searched.
- **`add`** picks the newest non-yanked version of the seed in the index and writes it as the minimum. **`update`**
  raises the minimum of the seeds named (or all) to the newest in their line and re-locks.
  (**Built without the index, D103a:** `update` of a git seed that follows a `tag` or `branch` moves the commit to where it points now and always writes the new content hash into the lock; there are no versions to compare, so a new version is shown, never refused.) **`install`** never changes
  versions.
- **Yanked versions** (section 17) are skipped by `add` and `update`, whoever yanked them: the owner, or a reviewer in an
  emergency (section 18.9.4). A requirement that names a yanked version still resolves to it, **and the build still
  succeeds**, so existing locks keep building (**D117a**: a reviewer's yank is **listing-only**). The warning appears
  wherever the local copy of the index is read: `tomato seed install`, `verify`, `outdated`, `tree` and `update` print
  `acme/json5 1.1.0 is yanked (security): reason` (a reviewer's yank says so). `tomato run`, `build`, `compile`
  and `test` never read the index (section 6), so they print nothing and are never stopped by a yank.
  **No yank, by anyone, stops `run`, `build` or `install --locked` of a seed already in the lock and the store.** The older
  rule that a `malware` yank is an error unless `--allow-yanked` is given is **replaced** by: an *owner's* `malware` yank makes
  `tomato seed install` and `add` **refuse to fetch that version into the store** unless `--allow-yanked` is given (a fetch
  is a decision to bring code in, which the yank answers; a build is not), and a reviewer's yank only warns. (**Proposed**,
  the one consequence of D117a that is not stated in it: the stop moves from the build, which no longer reads the index, to
  the fetch.)
- **`[test-seeds]`** (D94b) uses the same rules. `tomato seed install`, `add` and `update` run MVS once, over
  the **union** of both tables, and the lock holds that result: **one version per seed, the same for every build**.
  `tomato build`, `run` and `test` do not resolve again: the tables the build reads (section 2) only choose **which** locked
  seeds (and their dependencies) are compiled in, and the build checks that each has a locked version that meets the build's
  own minimum on the same line. So a test-only pin changes plain builds too: with `[seeds]` at 1.0.0 and `[test-seeds]` at
  1.2.0 the lock holds 1.2.0 and `tomato build` compiles 1.2.0. A seed in the lock only for tests is not compiled
  in. `[test-seeds]` never enters a dependant's graph.

### Consequences to accept

- A requirement in `[test-seeds]` on a **different line** of a seed (`[seeds]` at 1.0.0, `[test-seeds]` at 2.0.0) is the
  two-lines error of the union resolution, so it stops every `tomato build` and `run` of that manifest, not only `test`.

- You cannot say "not 1.4.2, it is broken". The answer is that 1.4.3 is published and you require it, or the owner
  yanks 1.4.2.
- Two dependencies on different major lines of a seed fail to build until one of them moves. In practice that
  pressure is on the seed authors, not on users, and it is cheap to explain in the error.
- Upgrades are explicit, so `tomato seed outdated` (newer versions, yanks, advisories, last-publish age) has to be good
  and is part of stage 4.
- If side-by-side majors are ever wanted, the Go answer (the major in the name: `acme/json5` for 1 and a new
  module name for 2) would work with this index without changes. Not designed now.

## 5. Imports in `.tom` files and the compiler

### What a seed's module is called

Seeds are imported exactly as today: `from json5 import parse` or `import json5` then `json5.parse(...)`. Nothing in the
parser changes. What makes that safe is a naming rule enforced by `tomato seed check` and by the index:

> A seed whose name is `owner/name` may contain only the module files `name.tom` and `name_*.tom` (with `-` in the
> name written `_`) in its `src/` folder.

So `acme/json5` provides `json5` and `json5_pretty`. Two seeds can collide in exactly two cases:

- **the same name under different owners** (`acme/json5` and `dave/json5`);
- **one name that extends another with `_`**: seed `foo` may ship `foo_bar.tom`, and a different seed `foo_bar` provides
  `foo_bar.tom` too. The same holds across owners for any such pair.

Both can be in the index, but **not in one program**: the resolver compares the module lists of every seed in the graph
and stops with "the seeds `A` and `B` both provide the module `M`" (the lock records each seed's `modules`, so this
needs no fetch). The registry cannot refuse the second one, since refusing would let the first claimant block the second
(first-come again), so the verifier only marks the overlap (`overlaps = "owner/name"` on the version entry; **proposed**) and
`tomato seed add` shows it. Seed authors avoid it by not shipping a `name_*` module that another registered seed is
called; `tomato seed check` warns when the local index has such a seed.

### How the compiler finds them

New lookup order in `read_module`, replacing today's two steps (**built, D95a**; the map is passed to `compile_module` as a list of
`module TAB file TAB label` lines made by `tomatoc` from `tomato.lock`, not as a file; the label, `name version`, names the seed in errors):

1. **The project's own file**: `{dir}{name}.tom`, as now, so a project can still shadow anything (as it can shadow
   `std` today). When a project file shadows a seed module, `tomato seed` prints a warning at install and check time. A
   project file that shadows a **std** module now gives a compiler warning too (**built, D115a**): once for each name in a
   build, at the first import of it, naming both, `# allow: module-shadow` silences it. A file with a name that is only
   *reserved* (`queue.tom`, `std/reserved.txt` lists it as `planned`) is allowed and silent; when std adds the module the file
   keeps shadowing it, with that warning, so no program changes meaning by std's addition.
2. **A seed module**, from a module map (below).
3. **The standard library**, as now.

A name present in both 2 and 3 (a std module added after a seed took the name) is a **compile error naming both**, not a
silent choice. The index prevents it ahead of time by reserving every std module name (section 1.2), and the project
that maintains `std/` checks a new module's name against the index before adding it.

The module map is a file of lines `module<TAB>path`, produced by `tomato seed` from `tomato.lock` and the store (or
`vendor/`) for the modules of the seeds in the lock. It is deliberately not TOML: the compiler is a Tomato program of
13,000 lines and should not grow a TOML reader. `tomatoc` gets one optional argument after `MODE`, the map's path
(`compile_module` gets the matching parameter; `compiler/src/ctool.tom` and the browser's `args` pass it or leave it
empty). No map means today's behavior exactly, so every existing program and test is untouched.

### What else the compiler must do for seeds

- **Name the seed in errors.** `source_path` (line 12815) shows `{module}.tom`; for a seed module it should show
  `acme/json5 1.2.0: src/json5.tom` so a user can tell their code from a dependency's.
- **Hide warnings from seeds.** `collect_warnings` runs for every module; lint warnings from code the user did not write
  and cannot change are noise. Show them only under a flag.
- **No check against `!name(...)` declarations** (D94b): a seed may use them. `tomato seed add` lists the symbols a seed's
  modules declare and asks once (section 8); the compiler needs no change for that.
- **Optional later: visibility.** `dir` is global, so a seed can import any module in the map, including a seed it did
  not declare. v1 only *checks* it, in `tomato seed check` by reading import lines; the compiler can enforce it once the
  map says which seed owns which module and which seeds a module may see (stage 7).

### A single `.tom` file: the `# seeds:` header (decided, D117a; the grammar is not)

A program that is one file, with no `tomato.toml`, names the seeds it needs in a **header comment line**, for example
`# seeds: dave/thing>=1.2`, and `tomato run` and `tomato build` read it. **Decided (D117a, question 3, the file half):** the line
is a comment, so a compiler that does not read it ignores it; and `run` and `build` still **never fetch**: a seed that is
missing from the store is an error that says `tomato seed install` (section 6). **Not decided and left to whoever implements
it, to be proposed first:** the exact grammar, the form for several seeds, and how the line meets a `tomato.toml` and the lock
(a project with a manifest ignores the line, or the two must agree; a lock for a single file). **Built (D124a, D148a):** a program in a project is checked against the project's lock; a program outside every project has its lock beside it, `PROGRAM.tom.lock`, written only by `tomato seed install PROGRAM.tom` (registry seeds, each with a minimum), and `run`/`build`/`compile` read it without fetching. The names in the line follow
the same rule as the manifest's: the full `owner/name`, never an alias or a short name (section 1.7). **An entry is a listed seed** (D117a, D157a): one the index does not have is refused with one line that says how to add it, and the header has no form for an unlisted seed in this version (section 1.7). New
import syntax (`from acme/json5 import parse`) and per-importer renaming stay open (question 3).

### What stays out

- **No import syntax with the owner** (`from acme/json5 import x`): a language decision, open question 3. `as` is
  built (D115a, 2026-11-27): `import json5 as j`, `from json5 import parse as parse5`, which resolve the two collisions of
  "What a seed's module is called" without renaming files (a program imports the module it wants under a name it chooses; two
  seeds that provide one module still stop `install`, E577, since one program holds one copy of a module).
- **No subfolders of modules.** The compiler's lookup is flat (inside `src/`), so a seed is flat too.
- **The browser** supports no project folder today, so seeds do not run on the website at first. Because a seed is only
  Tomato source, `extra` files already carry one: the playground could ship the lock's modules in the same way later
  (section 15, stage 7), with no runtime change.

## 6. Fetching, the content hash, the store, vendoring and offline use

### The content hash

The hash must not depend on git's object format, on archive formats, or on line-ending and `.gitattributes` filters.
Definition (**seed hash v1**): take the files of the seed's tree at the commit, under `path` if the source names one
(for a repository that holds several seeds; **built for git seeds, D103a**: the path is not part of the hash, so the same files in a folder or at a root hash the same); the tree must contain only regular files and directories (no symlink,
no submodule); sort the file paths bytewise (`/` as separator, no leading `./`); for each file make the line

```
<sha256 of the file's raw bytes, lowercase hex>␠␠<mode>␠␠<path>\n
```

where `<mode>` is `755` for an executable file and `644` for any other; the seed hash is `sha256:` followed by the
lowercase hex of the sha256 of the lines concatenated. (A **path** seed is a working folder, not a git tree: its `.git` folder and a
top-level `builds/` folder, what `tomato build` writes, are left out of the hash, D94b.) Raw bytes means the blob as git stores it, read with
`git cat-file`, never a checkout. The algorithm is small enough to cross-check in tests with `sha256sum`/`shasum` and a
loop, independent of the Tomato implementation.

**The service's second pin (D177a).** The definition above is unchanged. A registry service cannot download a large library, so it also records **git's tree oid** of the commit (it hashes every file and needs no blob to read) and records seed hash v1 only for a tree small enough to read; an index entry of a large seed has a tree oid and no seed hash (`docs/seed-registry-architecture.md` 9.2 and question 43).

### Any git host

A seed's git URL is **plain data**. Nothing in the fetch, the hash or the lock knows which host it is: GitHub, GitLab,
Codeberg, Sourcehut, a self-hosted Gitea or `git daemon`, plain ssh, or a local folder all work, as long as `git fetch` of
the commit works over a protocol the hardened fetch allows (below). A seed is added from a host in four ways, and **the lock
always stores the real URL, the commit and the content hash, never a shortcut** (section 3):

1. a listed `owner/name` (`dave/thing`, section 1.2): the index entry holds the URL;
2. `tomato seed add --unlisted --git URL --rev TAG|COMMIT` (a seed the index does not have, a project only; section 1.7);
3. a **host shortcut** (**decided for 1.0**, D117a; **built D124a**, **changed by D157a**): `gh:USER/REPO`, `gitlab:USER/REPO`, `codeberg:USER/REPO`, `srht:~USER/REPO`,
   equal to the URLs `https://github.com/USER/REPO.git`, `https://gitlab.com/USER/REPO.git`, `https://codeberg.org/USER/REPO.git` and
   `https://git.sr.ht/~USER/REPO`. A shortcut is a typing aid **for a listed seed only**: `add` expands it and looks for a **listed seed whose source
   is that repository**, then adds that seed as `add OWNER/NAME` would; with none it is refused and says to spell the URL with `--unlisted`. It never makes an unlisted
   seed. The table is built in; the user's `[git-hosts]` is **not built**. The lock holds the owner's name, the URL and the hash, never the shortcut;
4. `--git file:///path` or `--path DIR`, a local repository or folder (`--git file://...` needs `--unlisted` too; `--path` does not), which the hardened fetch refuses unless the user
   types it (below).

### Fetching

**Built (D101a): the compiler does it, in `compiler/src/seedstore.tom`, starting `git` with `sys.run`; see `docs/manifest.md`.** The shell front end (section 14) was to do it, with `git` only, never a git library, and hardened: `GIT_ALLOW_PROTOCOL=https:ssh`
(`file` and the `ext::` helper protocol, which can run commands, are refused unless a user's own `--git file://...`
asks for it), no submodule update, no hooks, no checkout, no LFS; a URL that starts with `-` is refused; the fetch is
`git init` of a scratch repository, `git fetch --depth 1 URL COMMIT`, then `git ls-tree -r -z` and `git cat-file` of each
blob into a scratch folder with the mode from the tree. Fetching a commit by id works on hosts that allow it (most do);
a host that does not is reported with its error and `--rev` of a tag is the workaround. Paths with `..`, an absolute
path, a `.git` component, a name that collides with another when case is folded, or an entry over a size limit stop the
fetch.

Then `tomato-seed hash SCRATCH` computes the hash and compares it to the one in the lock (or the index entry). Only on
a match is the folder renamed to its place in the store. **Nothing that fails the hash is ever left where the compiler
can find it.**

### The store

`~/.tomato/seeds/` (`${TOMATO_HOME:-$HOME/.tomato}/seeds`; not under `native/`, which `install-native.sh` and
`tomato update` rebuild):

```
seeds/
  store/ab/12cd...64hex/      one folder per content hash: the seed's files, read-only by convention
  git/                        bare scratch clones, so an update fetches only new objects (a cache, safe to delete)
  index/<registry-name>/      the registry's index: `tree/` (the extracted pieces), `head.toml` and `serial`; refreshed by `tomato seed registry update`
```

A store folder is named by its hash and written once. Two projects using the same seed share it; nothing in it is ever
edited, so there is no "dirty store".

### Vendoring and offline

- **`tomato seed vendor`** copies every seed in the lock from the store into `./vendor/OWNER/NAME/` (the
  folder name is a setting, `[seed-store] vendor`) and writes nothing else; the lock is the same. With `[seed-store] vendor` set,
  the module map points into `vendor/`, `tomato seed verify` re-hashes it against the lock, and a project can be built
  on a machine with no network, no `git`, and no store. Vendored folders are meant to be committed.
- **`tomato run`, `build`, `compile` and `test` never use the network** and never fetch. They read the lock and the
  store (or `vendor/`), and if a seed is missing or the lock is out of step with `tomato.toml` they stop with one line:
  `run: tomato seed install`. Fetching and running third-party code in one command is the habit this design avoids
  (decision, open question 5). A program's `# seeds:` line (D117a, built D124a) is checked against the same lock and store and changes nothing about this: it names seeds and minimum versions, and the project says where they come from.
- **`tomato seed install --offline`** fails rather than trying the network; with a complete store or vendor folder it
  is a no-op check.
- The **source host disappearing** is the real offline risk of "source in the author's own repo": the store, a vendor
  folder, a mirror URL in the `[[source]]` statement, or a hosted service that keeps the archive by hash (stage 6) all
  restore it, because the hash, not the place, identifies the content. Until stage 6 the index cannot guarantee
  availability, and the doc says so to users.

## 7. Build reproducibility

A build's inputs are: the program, the compiler and runtime (`tomato version`), the standard library, the seeds (all
pinned by the lock to content hashes), the mode and flags, and the configuration that is baked in (the float limits of
the other TODO, if they are set at compile time). The lock removes the seeds as a source of change:

- the module set and its load order follow from the imports, and `load_items` already places modules in import order;
- seeds are read from content-addressed folders that a later fetch cannot alter;
- `--locked` (CI) and a vendor folder turn a stale or missing lock into an error instead of a resolve.

What is *not* claimed: I did not measure whether two builds of one program produce byte-identical binaries, only that
the same module set is loaded in the same order. Stage 2 adds a test that compiles one seeded program twice and compares
the IR (`tomato compile`), which is the part Tomato controls; the final link is clang's. Settings that change the
output (the limits, `--mode`) belong in the printed inputs of `tomato seed verify --inputs` so a CI log shows them.

## 8. Security

### What a seed can do

A seed is Tomato code that runs with the program's full authority: the language has no sandbox, and a seed may open
files, sockets and processes through `std`. **Hash pinning and signatures say "this is what the owner published", not
"this is safe".** What the design does remove:

- **No code runs at install.** There are no install scripts, build scripts, macros or post-fetch hooks, and fetching only
  reads bytes. Code runs only when a program is run.
- **Foreign declarations are allowed, and listed** (D94b; a default Davis leaned to, "like in Python you can have C", easy to
  change). A seed's modules may declare `!name(...)` functions, so they can call anything the runtime or the system provides.
  That is a real reach, so it is made visible: `tomato seed add` (and `update`) **lists the symbols** the seed declares and asks
  once; the answer is recorded in `tomato.lock` (`symbols`), so a new symbol in an update asks again, and the index listing
  records the symbols too. A seed still **cannot ship C or run build scripts in 1.0** (no install or build step exists, see above);
  shipping C sources or objects in a seed is open, after 1.0.
- **Dependencies are explicit.** Everything in a program comes from the lock, listed by hash.

### Threats

| Threat | Defence |
| --- | --- |
| A host serves different bytes than were published | the content hash in the lock; a mismatch is fatal and nothing is stored |
| A host rewrites history or deletes the repository | hash identifies content; store, vendor folder, mirrors; stage 6 archives |
| The index is altered (a bad copy, a hostile mirror) | the head is signed by the registry's key and the client checks it against keys of its own settings, then checks every piece against the head's hashes; what does not verify is never used. A hostile mirror can still serve an **old** index (hiding a yank or a version): the head's serial number lets the client refuse one older than it has seen (section 9.4); the lock's pins and `outdated` are the defence |
| Someone publishes as an owner | needs the account's sign-in (a passkey or an email link) or a token with the `publish` scope for that seed (section 1.3); a stolen token is limited by its scopes and seeds, and the owner and a reviewer can yank and suspend |
| An account or a token is stolen | revoke tokens, passkeys and sessions on the website; `yank`; the notice mails; the pin changes only when a reviewer moves control (section 1.5) |
| The registry itself is compromised, or its signing key leaks | the key is one secret that signs heads only; a second, offline key can retire it (section 9.4); hash pins keep every locked build; `update` stops on a changed pin. A **new** `add` or `update` can still bring in what the attacker published, which is the trust any registry has |
| A seed version is malware, illegal or leaks secrets, and its owner will not or cannot yank it | the **reviewers' emergency yank** (section 18.9.4): the version disappears from `add`, `update` and `search` and a public entry in the signed index says why. It is **listing-only**: it cannot stop a build that is already locked, and nothing is deleted. A user who has it in a lock learns of it at the next `install`, `outdated` or `verify` |
| A username is taken over after its holder leaves | usernames are never reissued; a recovery or a release by a reviewer is public, waits 14 days or 90 days, and changes the pin (section 1.6) |
| Typosquat | section 1.8: owner and age shown, skeleton rule, store the full name once; open |
| An **unlisted** seed (not in the index) is added by mistake or by a hostile README | `--unlisted` and the full URL are required, a bare name is refused, and a shortcut only names a listed seed (section 1.7) |
| Dependency confusion (a public seed shadows an internal one) | project files shadow seeds; unregistered git/path dependencies are explicit; a seed can only be depended on by its full `owner/name` |
| Hostile git URL (a command-running transport, a file path, an option) | protocol allow-list, `--` before the URL, no hooks or filters, size and time limits (section 6); the verifier fetches only https URLs of public hosts, with size and time limits (section 9.6) |
| Hostile tree (`..`, a symlink into the user's files, huge or case-colliding files) | the tree rules in sections 6 and 11 are checked before anything is written to the store |
| A poisoned lock in a pull request of the user's project | `tomato seed verify` and `install --locked` recompute the hashes; the diff of a lock is small and readable |
| An old, broken seed that never changes | `outdated` shows the last-publish date |

### Signing: what is built when

The *index* has **one signature, over its head** (section 9.3), made by the registry's key from the first release of the registry (stage 5). The client
checks it (stage 4, **built**) by running `ssh-keygen -Y verify` through `sys.run` (so it needs OpenSSH 8.0 or newer, present on macOS and on current Linux).
There are no per-owner signatures: who owns a name is the registry's word (section 1.1). A Tomato implementation of ed25519 verification (the
`int` type is unlimited, and the verification is a few modular exponentiations) would drop that dependency and make the
check work in the browser; it is a candidate later task, not a requirement. Signing the *seed's source tree* beyond the
version entry (signed git tags) is optional for authors and not checked.

### The release of the compiler is a separate trust root

`tomato update` trusts https plus one sha256 in `site/latest.json` and its archives are not signed (README, "Update
trust"). Seeds do not change that, and nothing in this design should make the seed registry's trust model look
stronger than the compiler's own.
## 9. The registry service and its index

**The client (section 9.3 and 9.4) is built (D158a). Everything else in this section is a proposal for the service, which is not built and not
deployed; no account, bucket, database or domain exists on Cloudflare.** The numbers are settings of the service and the shapes are a
starting point (Davis: freeze less). **The detailed architecture, schema, limits and build plan are in `docs/seed-registry-architecture.md`; where this
section and that document differ (sections 9.5 to 9.9 especially), that document is the newer** (D165a to D169a: versions come from git tags, which
the registry reads itself; the abuse controls; the cap and manual verification).

### 9.1 The shape

```
 browser ─── website, sign-in, tokens, short-name form, reviewer page ──┐
 tomato  ─── write API (Bearer token) ─────────────────────────────────┤        ┌─ D1: accounts, seeds, versions, queue, audit
 anyone  ─── GET /index/... (static, cached, no sign-in) ──┐           ▼        │
                                                           │      Cloudflare Worker ── Queue ── verifier (fetches the git source)
          Cloudflare cache ◄── R2: head.toml, head.toml.sig, pieces/*.tar ◄── generator (signs the head with the registry key)
```

- **One Worker** (`seeds.tomatolang.com`) serves the website, the write API and the reviewer page; the index is served from **R2** through the
  same hostname under `/index/` (the address is the client's `index` setting, so it can move to a bucket's own domain without any client
  change).
- **D1** (SQLite) is the source of truth for everything that changes. **R2** holds the published index and nothing else. A **Queue** carries
  work to the **tag reader** (it reads a seed's git tags, section 9.6), the **verifier** (a candidate version's source check) and the **generator**
  (the index files); **Cron Triggers** feed it (a tick every minute for the seeds that are due), as `docs/seed-registry-architecture.md` section 8 chooses.
- **Email** is sent by a provider's API (the provider is a setting; Cloudflare's own sending, once generally available, or a service such as
  Postmark or Resend): the Worker has no mail server and the registry sends only links, security notices and reviewers' answers.
- **Cloudflare Turnstile** guards sign-up, link requests and reports. **Cloudflare Access** guards the reviewers' page (section 9.8).
- The service is **TypeScript** on Workers. It is its own repository or folder with its own tests; this repository holds the client and the
  design. Davis can replace any part (another database, another host) without touching a client, because the client sees only the index and
  the API's shapes.

### 9.2 Storage: why D1 and R2, and not KV

| Need | Choice | Why |
| --- | --- | --- |
| Accounts, tokens, passkeys, seeds, versions, requests, audit log | **D1** | relational: a username and a `(seed, version)` must be **unique**, a version must be published once, a request must change state in one **transaction**, and the reviewers' queue is a query; D1 has time travel for restores |
| The published index (head, signature, pieces) | **R2** | strongly consistent for a new object, cheap for many reads, immutable objects named by hash, no egress fee; the head is the only mutable object |
| Reads of the index | **Cloudflare cache** in front of R2 | a read never reaches D1 or the Worker's logic; the head is cached for seconds, a piece for ever (section 9.3) |
| Sessions | D1 | revocable, and no second store to keep consistent |
| Rate counters | Cloudflare's rate-limiting rules, plus counters in D1 for per-account quotas | per-IP bursts are cheap at the edge; quotas must be exact |
| Serialising the generator | one row (`index_state.serial`) updated in a D1 transaction | no Durable Object is needed at this size; one can be added if a single writer becomes a bottleneck |

**KV is not used for state**: it is eventually consistent (a username taken at one place can look free at another), has no uniqueness or
transaction, and a write-heavy counter in it loses updates. It would be fine for a cache; the Cloudflare cache already is one. A publish is a
D1 transaction (the version row, the queue message) followed by the generator, which writes R2 and then flips the head; the head is written
**last**, so a client never sees a head whose pieces are missing.

### 9.3 The index: cacheable static files, signed once

The index is what a client reads, with no sign-in. Under the `index` URL (default `https://seeds.tomatolang.com/index`) there are three kinds of file:

| Path | What | Cache |
| --- | --- | --- |
| `head.toml` | the **head**: format, name, serial, time, and the list of pieces with their hashes | `public, max-age=30, stale-while-revalidate=300`, with an `ETag` |
| `head.toml.sig` | an SSH signature (`ssh-keygen -Y sign -n tomato-seeds-index-v1`) of the exact bytes of `head.toml` | as the head |
| `pieces/SHA256.tar` | a tar file (plain; the connection compresses it) of index files; the name is the hash of the bytes | `public, max-age=31536000, immutable` |

```toml
# head.toml
format = 1                         # the format of the index; a client that does not know it stops (E680)
name = "tomato"                    # the registry's own name
serial = 1042                      # 1 more at every change of the index; never lower, never repeated
generated = 2026-12-01T10:15:00Z   # the service's clock, display only
previous = "sha256:..."            # the hash of the previous head.toml: a chain a mirror cannot quietly cut (proposed; clients ignore it for now)

[log]                              # the transparency log (D172a): its size and root, covered by the head's signature; a client that does not know it ignores it
origin = "seeds.tomatolang.com/log"
size = 1042
root = "ab12...64hex"

[[piece]]
path = "pieces/ab12...64hex.tar"   # relative to the index URL
sha256 = "ab12...64hex"
size = 123456
```

**The files inside the pieces** (the **tree**; a client extracts every piece into one folder, and the files of two pieces never share a path).
There are **no per-statement signatures**: the head's signature covers the hash of every piece, and so every byte of the tree.

```
config.toml                      format = 1, name = "..."
policy.toml                      what listing requires, versioned (section 18.3); every requirement off at launch
owners/USER.toml                 [owner]: pin, created, similar (optional), recovered (optional)
seeds/USER/NAME.toml             [[source]], [[version]], [[yank]] and [moved]
names.toml                       [[name]]: the short names a reviewer granted, as they stand now
yanks.toml                       [[yank]]: the reviewers' emergency yanks (LISTING-ONLY), as they stand now
```

```toml
# owners/dave.toml
[owner]
pin = "p-4kq9x2"                   # changes when control of the account moved by a reviewer's act (section 1.5)
created = 2026-11-20T09:00:00Z     # the account's age, shown by `add`
similar = "dave1"                  # optional: the older username this one is within one edit of (section 1.2)
recovered = 2026-12-03             # optional: a reviewer recovered the account on this date (section 1.6)
```

```toml
# seeds/acme/json5.toml: current state, one table per fact, versions in the order they were published
[[source]]                          # the last one applies
git = "https://git.example.net/acme/json5.git"
path = ""                           # the folder of the repository that holds the seed ('' for the root)
mirrors = ["ssh://git@backup.example/acme/json5.git"]

[[version]]
version = "1.2.0"
commit = "9f2c1d...40hex"
hash = "sha256:ab12...64hex"        # the seed hash v1 of section 6
tomato = "0.52"
modules = ["json5", "json5_pretty"]
seeds = { "other/strutil" = "0.4.1" }
published = 2026-12-01              # the author's date, display only
listed = 2026-12-01T10:15:00Z       # when it entered the index: the service's clock
tag = "v1.2.0"                      # optional (D167a): the git tag the registry recorded this version from; clients ignore it for now
tag_moved = 2026-12-03              # optional: the tag was later seen on another commit; the registry kept the first one (D167a)
log = 311                           # optional (D172a): the position of this version's leaf in the transparency log; clients ignore it unless they verify

[[yank]]                            # the owner's yank, while it stands
version = "1.1.0"
kind = "bug"                        # bug, security or malware
reason = "returns wrong numbers for 1e400"
```

```toml
# yanks.toml: a reviewer's emergency yank, listing-only (section 18.9.4)
[[yank]]
seed = "acme/json5"
version = "1.3.0"
kind = "malware"                    # security or malware
reason = "exfiltrates ~/.ssh: see the advisory"
yanked = 2026-12-07
```

```toml
# names.toml: one short name for one seed (section 18.9)
[[name]]
name = "json5"
seed = "acme/json5"
granted = 2026-12-03
```

**Rules the client reads the index by** (so the service can grow without a format number):

- **State, not history.** A file says what is true now. A yank that was undone is gone; a short name that was released is gone. The history is the
  chain of heads and the service's audit log (section 9.8), which is why `serial` and `previous` exist.
- **A version is published once.** The service never changes a `[[version]]` after it is listed; a client that holds a version and sees it differ
  stops (E684). Unlisting a seed (the policy, section 18.3) removes its file and says so in the next head's serial; nothing locked breaks.
- **A transparency log sits beside the index (D172a).** `log/checkpoint` (a signed note), `log/tile/...` (the tree as static tiles) and `log/proof/...` (an inclusion proof for an entry and a consistency
  proof between two heads) are served under the same URL. The head's `[log]` table (size, root) is covered by its signature, so a client checks an entry with `tomato seed verify OWNER/NAME@VERSION` and checks that each new
  head extends the last one it saw, which makes a rewritten history show. **The exact proof format and paths are not promised** (architecture section 24).
- **A seed may carry an optional `[unreachable]` table** (`since`), which the registry writes after a repository has failed for a long time (D174a); it is listing-only, never removes a version and a client only warns.
- **Unknown fields and files are ignored**, so the service may add `[owner]` or `[[version]]` fields later (a README digest, a licence) without a
  new format. A field that **changes the meaning** of an old one needs a new `format` number, and a client that reads another number stops.
- **The listing is the index**: a seed in the index is listed; there is no `unlisted` state in the files (an account's seeds that have not
  passed the policy are in D1 only, with a status the account sees). `only_listed` is therefore gone.

**What a client does** (`tomato seed registry update`, built): fetch `head.toml` and `head.toml.sig` with `curl --proto =https` (a local folder or a
`file://` URL is read directly, for a mirror on a disk), **verify the signature against its own keys** (`ssh-keygen -Y verify`, OpenSSH 8.0 or
newer), refuse a head whose `serial` is below the one it holds, fetch the pieces and check each against its `sha256` (stage 10 adds local reuse of unchanged pieces),
extract them into a scratch folder with the careful `tarfile.extract` (no absolute name, no `..`, no link), check `config.toml`'s `format`, and
only then replace its local copy (`seeds/index/NAME/tree`). A failure at any step leaves the old copy working.

### 9.4 Signing, mirrors, and rolling back

- **The registry key.** One ed25519 key (OpenSSH format, as `ssh-keygen -t ed25519` makes) signs every head. **A client takes the keys from its own
  settings, never from the index**: the default registry's key ships with the release (the constant is empty until the service exists, so
  the default registry does nothing before then), and another registry's key is given at `tomato seed registry add NAME URL --key KEY`. More
  than one key may be listed, so a key can be replaced: the new release lists both, the service signs with the new one.
- **Where the private key lives.** The signing key is a Worker secret that can do one thing, sign a head. A second key, **kept offline**, is the one
  clients list as the long-term key when the service has one (**proposed**: the offline key signs a short statement naming the online key and
  its expiry, and the client accepts a head by either; not in the first release, which lists the online key). The honest statement: a
  compromised Worker can sign a head with an owner it should not have, and the defence is the lock's hashes and pins, the offline key's
  ability to retire the online one, and this paragraph.
- **The transparency log (D172a).** The signed head holds the size and root of an append-only Merkle tree (RFC 6962 hashing) whose leaves are every recorded version and every yank, unyank and takedown. A compromised key can append but cannot rewrite the past without a client or a mirror that kept an earlier head noticing: **a log detects a bad registry, it does not prevent one** (the lock's hashes do). The git copy of the index (architecture section 6.7) is a public copy of the log. Sections 24 of the architecture document.
- **Mirrors.** Anything that serves the same relative paths is a mirror: a web server, a bucket, a folder of files on a disk or a USB stick
  (`registry add NAME /path/to/index --key KEY`), a copy in a git repository. The client's trust is the signature, so a mirror needs no
  trust. **A mirror cannot forge, only be stale**: it may serve an old head. The client keeps the highest `serial` it has seen for a registry
  and **refuses a head below it** (`registry update --allow-older` accepts one on purpose, for a registry restored from a backup). The service
  also publishes `generated`; a client may warn when a head is much older than the clock says (proposed, not built).
- **A snapshot file.** The same bytes can be handed over as one file: `head.toml`, `head.toml.sig` and the pieces in a tar (`index-SERIAL.tar`),
  which `tomato seed registry add NAME ./index-1042.tar --key KEY` could unpack (**not built**: the client reads a folder or a URL; a tar of a
  mirror is one `tar -x` away).

### 9.5 The write API (proposed; the detail is in `docs/seed-registry-architecture.md` section 7)

JSON over https at `/api/v1/`, `Authorization: Bearer TOKEN` (or the session cookie from the website, which also needs a CSRF token). Every write
is **idempotent** with an `Idempotency-Key` header. None of it is read by the client; the commands of section 12 that call it (`login`, `publish`,
`refresh`, `yank`, `request-name`, `verify-request`) are **not built** in this repository (TODO), and the website does the same through forms.
**No endpoint takes a version, a commit or a hash from the client** (D167a): the registry reads them from git itself (section 9.6).

| Request | Scope | Does |
| --- | --- | --- |
| `POST /api/v1/seeds` `{name, git, subdir?, read?}` | `publish` | **lists** `OWNER/name` under the token's account with its source (a Turnstile or proof-of-work check, section 9.7; the account's seed cap); the registry reads the repository's tags at once. **Done once per seed** |
| `POST /api/v1/seeds/OWNER/NAME/refresh` | `publish` | reads the repository's tags **now** (`tomato seed refresh`; limited to once a minute per seed) |
| `POST /api/v1/ask` `{seed, version}` | none | **a user asked for a version the index does not have** (`add owner/name@VERSION`): reads that repository at once; one read per seed a minute for everyone, rate limited per IP |
| `PUT /api/v1/seeds/OWNER/NAME/source` `{git, subdir?, read?}` | `publish` | a new location, **allowed only if every recorded version's tag is found there at the same commit**, so a move cannot swap content |
| `GET /api/v1/seeds/OWNER/NAME` and `.../versions/V` | any, or none | the state: its tags and the reason for each (`listed`, `rejected` with the rule, `skipped_backfill`, `pending`) |
| `POST /api/v1/seeds/OWNER/NAME/versions/V/yank` `{kind, reason}` and `DELETE` | `yank` | the owner's yank, and its undoing |
| `POST /api/v1/names` `{seed, name}`, `GET`, `DELETE` | `names` | a request for a short name (to the queue), its state, and a release |
| `POST /api/v1/verification` | session or `read-account` | a request for **manual verification** to go past the seed cap (D168a) |
| `POST /api/v1/reports` `{seed, version?, kind, text, contact?}` | none (Turnstile, rate limit) | a report: malware, a leaked secret, a lookalike, a legal demand (section 17.10) |
| `POST /api/v1/device`, `POST /api/v1/device/token` | none | the device-login flow of section 1.3 |
| `GET/POST/DELETE /api/v1/tokens` | session only | list, make and revoke tokens: a token cannot make a token |
| `GET /api/v1/me` | `read-account` | the account, its seeds and their statuses |

The earlier `POST .../versions` (the author posts a version, a commit and a hash) is **gone** (D167a): publishing is a git tag, not a request. Account,
sign-in, passkey and recovery routes belong to the website and are not part of the API a command-line tool needs.

### 9.6 Publishing a version: git tags, the tag reader and the verifier (D167a)

**A version is a git tag; no CI, Action or webhook is needed.** The owner lists the seed once (`tomato seed publish GIT_URL`, or a web form) and then tags
releases in their own repository, on any host. The registry **reads all the repository's tags** (the semantics of `git ls-remote --tags`, over https, with no
`git` binary) on a schedule (spread out, less often for quiet seeds), on `tomato seed refresh owner/name`, on `tomato seed publish`, and when a user asks for
an unseen version with `add owner/name@VERSION`. **Plain commits and branches never create versions.**

1. **Which tags count.** `vMAJOR.MINOR.PATCH` or `MAJOR.MINOR.PATCH`, and pre-releases `-pre.N` (never picked by default). Every other tag is ignored.
2. **When a tag becomes a version.** Only if `tomato.toml` **at the tag's commit** has `[seed]` with the **same `owner/name`** and the **same version** as the tag
   (this is the repository's half of the two-way link, section 1.4), and the manifest and tree pass the structural checks (sections 2, 6 and 11 that need no
   parser).
3. **THE RULE.** The registry **records every new tag it sees once and never changes a recorded version.** A **moved tag** is refused and flagged for a reviewer
   (the first recorded commit and content hash win); a **deleted tag never removes a recorded version** (only a yank hides one); two tags that name one version at
   different commits keep the first. A tag whose manifest disagrees is `rejected` for good; the owner publishes the next version.
4. **The verifier** (a Queue consumer, with limits) fetches the tag's commit itself: a shallow fetch over smart HTTP, written in JavaScript (no `git` binary, no
   code from the seed runs), refuses a tree with a symlink, a `..` or a `.git` part, a file over 1 MB or a tree over 5 MB (settings), **computes the seed hash v1
   itself**, reads `tomato.toml`, and checks the seed checks of section 11 that need no parser. **It does not parse or compile `.tom` files** (a later sandboxed
   checker does). It fetches only `https` URLs of public hosts, never sends credentials, and stores no commit message, author name or email.
5. **First listing** reads all the old tags but verifies only the newest N (a server setting; the rest are verified when someone asks for that version).
6. **On success** the version is recorded in D1 (the source of truth), and the generator writes the new pieces and the signed head. **The versions are in D1 and in the generated signed index;**
   the user's `tomato.lock` pins the version, the commit and the hash.
7. **The verifier never runs a seed's tests or code** (section 11): running a stranger's code on the registry would be a remote-execution service. Tests are the
   sandboxed runner's business (section 18.4), separate from the registry.
8. **An unlisted or branch-following seed** (`--unlisted --git URL`) never meets the registry at all.

The full state machine, the schedule, the limits and the tests are in `docs/seed-registry-architecture.md` sections 4, 8 and 9.

### 9.7 Abuse limits (proposed numbers, all settings)

- **Sign-up and listing a seed:** **Turnstile** on the web forms and, for command-line clients that cannot show it, an **ALTCHA-style proof of work**, both behind
  **one internal function** so the scheme can be swapped (D168a). The proof of work only raises the cost of each request; it is combined with email verification
  (no account without a clicked link), per-IP and per-account limits, the cap below and a reviewer's look at short names (`docs/seed-registry-architecture.md`
  section 11). At most 5 sign-ups per IP and 3 links per email address per hour and per day; a list of disposable-email domains is refused
  (a setting a reviewer can edit); a username that fails the lookalike rule is refused (section 1.2).
- **A cap of 25 seeds per account** (D168a; a **server setting, not a promise**). Past it the listing is refused with a message that says how to ask for **manual
  verification**: the owner submits whatever evidence they have (a link to a known profile or site, a domain they control, a message from a known email, a short
  video call, or an ID if they choose) and Davis or a reviewer decides. **The registry never stores ID images**: they go to a person by a private channel and are
  deleted; the registry keeps only a note of who verified, how and when. (The rising quota for new accounts that this paragraph used to propose is an optional
  setting, off by default.)
- **Versions and tags:** a version's metadata at most 64 KB; 5 MB of tree, 1 MB per file; `seeds` at most 200 entries; a token 60 requests a minute and a burst of 10;
  per seed a read of its tags at most once a minute whoever asks (so the registry cannot be used to hammer a git host).
- **Requests:** 5 open short-name requests and 5 short names per account (the numbers of question 7 of section 19 are still open).
- **Reports:** 10 per IP per day; a report from an account counts for more than one with none.
- **Reads** are static and cached: a flood hits Cloudflare's cache, not D1. Cloudflare's rate limiting and WAF rules protect the Worker routes.
- **Everything is logged** (account, token, IP hash, action, time) for 90 days in D1 so that a reviewer can see a pattern; the IP is stored only as a
  keyed hash with a rotating key, and the log is never published (`docs/seed-registry-architecture.md` section 16 lists the personal data and how long it is kept).

### 9.8 The reviewers' page

`https://seeds.tomatolang.com/admin`, behind **Cloudflare Access** (single sign-on, a one-time code to the reviewer's address, or a company IdP),
and then a role check in the Worker. **Reviewer** can do the daily work; **admin** can also change policy and the reviewer list (and a change to
either needs a second admin once there is one: **proposed**). At first the only reviewer and admin is Davis. Every action writes a row to an
**append-only audit log** (who, what, why, when) and every action that changes the public index is **public**, with its reason.

| Queue or action | What the reviewer sees and can do |
| --- | --- |
| **Moved, conflicting and rejected tags** (D167a) | the first recorded commit and hash, the commit the tag points to now; **keep the first** (default), **yank the version**, or **re-arm** a *rejected* tag at the owner's request; a recorded version is never edited |
| **Verification requests** (D168a) | the evidence offered; **approve** (how, a short note), **ask for more**, **decline**; never an ID image or number: look elsewhere and delete |
| **Short-name requests** | the seed, the name asked for, the account's age, the seed's listed versions and age, endorsements, similar names and lookalike hits, the repository and whether it agrees (section 1.4); **Approve**, **Decline** with a reason (mailed to the account), or **Ask** a question. The automatic checks (section 18.9.2) have already run; the reviewer decides what they cannot. Approve writes the `[[name]]` |
| **Sign-ups flagged as lookalikes** | the new username, the older one it resembles, both accounts' details; **Allow** (it stays `similar`), **Reserve for the older**, or **Suspend** |
| **Reports** | the report, the seed and version, the account; **Yank** (an emergency yank, below), **Ask the owner to yank**, **Suspend the account**, or **Close** with a reason |
| **Emergency yank / unyank** | a version, a kind (`security` or `malware`) and a reason; **listing-only** (section 18.9.4); public in `yanks.toml` at once, with a notice to the owner. Undoing is another action |
| **Accounts** | search by username or email; suspend, reinstate, **reserve a username** (for a real holder), **release** one (section 1.6), start a recovery (14 days, with notices) |
| **Policy** | edit `policy.toml` as a draft, set the `effective` date, publish; the **notice rule** (60 days to tighten, none to loosen) is enforced by the service, not remembered (section 18.3) |
| **Reserved words and disposable domains** | the lists of section 1.2 and 9.7 |
| **The audit log** | every action, filterable |

A reviewer **cannot**: edit or delete a version or a source, publish for an account, give a short name to a seed that did not ask, stop a locked
build, or see an account's token or passkey (section 18.9.3 lists the powers and the limits).

### 9.9 Running it, and what is not decided

- **Backups:** D1's time travel (7 days on the Free plan, 30 on Paid), a nightly encrypted dump of the tables to a separate R2 bucket and a copy off the account, and the
  index as a pure function of D1 (the generator is deterministic, so a restore regenerates the same pieces); a read-only audit mirror in a git repository, pulled by any machine
  (`docs/seed-registry-architecture.md` sections 6 and 13).
- **Moving off Cloudflare:** the index is static files and the client takes any URL, so another host can serve the same bytes; the Worker is the part
  that would be rewritten. The git source never moves.
- **Not decided:** the sending domain of the mail (the mailer is decided: Cloudflare Email Service, D173a), the offline-key scheme, the numbers of section 9.7, whether the index is served by the Worker or by a bucket's own
  domain, the exact shape of a snapshot tar, the paths of the API above, and the website's design. None of them reaches a client. The questions for Davis are
  listed in `docs/seed-registry-architecture.md` section 22.
- **Costs** (not measured here): a Workers plan, D1 and R2 inside their included usage at the start, and a mail provider's free tier; reads are
  cached, so the cost grows with writes and sign-ups, not with users of the seeds.

## 10. Publishing, in order

1. **Sign up** on the website (a username, an email, a passkey) and, for the command line, **make a token or run `tomato seed login`** (section 1.3).
2. `tomato seed init dave/thing` makes `tomato.toml` and `src/` (the `[seed] name` is `dave/thing`).
3. `tomato seed check` lints the seed (section 11) and `tomato seed hash` prints its content hash.
4. **List the seed once:** `tomato seed publish GIT_URL` (or the web form). The registry reads the repository's tags (section 9.6). Nothing more is needed: **no
   Action, no CI, no webhook** (D167a). Listing is refused past 25 seeds until the account is verified by a person (section 9.7).
5. **Tag a release** in the author's own repository, on any host: `git tag v1.2.0 && git push --tags`. The tag's `tomato.toml` must name `dave/thing` and `1.2.0`.
   The registry finds the tag on its schedule, or at once with `tomato seed refresh dave/thing`, or when a user asks for `dave/thing@1.2.0`; the version is listed, or
   rejected with the rule, in minutes. A later version is step 5 only.

`tomato seed yank dave/thing 1.1.0 --kind security --reason "..."` (**not built**) posts the owner's yank; a reviewer's emergency yank is made on
the reviewers' page (section 9.8).

**Optional, for a short name (D100a):** after step 5 the seed is usable and listed by the policy (section 18.3). To get a short name, ask on the website
or with `tomato seed request-name dave/thing` (**not built**); it goes to the reviewers' queue and a reviewer usually accepts (section 18.9). None of
this is needed to publish, to be listed or to use a seed.

## 11. Seed checks

`tomato seed check` is what the index also runs, except the parse and the compile (the registry's verifier never parses or compiles a seed's `.tom` files, section 9.6), so a seed that passes it locally is accepted:

- `tomato.toml` is valid; `[seed]` name, version and `tomato` are consistent with it and the tree;
- every file in `src/` is `name.tom` or `name_*.tom`; nothing else is a module;
- every module **parses** (the compiler's parser, not a regular expression); the `!name(...)` declarations it makes are collected for the listing (allowed, D94b);
- the seed imports only its own modules, `std`, and the seeds in `[seeds]` (`[test-seeds]` is for its own tests only, never for a module of `src/`);
- no symlink, submodule, file over 1 MB or tree over 5 MB (the numbers are settings of the service);
- `[seeds]` and `[test-seeds]` are registered seeds (no `git` or `path` form), and there is no `[project]` table;
- it compiles: `tomato compile` of a one-line program per module (this type-checks without running anything).

The registry's verifier (section 9.6) **never runs a seed's tests or code**. Running arbitrary code from a publisher inside the registry
would turn it into a remote execution service. `tomato test` is for the owner, on their machine. The later
listing levels (section 18) do need test results; they come from a separate **sandboxed runner** that posts results
and gates nothing at launch (section 18.4), so this rule about the verifier stays true.

## 12. The `tomato seed` commands

`tomato seed` is a subcommand of the existing command; the others keep working unchanged. `OWNER/NAME` is the full name (the owner is a registry
username, section 1.2); an alias or a short name (section 1.7) is also accepted wherever a name is added. **Marked "not built"** are the commands that
call the service's write API (section 9.5), which does not exist.

```
tomato seed init [OWNER/NAME]               start a seed (`[seed]`, src/), or with no name a project (`[project]`)
tomato seed add NAME[@VERSION]              add (or raise) a requirement on a LISTED seed, update tomato.toml and tomato.lock, fetch into the store
tomato seed add --unlisted --git URL (--rev R|--tag T|--branch B) [--subdir DIR]    a seed the registry does not have, by its full git URL (a project only).
                                            --tag and --branch look the ref up once and write its commit as the rev (the name is kept for `update`)
tomato seed add gh:USER/REPO | gitlab:USER/REPO | codeberg:USER/REPO | srht:~USER/REPO    a host shortcut: it names a LISTED seed whose source
                                            is that repository (section 1.7); a shortcut with --rev, --tag or --branch is refused
tomato seed add --path DIR                  a local folder (a project only; for development)
tomato seed remove NAME                     drop a requirement and re-lock
tomato seed install [--locked] [--offline]  fetch every seed in the lock into the store and check each hash
tomato seed update [NAME...] [--accept-owner-change OWNER]   raise minimums to the newest in their line, re-lock (--dry-run, --yes, --offline, --registry)
tomato seed outdated                        newer versions, yanks, last publish date
tomato seed tree                            the resolved graph;  tomato seed why NAME   who requires it
tomato seed verify                          re-hash the store or vendor folder against the lock
tomato seed verify OWNER/NAME@VERSION       check that the version is in the registry's transparency log (inclusion proof against the cached signed head; D172a; not built)
tomato seed vendor                          copy the locked seeds to ./vendor/
tomato seed search TEXT                     scan the index;  tomato seed info NAME   owner, repository, versions, first listed
tomato seed alias [NAME OWNER/NAME]         set an alias (no arguments lists them);  tomato seed unalias NAME
tomato seed registry add NAME URL --key KEY... [--default]   add a registry (the analogue of a Homebrew tap, or a company's own, or a mirror);
                                            URL is an https address, a file:// URL or a folder; `add --registry NAME` uses it
tomato seed registry update [NAME] [--allow-older]           fetch the signed head and the pieces again (section 9.3)
tomato seed registry list                   the registries, the serial each local copy is at, and how many keys

# for a seed's author (not built: they call the service, section 9.5; the website does the same):
tomato seed login [--token] | logout        store or remove a token (section 1.3)
tomato seed check                           the seed checks (section 11);  tomato seed hash    print the content hash
tomato seed publish GIT_URL                 list a seed once (D167a); versions then come from its git tags (a name from the local tomato.toml)
tomato seed refresh NAME                    ask the registry to read the repository's tags now
tomato seed verify-request                  ask a person to verify the account, to list past the cap of 25 seeds (D168a)
tomato seed yank NAME VERSION --kind K --reason TEXT      the owner's yank;  tomato seed unyank NAME VERSION
tomato seed request-name NAME               ask for a short name (to the reviewers' queue)
tomato seed endorse NAME | unendorse NAME   a recommendation ("star") of a seed (section 18.6)
tomato seed score NAME                      the listing status, policy level and the breakdown of the score (section 18.5)
```

`add` prints one summary line before it changes anything and **never prompts** (so scripts behave like terminals):

```
acme/json5 1.2.0  owner acme (account made 2026-11-01), 5 versions, similar to: none
repository: https://git.example.net/acme/json5.git at 9f2c1d, first listed 2026-11-02
imported as: from json5 import ...
status: listed (policy level 0: structural checks only), no endorsements or test results collected by this client
```

A first-time owner (account made under 30 days ago), a `recovered` owner, a `similar` owner and a seed that is **unlisted** each print a clearly
worded extra line instead of a silent difference.

`tomato run FILE` looks for `tomato.toml` in the program's folder and each parent; with none (every existing program) it behaves exactly as today,
except that it reads a `# seeds:` header line of the file itself (section 5). **`run` and `build` never fetch and never read the index** (D117a): a seed
that is not in the store is an error that says `tomato seed install`. Only `add`, `install` and `registry add`/`update` use the network, and `tomato seed`
can be run from a program with `sys.run` like any other command.

## 13. Configuration in TOML

Davis wants configuration to be TOML throughout. The huge-float limits were the first user and were built as settings (D77g in
`docs/decisions.md`; **D161a made them fixed constants, so the paragraph is history**): the compiler read `[limits]` (`exp_bits`, `format_digits`) from the two files below and writes the
values into the program (so a native program reads no file when it runs; the browser has no files and uses the defaults),
and `tomato config` shows what is in effect. The files are found by `native/tomato` (a walk up from the program's folder,
then `${TOMATO_HOME:-$HOME/.tomato}/config.toml`), which only passes their paths on, as this section says. What D77g does
not do, so that the seed work decides it: it reads only `[limits]` and leaves every other table alone (it neither checks
nor rejects them, so `[seed]` and the rest are free for the manifest); there is no command-line override yet; and it
needs no `tomato-seed config get`, because the compiler (written in Tomato) already has `std/toml`. This design fixes the
*shape* so that later settings do not collide.

- **Two files, one format.** `tomato.toml` in a project folder (project settings and the manifest) and
  `~/.tomato/config.toml` (`${TOMATO_HOME:-$HOME/.tomato}/config.toml`, the user's). Both TOML 1.0, read by the same code.
- **Precedence**, highest first: the command line, the project's `tomato.toml`, the user's `config.toml`, the built-in
  default. A dependency's `tomato.toml` is **never** consulted for settings (section 2).
- **Tables** reserved now: `[registry]`/`[registries.NAME]` (default registry, index URLs, the registry's `keys` and `honor_reviewer_yanks`, user file only; sections 9.4 and 18.9.4), `[aliases]` (user file
  only), `[git-hosts]` (extra host shortcuts, user file only, section 6), `[seed-store]` (vendor folder, offline), `[limits]` (the float limits and the like) and `[build]`/`[build.ENTRY]` (D92c: `mode` and `output`; `target` reserved; section 2).
  Unknown tables and keys are errors, so a typo is not silently a default. `[build]` is read from a project's `tomato.toml` only
  (not a seed's, and, taking "only in a project" at its word, not the user's file either; that last reading is not yet
  confirmed by Davis, D92c item 5).
- **Who reads TOML.** The `tomato` front end is a shell script and must not parse TOML in shell. The helper program of
  section 14 prints a setting (`tomato-seed config get limits.exp_bits`), so the front end can pass limits to the compile
  or to the runtime build, and so the float task uses the one reader instead of writing another. If the limits end up
  read by native programs at run time (the other TODO's question), `std/toml.tom` is already available to them.
- **Build settings (D92c).** `tomato build [FILE]` writes `src/main.tom` into `builds/NAME` (D94b) with every entry in the program,
  and `tomato build --entry ENTRY` a program with that one entry, with `--mode` and `-o` over the file (`--output` as a spelling is not built). For example, in a project's `tomato.toml`:

  ```toml
  [build]
  mode = "release"

  [build.main]
  output = "bin/todo"

  [build.test]
  mode = "debug"
  ```

  `tomato run` and `tomato test` read `mode` from the same tables (section 2; unconfirmed). The tables follow the rule of section 2 (a `[build.ENTRY]` table covers the entries below its name; most specific wins). The two keys
  are part of the 1.0.x compatibility promise (D84a): a 1.0.x release must not rename or remove them or change what
  they mean, and a new key or value (such as `target`) waits for a minor release. The manifest reader of D95a
  (`compiler/src/manifest.tom`) reads and checks these tables today (`docs/manifest.md`).
- **Example** user file:

  ```toml
  # ~/.tomato/config.toml
  [registry]
  default = "tomato"

  # With no [registries.tomato] the built-in one is used: index = "https://seeds.tomatolang.com/index" and the keys that ship with the release
  # (none until the service exists). A [registries.tomato] of your own replaces it.
  [registries.tomato]
  index = "https://seeds.tomatolang.com/index"  # the address is a setting: https, a file:// URL or a folder (a mirror on a disk)
  keys = ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... the registry's key"]   # the keys a head must verify against (section 9.4)

  [registries.friends]                          # another registry or a mirror; its keys are the user's own choice
  index = "https://friends.example.net/index"
  keys = ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI... their key"]

  [git-hosts]                                   # extra shortcuts for `tomato seed add NAME:USER/REPO`
  mine = "https://git.example.net/"

  [aliases]
  json5 = "acme/json5"
  ```

## 14. How `tomato seed` is built

**Status note (2026-11-29).** The index client of stage 4 (D141a, **reworked by D158a** for the signed HTTPS index) is built in Tomato too (`compiler/src/index.tom`, `regclient.tom`), with `ssh-keygen`, `curl` and `git` started through `sys.run` and the pieces unpacked with `std/tarfile`; there is no shell helper. The local part was built in Tomato, not as the shell-and-helper split below: the manifest reader,
the fetch and the store are in the compiler's own source (`compiler/src/manifest.tom`, `seedstore.tom`; D95a, D101a, D104a),
using `sys.run` for `git`. The text below is the original plan and is kept for the parts not built yet (the author's commands, which call the service). D117a answered question 4: `tomato seed` is usable from `sys.run`
with nothing special.

When this section was written the standard library could not start a process; `sys.run` (D98a, 2026-11-27) now can, but the
design below was made without it and is unchanged: a Tomato program could now run `git` or `ssh-keygen`. Adding one to the runtime would be a C change that must also be built for WebAssembly
(`docs/next-features.md` item 9; the release gate compares `site/wasm/*.wasm` byte for byte). So the work is split:

- **The shell front end** (`native/tomato`, one new `seed)` case in the file that already holds `update` and `test`)
  does everything that needs a process or the network: `git` fetches into the scratch folder, `ssh-keygen -Y` for signing
  and verifying, `curl --proto '=https'` for the index files. It never parses TOML and never computes a hash.
- **A helper program in Tomato, `tomato-seed`** (`tools/seed/*.tom`, on `std/toml`, `std/hashlib`, `std/os`, `std/ospath`),
  does everything that is data: reads and writes `tomato.toml` and `tomato.lock`, runs MVS, computes the seed hash of a
  folder, checks a seed, prints the module map and settings. The two talk through argv, files and exit
  status; the helper prints *plans* ("fetch this URL at this commit into that folder, expecting this hash") that the front
  end executes, then the helper verifies the result.
- **It is compiled on first use** and cached, keyed by the hash of its source and of the compiler (the same idea as
  `native/rtcache.sh`), so `install-native.sh`, the release scripts and the Mac package do not change. Clang is already
  required to run any program. The compile time of a small tool is not measured here; stage 1 measures it, and if it is
  too slow the helper can ship precompiled by the release instead.
- **Rejected:** all in shell (TOML, semver, hashing and signatures in awk are the kind of code that cannot be tested well);
  a C helper in `runtime/` (a runtime change for tooling, rebuilt for WebAssembly, for no reason); a binary written in another
  language (the project is self-hosted and has no other implementation, `README.md`).
- **A `run` in `std`** (run a program with an argument list and no shell, return its status and output) would let the
  helper do all of it in Tomato. It is a standard library API and a runtime change, so it is open question 4. **It now
  exists as `sys.run` (D98a, 2026-11-27, native only), added so that the `tomato` command's own build steps can be written in
  Tomato; the split above is unchanged until Davis decides to move `tomato seed` onto it.**
## 15. Plan

Each stage is one reviewable change with the full test suite green and ships alone. The first three need no registry and already give a useful
local package workflow. Sizes are rough guesses of hand-written lines, not measured.

| stage | content | size (lines) | risk |
| --- | --- | ---: | --- |
| 0 | Davis's direction recorded (**done: D89a, D100a, D117a, D157a**); open questions in section 19 | 0 | none |
| 1 | `tomato-seed` helper skeleton and `seed check` and `seed hash` (**built**, in the compiler's own program) | 700 | low |
| 2 | **Compiler**: module map argument, the lookup order, seed names in errors, hidden warnings from seeds (**built**, D95a) | 350 + 300 test | medium |
| 3 | `tomato.lock`, the store, `add --git`, `add --path`, `install`, `verify`, `vendor`, `--offline`/`--locked`, the hardened fetch (**built**, D101a, D103a, D104a) | 900 + 400 test | medium |
| 4 | **The index client** (**built**: D141a, D144a, D146a, D148a for the git design; **D158a replaces them**): `registry add|update|list` over the signed head and pieces of section 9.3, the registry keys, `add NAME` (an alias, a short name or a full name), unlisted seeds with `--unlisted` and the shortcut rule of section 1.7, the `# seeds:` rule, minimal version selection, lock entries with the owner's pin, `install`, `verify`, `vendor`, `update`, `outdated`, `tree`, `why`, `search`, `info`, the yank warnings; tested against a signed fixture served by a `curl` stand-in. **Not built:** the author's commands (`login`, `publish`, `yank`, `request-name`, `endorse`, `score`) | 900 + 500 test | medium |
| 5 | **The service** (section 9; **`docs/seed-registry-architecture.md` section 20 splits it into stages 0 to 14, each an agent task with a brief (14 is the security audit)**): the Worker, D1 schema, sign-up and sign-in, tokens and the device flow, the tag reader, the verifier, the generator and the signed head, the write API, Turnstile and the limits, the reviewers' page, the website's forms, `POLICY.md` and `SECURITY.md`, the first registry key (Davis), the default registry's key in the client. Then the author's commands in the client. **Separate folder (`service/`); not part of this repository's build or suite** | large (about 14,000 lines and 8,000 of tests) | **high**: it takes strangers' input and holds the signing key |
| 5b | **Signals and the ramp machinery (section 18.3 to 18.6)**: the sandboxed runner and its test results, host star counts, the score function with test vectors, the shadow score in the index, `score`. Still gates nothing until Davis raises a number | 1,000 + 600 test | **high** for the runner (it runs strangers' code), medium for the rest |
| 6 | A snapshot tar for mirrors, the offline key, archives of source by hash, an account-less passkey login, DNS or other extra proofs (all optional) | separate design | medium |
| 7 | The compiler enforces which seeds a module may import; seeds in the playground and the repl through `extra`; in-Tomato ed25519 verification | separate design | medium |

Raising the listing bar (section 18.3) is not a stage: it is a change to `policy.toml` on the reviewers' page, made when the signals say so, with its
notice period. The settings work (section 13) is independent of these stages.

Risks stated plainly: the verifier fetches URLs given by strangers (bounded to https, size and time limits, no code run); the signing key's
exposure (section 9.4); the lookalike rule will have false positives at the edges (a refusal can be appealed to a reviewer); the client depends on `curl`,
`tar`-free extraction through `std/tarfile`, and `ssh-keygen` being present, which the commands check up front with a clear message.

## 16. Alternatives considered

- **Flat global names** (`json5`): rejected by Davis; they invite squatting and force a curator.
- **The index as a git repository, with owners that are domains or handles, signed by owner and maintainer keys, accepted by a bot** (the design of
  D117a to D148a, built as the client of stage 4): **replaced by D157a** for the reasons of section 1.1: Davis wanted accounts, nothing that needs GitHub or
  a pull request, and a registry a person can sign up to in a minute. It kept the registry untrusted and the owner provable by a program; it needed
  a domain or a reviewed pull request for every owner, a bot on some forge for acceptance, and a client that checked a signature per statement.
- **Host accounts as the identity** (`acme/json5` because GitHub says so): makes one host the identity; refused (sections 1.1 and 1.4).
- **The URL as the name (Go style)**: no authority, but moving a repository renames the seed and names are long.
- **Semver ranges with a solver**: section 4.
- **Several versions of one seed side by side**: needs a module rename per importer, a language change (open question 3).
- **KV, Durable Objects or an external database for the registry's state**: KV is eventually consistent and has no uniqueness (section 9.2); Durable Objects
  would serialise writes but make queries (the reviewers' queue) harder; an external SQL host adds a second vendor. D1 and R2 keep it on one platform.
- **One signature per statement made by the registry** (keeping the git design's format with the registry's key as the only signer): a per-seed file
  could then be fetched and verified alone, but it needs a signing call at every write, a signature check per statement in the client (the old client
  ran `ssh-keygen` once for each), and it hides the rollback problem. One signed head over hashed pieces checks once and covers everything.
- **Seeds as git submodules, or a `vendor` folder only**: no discovery, no immutability check, no update path; vendoring is kept as the offline form of
  the same lock.
- **`basket` as the name of a package**: it fits a bundle better. Reserved, not designed.
- **Native extensions, or seeds that ship C**: out of scope.

## 17. Policies (to be published as `POLICY.md` on the website and in the index)

These are the written rules. Most are enforced by the service, so they do not depend on someone's mood.

1. **No squatting.** Seed names are scoped by a username, so there is no first-come seed name to take. The shared namespaces (usernames, short names)
   are not squatted by stealth: a username is first come with a lookalike rule, reserved words and a reviewer's power to reserve it for its holder; a
   short name is decided by a person, one seed per name. Placeholder seeds with no modules are refused. An account may not hold more than a stated number
   of seeds with no listed version.
2. **Reclaim.** A seed under a live account stays with that account; anyone may fork under their own username. A username with no seed and no sign-in
   for two years may be released after two notices; a username may be reserved for its real holder; both hold the name for 90 days (section 1.6). A
   change of who controls an account by a reviewer's act changes the owner's pin and every user's `update` says so.
3. **Yank, never delete.** A published version stays in the index. An owner may yank with a kind and a reason, and **in an emergency a reviewer may
   too** (section 18.9.4; D117a). Both are **listing-only**: new resolutions (`add`, `update`, `search`) skip a yanked version, and **existing locks keep
   building** (a warning at `install`, `verify` and `outdated`, none at `run` or `build`, which never read the index). **No yank stops a build.** An owner's
   `malware` yank also makes `install` refuse to fetch that version unless `--allow-yanked` is given (section 4, proposed). A reviewer's yank is public,
   carries a reason, and is not for ordinary bugs.
4. **Immutable versions.** A version number is published once: **the registry records a git tag once and never changes a recorded version; a moved tag is refused and flagged, a deleted tag removes nothing** (D167a). Fixing a version is a new version.
5. **Honest metadata.** The version entry must equal the seed's own `tomato.toml` at the commit, including its `owner/name`; the verifier checks it.
6. **No secrets, no binaries.** A tree with a file that looks like a private key, or a file that is not text up to the size cap, is rejected.
7. **Naming.** Usernames and names follow section 1.2: ASCII only, no std names, no lookalike collisions. A **short name** has at most 5 per account
   (**proposed**) and a **released name is held** for 90 days (**proposed**), and a seed must be **listed** before it asks (**proposed**).
8. **Changes of rules** are changes to `policy.toml` and `POLICY.md`, announced there and effective for later publishes only; a tightening of what
   listing needs takes effect after a notice period and grandfathers what is already listed (section 18.3).
9. **No approval to use, publish or be listed.** No person decides whether a seed is usable, listed or delisted. **The human decisions are a short name**
   (a reviewer decides, usually accepts, in public, and it never touches use or a lock) **and the emergency yank and the suspension of an abusive account**
   (public, with a reason, listing-only).
10. **Security reports.** `SECURITY.md` and the report form (section 9.5) go to the reviewers; an owner may add a `security` contact to `[seed]`, shown by
    `tomato seed info`. A reviewer's emergency yank is a person's act on a report: listing-only, public and with a reason.

## 18. Open use and the listing: launch open, tighten over time; short names by a reviewer (Davis, 2026-11-26 and 27, D89a, D100a, D157a)

### 18.1 What Davis said, and how it is read

His words of 2026-11-26, verbatim and typo included:

> I think we will do something like homebrew for seeds like a you can it username/whatever easy not paproval to get a
> full thing with just test you need star recommendations not relay reuirements becouse like fi you adj and your @74 you
> will probaly get acepted

Then, in a clarification: **there are no requirements for the default registry to start with (no test requirement, no score threshold, no star
requirement), and requirements are increased over time.** On 2026-11-27 (D100a): short names are decided by a person who "probably accepts"; and
(D157a, 2026-11-29): the person decides through the service's queue, not a pull request.

| Davis's words | Read as | Confidence |
| --- | --- | --- |
| "something like homebrew ... username/whatever easy" | Anyone can use a listed seed as `username/name`, at once, with no approval; the seed's code stays in its author's own repository. | high |
| "not paproval" | **No approval step** to use or list: nobody decides whether a seed may be used or listed. | high |
| "username" | The `owner` part: **a registry username** (D157a). | high |
| "to get a full thing with just test you need star recommendations" | A **later** level of the listing asks for passing tests and for recommendations ("stars"). | high |
| "not relay reuirements" | Those signals are **soft** and are switched on later. At launch there is none. | high |
| "you put in a pull request and it probably will be accepted" (D100a) | **Short names** are asked for and a person usually accepts; one seed per name. Through the service's queue now. | high |
| "fi you adj and your @74 you will probaly get acepted" | An example: a seed with roughly that many stars, or that score, would probably be accepted, which is why they are not hard requirements. Every number is a setting in the policy, so none is decided. | low |

There are **three things**, kept apart:

| | **Usable** (open) | **Listed** (in the index) | **Short name** (`json5`) |
| --- | --- | --- | --- |
| What it is | `tomato seed add owner/name` works | the seed is in the index: search, `outdated` notes, shortcuts | `tomato seed add json5` resolves to this one seed |
| Who decides | nobody: a program | nobody: a program, by a written rule | **a reviewer**, usually accepts; one seed per name |
| Condition at launch | the structural checks of section 9.6 | the same: **nothing more** | the seed is listed, the name rules, a light review |
| Condition later | unchanged | raised by a policy (section 18.3), automatically | plus whatever `[short_name]` adds (for example stars), plus the review |
| Can it be taken away? | not by the index | by the policy only, with notice | yes, by a reviewer, in public |
| Who can use it | everyone | everyone | everyone |

**Raising the bar for listing, or releasing a short name, never stops anyone from using a seed that is in a lock**: the lock holds the hash. A seed
that is not (or is no longer) listed is **unlisted**: new users add it with `--unlisted` and its URL (section 1.7), and locks that contain it still build.

### 18.2 Using a seed with no approval

There is **no tap command**: a tap exists in Homebrew because formulae live in separate repositories; here the registry stores the pointer and the
author's own repository stays where it is. `tomato seed add owner/name` reads the registry's local index (the user's `[registry] default`, or `--registry NAME`) and
says which step answered. Another registry (a company's, a friend's, a mirror) is `tomato seed registry add NAME URL --key KEY`, and a seed is added from it
with `--registry NAME`; resolution never mixes registries behind the user's back (one lock names one registry). A seed in no registry is added with
`--unlisted --git URL` (section 1.7). **There is no longer a fallback to a domain owner's own server**: the owners are usernames, and an unlisted seed is explicit.

A **bare name** is first an alias, then a short name of the registry, then the candidates list (section 1.7).

### 18.3 The ramp: a versioned policy file, tightened over time

The registry's **`policy.toml`** is the one file that says what listing requires. It is data, not code, so raising the bar is a change to numbers, with no
change to the service's code or to any seed. At launch it is level 0:

```toml
# policy.toml (version 1: the launch policy, nothing required)
version = 1
notice_days = 60              # a tightening takes effect this long after it is published (enforced by the service)

[listing]                     # what a seed needs to be listed; every value here is "off"
require_tests_pass = false    # the newest stable version's tests pass in the sandbox runner (section 18.4)
min_tests_per_module = 0
min_age_days = 0              # days since the seed's first accepted version
min_score = 0                 # 0..100, section 18.5
require_license = false
min_stars = 0                 # 0 = off: stars of the seed's source repository on its own host, a signed host signal (18.4); Davis may set a number later
min_endorsements = 0          # 0 = off: the weight of endorsements (18.6)

[short_name]                  # extra, on top of [listing], for a request that asks for a short name (18.9); all off
min_stars = 0
min_endorsements = 0

[demotion]                    # re-checking seeds that are already listed
enabled = false
grace_days = 90

# A scheduled change is announced in the file before it applies:
# [[change]]
# effective = 2027-06-01
# set = { "listing.require_tests_pass" = true }
```

**Rules for changing it** (enforced by the service):

- A change that **tightens** anything (turns a requirement on, raises a number, enables demotion) must be published at least `notice_days` before its
  `effective` date. A change that **loosens** takes effect at once.
- A tightening applies to **new listings** from the effective date. A seed already listed is **grandfathered** at the policy version it was listed under.
- **Re-examining listed seeds is a separate switch** (`[demotion] enabled`), announced with its own notice and used last. When it is on, a seed below the
  current bar gets a visible **notice** and the owner can fix it; at the end it is **delisted**: its file leaves the index (the account still sees it, with
  the reason), and it is never deleted. A seed that later meets the bar is listed again with no one's decision.
- **Nothing here touches a lock.** `tomato.lock` does not record the status (section 3), `install --locked` and `verify` do not look at it. The only effect
  of delisting is that a **new** `add` of that seed needs `--unlisted` and its URL.
- **Who may edit the policy**: the registry's admins (at first Davis), on the reviewers' page, with the notice rule enforced by the service (section 9.8).
  It can change the rules for everyone and cannot approve, refuse, list or delist one named seed.
- **A popularity requirement can be added later** (a minimum number of stars, or a similar signal): a number in `min_stars` or `min_endorsements`, with the
  same notice rule and grandfathering. **No number is set now.**

**The ramp** (a proposal; the numbers and the order are Davis's, open question 10). Each step is a new policy version, made only when the signals say that
the existing seeds would mostly pass it:

| Level | Listing asks for | Soft or hard | Raise it when |
| ---: | --- | --- | --- |
| 0 (launch) | the structural checks only | hard (they are the rules of section 9.6) | |
| 1 | a license, and the newest stable version's tests pass (at least one `@test` per module) | hard, for new listings | at least 80% of listed seeds already would pass |
| 2 | level 1 **and** a score of at least 40 (section 18.5) | hard conjunction of level 1 and a soft score | the score distribution has been public for 60 days |
| 3 | level 1 **and** a score of at least 60; demotion enabled | soft for new, with notice for old | last, after a full cycle of notices |

### 18.4 Signals collected from day one

So that the later requirements are set from data and not guessed, these are recorded from the first release of the service (or, for tests, from stage 5b),
**and none of them gates anything at level 0**:

| Signal | How it is collected | Available from |
| --- | --- | --- |
| **Age and history** | the service's `listed` time on each version, the owner's `created`; number of versions; time between versions | stage 5 |
| **Endorsements ("stars")** | an account's endorsement of a seed (section 18.6), accepted from the start | stage 5 |
| **Test results** | the **runner** (below) runs `tomato test` for the newest version of each seed and posts the result (status, number of tests, compiler version, platform, time taken); three runs, all must pass | stage 5b |
| **Shadow score** | the pure scoring function of section 18.5 is run over every seed and its value and "would pass level N" are recorded, so the effect of a threshold is visible **before** it is set | stage 5b |
| **Host stars** | the runner reads the star count the seed's own host shows for its repository, when the host offers one, and records it. A count is a number a host shows and nobody can verify, so it is **a signal to sort on, never a proof**; it is read at listing or short-name time only and never by `add`, `install` or a build | stage 5b |
| **Yanks and reports** | the yanks and reports already in the service, by kind | stage 5 |
| **Not collected** | downloads, installs, who uses which seed, any telemetry: reads are static files from a cache, and the design should not grow a counter for them | |

**The runner** is a separate program, not part of the service's request path: it reads the index, fetches each seed **by content hash** outside a sandbox, runs its
tests **inside** one, and posts results with a runner credential that can only post results. The sandbox is an operating-system one (a container, `bwrap`, a throwaway
virtual machine), because the language has none: no network, a read-only file system except a temporary folder, no credentials, an unprivileged user, a time limit
(five minutes), a memory limit and a process limit. **The verifier of section 9.6 never runs a seed's code**; the runner is the only place where stranger-written code runs, and only for
the signals above. Anyone can reproduce a result with `tomato seed admit-check owner/name VERSION` on their own machine (it runs the seed's tests: use a sandbox).

### 18.5 The score (the later, soft tier)

A transparent score from 0 to 100, computed by a pure function (so it is reproducible and has test vectors), shown by `tomato seed score owner/name` with
every line of the breakdown. A proposal, to be tuned with the signals of section 18.4:

| Part | Points | Measured by |
| --- | ---: | --- |
| Tests | 20 | a passing result; more points for more `@test` functions per module, up to 3 per module |
| Documentation | 20 | a `README.md` (10) whose fenced `tomato` examples compile (10, compiled, never run) |
| Age and stability | 20 | first version at least 30 days old (10), a version at 1.0.0 or later (5), at least 3 versions (5) |
| Endorsements | 30 | section 18.6; the points cannot pass the structural rules or the tests on their own |
| Metadata | 10 | license present, description present, `tomato` matching what the tests ran on |

Without a single endorsement the most a seed can reach is 70, so a threshold at or below 70 never *requires* a star; that is "soft".

### 18.6 Endorsements ("stars"), now that there are accounts

An **endorsement** is a signed-in account's recommendation of a seed (`tomato seed endorse owner/name`, **not built**, or a button on the website). With accounts the
old design's domain-owners-only restriction is gone, and with it most of its protection, so the counting is stricter:

- Counted once per account per seed, only while it stands.
- **Eligible endorser:** an account at least 30 days old with at least one listed version or 14 days of sign-ins (a setting), not the seed's own owner, and not
  holding more than 25 active endorsements.
- **Weight:** 1 for an eligible account; accounts whose emails share a domain count together as one (a setting, not for the big mail providers); two accounts that
  endorse each other count half each; an account with a reviewer's `malware` yank against it counts zero.
- **Points:** `min(30, round(10 * log2(1 + total weight)))`: a total weight of 7 saturates, so the first few matter and the hundredth does not.

**Abuse, honestly:** an email address is cheap, so a determined person can make many accounts and endorse their own seed. The age rule, the quotas of section
9.7, the cap of 30 points and the fact that endorsements can never replace the structural checks (or, once required, the tests) bound the harm; a reviewer can
zero a ring the queue shows. There is no way to make stars trustworthy without a person; the cap is what bounds the harm.

### 18.7 What launching with no requirements costs

| Risk | At level 0 | What stays from day one | What is left |
| --- | --- | --- | --- |
| **Malware** | anyone with an account can list a seed that does harm; "listed" means "structurally valid" and nothing more | no code runs at fetch or install (section 8); **hash pins**; the owner's yank and a reviewer's **listing-only** emergency yank; immutable versions; reports; a security contact; the foreign symbols a seed declares are listed at `add` and asked about once (section 8) | a malicious owner who does not yank: a reviewer can hide the bad version and suspend the account, in public, but cannot delete it and **cannot stop a build that has it locked** (D117a). Say this to users |
| **Squatting and typosquatting** | no seed name can be squatted inside an owner; a lookalike *username* is flagged and the clear cases refused | the skeleton rule, owner age shown at `add`, the full name stored once (section 1.8) | a user who types a lookalike owner and does not read the line |
| **Abandoned and junk seeds** | nothing is removed or flagged; search fills with unmaintained work | per-account quotas that rise with age; `outdated` shows the last-publish date; the signals of section 18.4 | search is poor at first: default sort by endorsement weight, then by versions, shown with the numbers |
| **Flooding** | a script can make accounts and list valid seeds | Turnstile, email links, per-address and per-IP limits, quotas by account age | an attacker who spends effort on many addresses |
| **Short names (a person's judgment)** | a reviewer decides each, lightly | the automatic name and lookalike checks bind the reviewer too; `POLICY.md` guidance; public decisions with reasons; a name is released in public and never touches use or a lock; a second reviewer | a slow or arbitrary decision costs the author a typing shortcut, never use or listing |
| **A weak "default" meaning** | users may take "listed" for "trusted" | the summary line says `policy level 0: structural checks only` | |

**Minimal safeguards that never wait for a later level:** hash pinning and the lock; the signed head; no code at install; the structural checks of sections 9.6 and 11; yank
by the owner and, in an emergency, by a reviewer (listing-only); a **security contact** (`SECURITY.md`, the report form, and an optional `security = "..."` in `[seed]`).

### 18.8 Names under zero approval

- **Owner-scoped names do not need it** (section 1): `acme/json5` is only ever creatable by `acme`.
- **At level 0 nothing new:** listing is the same set as usable seeds, so no listing rule can refuse or reorder a name.
- **When listing has requirements (levels 1 and up), a contested name** needs one deterministic rule: two seeds with the same name under lookalike owners (equal
  skeleton) and both eligible: the one with at least 10 more points of endorsement is listed and the other stays unlisted; with a smaller difference **neither** is
  listed. An owner can never be blocked from using their own seed in a project: `--unlisted` always works.
- **Bare names are not a listing's business.** Being listed gives no short name; a short name is a separate, reviewed grant (section 18.9).

### 18.9 Short names: asked for through the service, decided by a reviewer, probably accepted

A **short name** is a label in the registry for **one listed seed**: `tomato seed add json5` instead of `tomato seed add acme/json5` (section 1.7). It is the shared
namespace that owner-scoped names avoid, so it is **decided by a person, not taken first come and not given by popularity or by score**. Listing, by contrast, is
automatic (18.3).

#### 18.9.1 The request and the review

1. The seed is **listed** under the policy when a short name is asked for (**proposed, not decided**, D117a: "listed first").
2. The owner asks on the website (a form) or with `tomato seed request-name acme/json5` (**not built**; a token with the `names` scope). Only the owner of a seed
   can ask for its name, so nobody can nominate someone else's.
3. The service runs the **automatic checks**: the name rules below, the `[short_name]` floor of the policy (a star or endorsement minimum, if one is ever set;
   none now), the account's open requests. A request that fails a check is refused at once with the rule.
4. The request goes to the reviewers' queue (section 9.8). A **reviewer reviews, lightly, and usually accepts**: they check what a program cannot (the seed is what its owner
   says, it is not a lookalike of another listed seed, the name fits it). It is **not a code audit** and a short name never says a seed is safe. The guidance is in `POLICY.md`.
5. **Accept**: the service writes a `[[name]]` into `names.toml` and the next head carries it. **Decline**: the account gets the reason by email and on the website; a
   decline is not a blacklist.

#### 18.9.2 The name rules

- **One seed per name, one name per seed.** The short name of a seed **is its own name** (`json5`), compared by the rules of section 1.2 (`-` and `_` are one). When two
  seeds ask for the same name, **no rule picks one**: a reviewer decides, guided by `POLICY.md` (the original over a fork, a maintained seed over an abandoned one; never
  the first request, and not by score alone). The other stays listed and usable as `owner/name`.
- **Checked automatically, and binding the reviewers too:** the name is not reserved (a std module name, `std_*`, `builtin*`; section 1.2); no other short name is equal
  to it after the rules of 1.2 or has the same skeleton; it is not **held** (below); the account has at most the number of short names the service allows
  (**proposed, not decided**: 5).
- **Release.** A short name is released when its owner asks or when a reviewer releases it, with a reason. A seed that is **not listed** keeps its name, but the name
  does not resolve while it is unlisted. A **released name is held** for 90 days (**proposed, not decided**) before it can go to a different owner's seed. Giving it back
  to the same seed, or to the seed named by its `[moved]` notice, is not held.
- **A short name changes nothing in a lock.** `tomato.toml` and `tomato.lock` hold the full name.

#### 18.9.3 Reviewers: who, and what they can and cannot do

The registry has **reviewers**: a small, named set of people, **at first Davis alone**, signed in through Cloudflare Access (section 9.8). A reviewer's decisions are public
where they change the index (`names.toml`, `yanks.toml`, a `similar` mark, a `recovered` date) and every action is in the audit log. **Unlike the git design there is no
reviewer key a client trusts**: the registry's single key signs the whole index, so a reviewer's act is the registry's.

| A reviewer **can** | A reviewer **cannot** |
| --- | --- |
| accept or decline a short name; release or move one, with a reason | decide whether a seed may be **used** or built, or list or delist **one named seed**: listing is the policy's, for everyone alike |
| hide a version with an **emergency yank, listing-only** (18.9.4), in public, with a reason | stop a build, touch a lock, or **delete or edit** a version or a source |
| suspend an account, reserve or release a username, start a recovery (section 1.6) | publish for an account, or see its tokens and passkeys |
| flag a lookalike; add reserved words; ask a question of an owner | give a short name to a seed that **did not ask** |
| (an admin) change the policy with its notice rule, and the reviewer list | change the policy without the notice rule |

#### 18.9.4 The emergency yank (decided, D117a; the details are proposed)

**What Davis decided (2026-11-27):** a maintainer (now a reviewer) may yank a published version in an emergency; the index hides it (`add`, `update` and `search`
skip it); **existing locks still build**; the yank is public in the index with a reason; nothing is deleted or edited.

**Shape:** a reviewer enters a version, a `kind` of `security` or `malware` (an emergency, not an ordinary bug, which is the owner's call) and a `reason` on the reviewers'
page; it appears in `yanks.toml` at once and the owner is told. A mistake is undone by **unyank**, which removes the entry (the history is the audit log and the chain of
heads). **The client:** the same as for an owner's yank (section 4): `add`, `update` and `search` skip the version, a lock that names it **still builds**, and
`install`, `verify`, `outdated` and `tree` print `1.1.0 is yanked by a reviewer of the registry (malware): reason`; `run` and `build` read no index. A reviewer's yank has **no `--allow-yanked`
rule**. **Open (not decided, D117a):** whether a client may decline reviewers' yanks; *proposed* and built: `[registries.NAME] honor_reviewer_yanks` (user file only, default
true; a project cannot set it).

**What it cannot do:** delete a seed or a version, edit a source, stop a locked build, or act on a seed's *owner* (an owner whose seed is yanked stays an owner and may publish a
fixed version).

A released or declined short name, an unlisted seed, a seed with no short name and a reviewer-yanked version all **stay usable**: `tomato.lock` does not record any of it (section 3).

## 19. Open questions for Davis

**Answered (D117a, 2026-11-27):** 1 (a narrow emergency yank, listing-only), 4, 5, 8 and 11 (moot), and the `.tom`-file half of 3. **Decided (D157a, 2026-11-29):** the registry is a
service with its own accounts (question 2, again), listing is automatic for an account holder, short names go through a queue, unlisted seeds need `--unlisted` and a full URL.
**Still open:** the rest of 3, 7, 9, 10 and the new ones below. Numbers 12 to 18 are new.

1. **ANSWERED (D117a):** the registry keeps one narrow human power: a reviewer's emergency yank, listing-only (section 18.9.4). *Open:* whether a client may decline it (the setting
   `honor_reviewer_yanks` is built, default true).
2. **ANSWERED (D117a, restated by D157a):** no key-only owners. The owner is now a **registry account's username**; a signing key is never an identity.
3. **How do `.tom` files name a seed?** *Partly decided:* `import ... as` is in the language (D115a); the `# seeds:` header names listed seeds by `owner/name>=VERSION` (D117a, D124a, D148a, D158a).
   *Still open:* new syntax with the owner (`from acme/json5 import parse`) and per-importer renaming (two majors in one program), and **the grammar of an unlisted entry in a header**
   (section 1.7: none in this version). *Recommended: no more language change for now.*
4. **ANSWERED (D117a):** `tomato seed` is usable from `sys.run` with nothing special.
5. **ANSWERED (D117a):** `run` and `build` never fetch; only `add` and `install` do.
6. **DECIDED (D89a, D100a, D157a):** use is open, listing is automatic under the ramp, a short name is a person's decision (a reviewer, probably accepting). Confirm that "named packages ... invite only" meant short names and not all listing.
7. **Short names, the details still proposed:** the seed's short name is its own name; 5 names per account; a 90-day hold after a release; whether a seed must be listed before it can ask (I wrote yes); what `POLICY.md` tells a reviewer when two seeds want one name.
8. **ANSWERED (D117a):** handles and host shortcuts are in for 1.0. *Superseded by D157a:* handles are now usernames; the shortcuts are for listed seeds only (section 1.7).
9. **Who may edit `policy.toml`?** *Decided:* the admins (at first Davis), with the service enforcing the notice rule. *Open:* whether the people who edit the policy and the people who grant short names must be the same set (I wrote no: admin and reviewer are two roles), and how a second one is added.
10. **The ramp: what is level 1, and when is it raised?** And does "@74" still matter, as a score or a count of stars? *Decided in part:* listing stays automatic, no number is set now, a star minimum may be added later. *Remains:* level 0 until about six months of signals and 80% of listed seeds would pass level 1; the meaning of "@74" is Davis's to say.
11. **MOOT (D117a).**
12. **Sign-in methods (D157a, D170a).** Email link plus passkey, and **optional GitHub, GitLab, Google, Apple and Microsoft (decided, D170a)**, none required (section 1.3). *Open:* whether a hardware-key-only account is wanted later; whether publishing should always need a passkey-approved token; the details in the architecture's questions 25 to 28. *Recommended: tokens with scopes.*
13. **Username rules (D157a).** `[a-z][a-z0-9-]{1,31}`, immutable, never reissued, the skeleton rule refuses and edit distance one flags (section 1.2). *Open:* whether to allow renaming once (with a redirect of `[moved]`), the reserved words, and the abandoned-name rule (two years, 90-day hold).
14. **The signing key (D157a).** One online key (a Worker secret) at launch, an offline key later (section 9.4). *Open:* who holds the offline key, and whether the client's default key list ships empty until launch (it does: the default registry does nothing before the service exists).
15. **Unlisted seeds in a header (D157a).** A bare unlisted name is refused (section 1.7). *Open:* an explicit form for an unlisted seed in `# seeds:` (for instance `dave/thing=URL#COMMIT`), or none for ever (a project is then required). *Recommended: none for now.*
16. **Verifier and the hosts (D157a).** The verifier fetches by commit id over https (section 9.6). *Open:* what to do for a host that does not allow it (a tag, a bundle, the author uploads a tarball); whether the service ever stores a copy of the source by hash (archives, stage 6).
17. **Where the index is served.** Through the Worker at `/index/` (section 9.1) or from a bucket's own domain. *Not frozen;* the client takes any URL.
18. **Email provider and costs.** **Decided (D173a): Cloudflare Email Service** behind the `Mailer` interface, with Resend or Amazon SES as the fallback. *Open:* the apex or a subdomain for sending (architecture question 35); the account, the sending domain and the plan are Davis's launch work, which this task did not create.
19. **Questions from the architecture (D165a to D176a).** `docs/seed-registry-architecture.md` section 22 lists 42 questions (the later ones are about providers, the transparency log, mail, notices, the schedule and the seed page) that are **not decided**, among them: whether `service/` is a folder of this repository,
    Workers Paid from the first verified seed (the verifier does not fit the Free plan's 10 ms of CPU), the default numbers (25 seeds, a backfill of 50 tags, the poll schedule), who may verify accounts and the size of a verified
    cap, a power to take a seed pointer down for a legal demand, ssh-only repositories, a git host that blocks the Worker, monorepo tags, the `-pre.N`-only rule against the manifest's freer pre-release words, and the audit mirror. Question 16 above is
    **narrowed by D165a**: the registry never stores the source (a fallback copy in R2 is post-launch) and the verifier wants the tag's own object, which every host allows.
