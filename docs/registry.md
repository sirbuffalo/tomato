# The registry client: what is built

The sheet of the index client of `docs/package-registry-design.md` (stage 4; decision D141a in `docs/decisions.md`). The design says what the
registry is for and why; this sheet says what the code does today, and gives the **formats** that the registry's own tools (stage 5) must write.
Where the two differ this sheet is the code. Nothing here is promised stable in 1.x unless a decision says so (D126a): the index format has a
version (`format = 1` in the index's `config.toml`) so that a later one can change it, and a client that reads another format stops.

The client is `compiler/src/index.tom` (the files and their signatures), `compiler/src/regclient.tom` (settings, the local copy, names,
minimal version selection) and the lock and store half in `compiler/src/seeds.tom`. It needs `git` (as the git seeds do) and `ssh-keygen`
(OpenSSH 8.0 or newer) to check signatures. **`tomato run`, `build`, `compile` and `test` never read an index and never use the network** (D117a):
only `tomato seed add`, `install` and `registry add` and `update` do.

## Built in this slice, and what is not

| Built (stage 4 is complete) | Not built yet (stage 5 and later) |
| --- | --- |
| the formats of `config.toml`, `policy.toml`, `owners/`, `seeds/`, `requests/`, `names.toml` and `yanks.toml`, and reading them | `tomato seed request-name` (stage 5 writes requests), `only_listed`, the generated `listing.toml`, scores and endorsements (stages 5 and 5b) |
| signatures through `ssh-keygen -Y verify`, key rotation and revocation, a handle's grant by the maintainers | the registry itself, its acceptor `index-check` and `publish` (stage 5); the hosted form of `index`, the DNS proof of a domain, re-root and mirrors (stage 6) |
| `tomato seed registry add`, `update`, `list`; `alias`, `unalias` | the "first seen under 30 days ago" line of `add` (it needs the clock; not done) |
| `tomato seed add NAME[@VERSION]` (an alias, a short name, `owner/name`, a handle), `--registry NAME`, `--allow-yanked`, `--test` | |
| minimal version selection, over the index or over the lock alone; `source = "registry"` and `source = "owner"` entries in `tomato.lock` | |
| `install` (with `--locked` and `--offline`), `verify`, `vendor` and every build for registry and owner seeds | |
| owner yanks and the maintainers' emergency yanks: `add` skips a yanked version, a named one warns, `honor_maintainer_yanks` | |
| `tomato seed update` of registry seeds (`--dry-run`, `--offline`, `--registry`, `--accept-owner-change`), `outdated`, `tree`, `why`, `search`, `info` | |
| the warning for a yanked version of a seed that is already locked, at `install`, `verify`, `outdated` and `tree`, from the local copy of the index | |
| the owner's own server: `add --from-owner`, `--index-only`, the automatic fallback, and the live check of a domain owner's well-known file on the first `add` of that owner | |
| the author's half of a handle, `tomato seed request-handle`, and the maintainers' `tomato seed maintain handle` (D148a, below) | `maintain name`, `unname`, `unhandle`, `yank` and `unyank`; the recovery of a handle and its release |
| a program outside every project: `tomato seed install PROGRAM.tom` locks its `# seeds:` line into `PROGRAM.tom.lock` (D148a, below) | `add`, `update` and `verify` for such a program |

## Handles: the author's half and the maintainers' (D148a)

A handle (`dave`; `dave/thing` is the seed `thing` of that handle) is an owner with no dot that the registry's maintainers grant to one key, by a reviewed pull request (design section 1.10). Two commands write the
two statements; both work on a **folder of an index** (a clone of the index repository, or a checkout of a pull request) and **neither runs `git`, uses the network or
opens a pull request**: they write one file, check what they wrote, and print what to do next. The maintainer keys that decide what a `names.toml` grants are your settings' (the
default registry, or `--registry NAME`), never the folder's; with none set up they stop (E688).

```
tomato seed request-handle HANDLE --key KEY --index DIR [--registry NAME] [--max-per-key N]
tomato seed maintain handle HANDLE --key MAINTAINER_KEY --index DIR [--registry NAME] [--date YYYY-MM-DD] [--max-per-key N]
```

`--key` is the private key of an ed25519 pair (its public half is `KEY.pub`, or what `ssh-keygen -y` prints for it; a `.pub` file means the key is in `ssh-agent`); the signature is made
by `ssh-keygen -Y sign -n tomato-seeds-v1` over the text of the table above, and checked again with the client's reader before the command says it is done. `request-handle` appends a
`[[request]]` (`ask = "handle"`, `handle`, `key`, `signed_by`, `signature`) to `requests/HANDLE.toml` of the clone, **after the checks below**, and prints the steps of the pull request
(`git checkout -b`, `add`, `commit`, `push`, then open it on the index's host). `maintain handle` reads that file in the checkout of the pull request, takes the last request that is well
formed, for this handle, signed by the key it names (a request changed after it was signed, or for another handle, is listed and ignored), runs **the same checks**, and appends a
`[[handle]]` (`handle`, `key`, `granted`, `signature`, `signed_by`) signed by the maintainer's key to `names.toml`: its key must be one of the registry's maintainers in *your* settings,
else a client would ignore the grant (E689). It then reads `names.toml` back as a client would, and puts the file back if the handle is not granted to that key. `granted` is today's date (UTC) or `--date`; there is no
`accepted` stamp (the acceptor adds it). The request file stays as the history. The maintainer commits and merges; the tool does not.

**The checks** (`compiler/src/handles.tom`, one function for both commands; they refuse, a maintainer still decides what a program cannot; all are E689 except the shape, E688):

| Rule | Refused when |
| --- | --- |
| shape | not `[a-z][a-z0-9-]{1,31}`, starts with `k-`, or reserved (`local`, `std`, `tomato`, a std module name or one std keeps) |
| one owner per handle | granted now to another key; **or granted to the same key** (nothing to request) |
| released handles | released earlier and requested by a key other than its last one (the hold of design section 1.10 is not decided, so a maintainer does it by hand) |
| a key's handles | the key already holds `--max-per-key` handles now (default **1**, the design's proposal; a flag of the tool, not of the format) |
| lookalike | the same skeleton (lowercase, `0` for `o`, `1` for `l`, `rn` for `m`, `vv` for `w`, no leading `www.`) or one edit apart as any handle ever granted, or as the first label of any owner in `owners/` (equal included: `acme` is refused where `acme.example` exists) |

A new key for a handle that is granted (the recovery of design section 1.6 and 1.10: a delay and the old key's veto) and a handle's release are **not built**: the checks refuse them
and a maintainer signs those by hand. After the grant the owner publishes under the handle with the open path (`claim`, `publish`; stage 5, not built).

## A program outside every project (D148a)

`tomato seed install PROGRAM.tom` for a program with no `tomato.toml` above it reads the `# seeds:` line (registry seeds only, each `NAME>=VERSION`), selects versions like a project's
install (minimal version selection over your registry's local copy, the seeds a seed needs included), fetches into the store and writes `PROGRAM.tom.lock` beside the program, in
the format of `tomato.lock` with an `index` line. `--locked`, `--offline` and `--registry NAME` are as for a project; the messages say the lock's name and `the "# seeds:" line` where a
project's say `tomato.lock` and `tomato.toml`. `run`, `build` and `compile` read the lock and the store only (no index, no git); with no lock the error is E622 and names the command. A program
inside a project is the project's (`docs/manifest.md`).

## The user's settings (`${TOMATO_HOME:-$HOME/.tomato}/config.toml`)

```toml
[registry]
default = "tomato"                 # the registry `tomato seed add NAME` asks; `registry add` sets it when there is none

[registries.tomato]
index = "https://git.example.net/index.git"   # a git URL of the index: https, ssh, file:// or an absolute folder
maintainers = ["ssh-ed25519 AAAA... a maintainer"]   # the keys whose short names, handles and emergency yanks this registry is trusted with
only_listed = false                # read, not used yet
honor_maintainer_yanks = true      # false: a maintainer's yank is treated as absent (the owner's own yank always counts)

[aliases]
json5 = "acme.example/json5"       # your own short names: `tomato seed alias NAME OWNER/NAME`
```

These are the user's: a project's `tomato.toml` cannot set any of them (a seed cannot make a user's tool pick another seed). Other tables of the
file (`[limits]`, `[build]`) are read by other code and left alone; an unknown key *inside* these three tables is an error (E679). **The maintainer
keys come from here and never from the index being read**: a statement signed by a key that is not in `maintainers` is ignored, so a hostile
mirror can change nothing but what a bare name means. No default registry ships in this slice: the first `registry add` makes the registry the default.

## Commands

```
tomato seed registry add NAME URL [--maintainer KEY]... [--default]   write the settings, fetch the index, check it; a failed fetch or a repository
                                                                     that is not an index leaves the settings file exactly as it was
tomato seed registry update [NAME]       fetch the index again (all registries with no NAME); the new files replace the old only when they check out.
                                         It then reads the seeds that changed (at most 300) in the old and the new copy and says the statements that only
                                         the new copy ignores (a yank or a key whose signature no longer verifies), and warns when the new commit is
                                         older than the one before (the index went back in time; committer dates, since the index is fetched at depth 1)
tomato seed registry list                the registries, the commit each local copy is at, and how many maintainer keys
tomato seed alias [--list]               the aliases;  tomato seed alias NAME OWNER/NAME sets one;  tomato seed unalias NAME removes it
tomato seed add WORD [--registry NAME] [--allow-yanked] [--from-owner | --index-only] [--test] [--yes]
tomato seed update [NAME...] [--dry-run] [--yes] [--offline] [--registry NAME] [--accept-owner-change OWNER]
tomato seed outdated | tree | why NAME     what the lock holds: newer versions, the graph, who needs a seed
tomato seed search TEXT | info NAME[@VERSION] [--registry NAME]    read the registry's local index; no project needed
```

**`update`** raises the minimum of each registry seed of `[seeds]` and `[test-seeds]` (the named ones, or all) to the newest **listed** version (not yanked, not a
pre-release) on the compatible line of the version now locked, writes it into the manifest as `add` does, and locks again; the lines say what moved (`1.0.0 -> 1.2.0`, the hashes, and the key if it
changed). `--dry-run` writes nothing. A seed that only another seed needs is not in the manifest and is raised by raising what needs it (or by `add NAME@VERSION`). **The lock pins the
owner's key**: a new version signed by a key that is neither the pinned one nor added by a `rotate` that the pinned key (or a descendant) signed is E686 ("the owner's key changed")
unless `--accept-owner-change OWNER` names that owner. It reads the registry's local copy: run `registry update` first (`--offline` refuses). **`outdated`** compares the lock with that copy:
a newer version on the line, a newer line, whether the locked version is yanked, and the date (the owner's own) the seed was last published. **`tree`** and **`why`** read the lock only (a seed
shown twice is marked `(*)`; a test-only seed `(test)`). **`search`** lists the seeds whose name or short name holds the text, those with more versions first (at most 50); **`info`** shows
the owner and its keys (a retired or revoked one too), the source, the short name, the versions newest first with their yanks, the statements of that seed's file that are ignored (`ignored statements of this seed`: an edited yank, a signature that does not verify), and with `@VERSION` that version's commit, hash, key and requirements.
None of them fetches anything. **Yank warnings** (`warning: acme.example/json5 1.3.0 is yanked by a maintainer ...`) are printed by `tree`, `verify`, `outdated`, `install` and `update` for locked
seeds when the registry's local copy exists and says so; they never stop a build, a lock or an install.

`WORD` is `NAME` or `NAME@VERSION` (`@1.2.0`: that exact version, yanked or not). A word with a slash is a full name, an owner (a domain or a
**handle**) and a seed. A word without one is, in this order: **your alias**, **the registry's short name** (granted by a maintainer's signed `[[name]]`),
else an error that lists the seeds of that name in the index (exit status 1, not the 2 the design says: every `tomato seed` error is 1) so you can
pick one by its full name. `add` prints what it is about to do before it writes anything, never asks except about foreign symbols (as for git seeds),
writes the **full name** and the chosen version as the minimum into `[seeds]` (`[test-seeds]` with `--test`; a lower version never lowers a
higher minimum on the same line), and locks. The summary is:

```
acme.example/json5 1.2.0  signed by domain acme.example (key SHA256:...), first seen 2026-11-01, 5 versions, similar to: none
imported as: from json5 import ...
status: listed (policy level 0: structural checks only), no endorsements or test results collected by this client
short name: json5 (granted 2026-12-03 by a maintainer of fixture)
note: the owner has changed its key 1 time; this version is signed by the key SHA256:...
```

A handle owner reads `signed by handle dave (granted 2026-11-20 by the registry NAME)`; an owner the index marks as looking like another one
(`similar = "other.example"` in its file) gets a warning line. **The registry's word is checked, not trusted**: nothing is believed that is not
signed (below), and the files fetched must hash to the signed content hash.

## The owner's own server, and the live check of a domain (design sections 12 and 18.2)

A **domain** owner may serve its signed statements itself: `https://DOMAIN/.well-known/tomato-seeds/NAME.toml` holds the seed's file (the same `[[source]]`, `[[version]]`,
`[[yank]]` statements as `seeds/OWNER/NAME.toml` of an index) and `https://DOMAIN/.well-known/tomato-seeds.toml` lists the owner's keys (`[[key]] public = "ssh-ed25519 ..."`).
Both are fetched with `curl --proto =https` (no redirect is followed; 1 MB and 30 s limits) and nothing on the server is believed: a statement must still verify against **one of the listed keys**,
and the seed's files must hash to what the statement says. **A server has no history**: the file has no stamps, so a key the domain still lists is current, one it no longer lists signs nothing, and
a domain that wants old versions to verify keeps listing the keys that signed them; there are no revocations and **no maintainer yanks** (those belong to a registry's index), only the owner's own `[[yank]]`.
So `add` says so, and the lock **pins the key and the hash** (`source = "owner"`; the entry has no registry, so a lock of owner seeds alone has no `index` line).

`add` takes the owner's server **only** when it is asked to (`--from-owner`, which needs a full name or an alias of a domain owner's seed and ignores the index) or when the registry has nothing to say:
no registry set up, a registry whose index was never fetched, or an index with no file for that exact `owner/name`. **`--index-only` turns the fallback off** (a name that is not in the index is then an
error). A handle has no server of its own. A seed that only the owner's server has can still use registry seeds as dependencies (the selection reads both). `install` of a manifest with no lock cannot find an
owner-only seed (add it with `--from-owner` first, and commit the lock); `update` leaves an owner seed alone and says how to raise it (`add --from-owner NAME@VERSION`); `outdated` does not read the server.

**The live check.** The first time `add` takes a **domain owner's** seed from an index (the project's lock has no seed of that owner yet), it fetches the domain's well-known key file and requires one of the keys
the index gives the owner as current to be listed there: a hostile index can name a domain with a key of its own but cannot make the domain's web server list it. `add` prints
`owner proof: https://acme.example/.well-known/tomato-seeds.toml lists the owner's key SHA256:... (checked now)`. A domain whose server cannot be reached, lists no key, or lists none of the owner's current
keys stops the add with E687 and nothing is written; `--offline` refuses (the check needs the network). A domain with no web server cannot be added from an index until the DNS proof of stage 6; an owner can
use a handle instead. Only the seed that is **added** is checked, not the seeds it needs (the lock pins their keys). A handle owner has no domain to ask.

## The lock

`tomato.lock` gets a top-level `index = "NAME"` (the registry's name in your settings, not its URL; one lock never mixes registries) and entries like

```toml
[[seed]]
name = "acme.example/json5"
version = "1.2.0"
source = "registry"
git = "https://git.example.net/acme/json5.git"
commit = "9f2c1d...40 hex"
key = "SHA256:..."                  # the owner key that signed this version: the lock's pin
hash = "sha256:..."
modules = ["json5"]
seeds = ["other.example/strutil 0.4.1"]   # what it needs, as its signed entry says
```

`path` (a seed in a folder of its repository) is written when the entry has one, and makes the lock's `version` 2, as for a git seed. The lock holds
**everything a build needs**: `install --locked`, `install --offline`, `verify`, `vendor` and every build read the lock and the store only. A lock
records no yank. When the lock covers the manifest (the selection below, run over the lock's own `seeds` lists, gives exactly the locked seeds), `install`
does not read the index at all and fetches only what the store lacks; otherwise it reads the registry's local copy, selects again, and refuses an entry
that disagrees with the lock about a version it already holds (a published version never changes: E684).

## Resolution (design section 4)

The selection is minimal version selection: the highest minimum anyone asks for (the manifest, and the `seeds` of the selected versions' entries), repeated until
it stops changing, so a bump drops the requirements of the version it replaced. The version chosen must exist; two requirements on different compatible lines
of one seed (`1.x`; `0.y`) are E683 naming who asked for each; `add` chooses the newest version that is not yanked and not a pre-release; a pre-release is used
only when a requirement names it. `[test-seeds]` takes part in one selection with `[seeds]`, and a seed only the tests reach is `test_only`. A registered
seed's own `tomato.toml`, at the signed commit, must say what its signed entry says (its version, the seeds it needs, its modules): otherwise E684.

## The index format (version 1)

A folder of TOML files, in a git repository that the client fetches with the hardened fetch of the git seeds (no checkout, no symbolic link, no hook).
`registry add` and `update` accept up to 200,000 files. Unknown *files* are ignored; an unknown *field* of a statement makes that statement invalid (it
would not be covered by the signature), and a new field therefore needs a new `format`.

| File | Holds |
| --- | --- |
| `config.toml` | `format = 1` (required; another number stops the client) and `name`. The rest (rate limits, reserved names) is the acceptor's |
| `policy.toml` | `version`, `notice_days`, `[listing]`, `[short_name]`, `[demotion]`. The client reads which `[listing]` requirements are on (`level_zero`) for the summary line; it enforces nothing |
| `owners/OWNER.toml` | `[[key]]` statements in order; optionally `[owner] similar = "other.owner"` |
| `seeds/OWNER/NAME.toml` | `[[source]]`, `[[version]]`, `[[yank]]` and `[moved]` (or `[[moved]]`) statements |
| `requests/OWNER.toml` | `[[request]]`: the owner's signed ask for a short name or a handle (parsed by the logic tests; not needed to use a seed) |
| `names.toml` | the maintainers' `[[name]]`, `[[unname]]`, `[[handle]]`, `[[unhandle]]` |
| `yanks.toml` | the maintainers' emergency `[[yank]]` and `[[unyank]]` (listing only) |

### Signed statements

Every statement has the fields below, then `signed_by` (the fingerprint, `SHA256:...`, of the key that signed it), `signature` (an SSH signature,
`-----BEGIN SSH SIGNATURE-----` ...) and optionally `accepted` (the acceptor's stamp, `2026-12-01T10:15:00Z`, outside the signature). The text a signature covers:

```
tomato-seeds-v1 LF
KIND LF
SUBJECT LF
NAME=VALUE LF        for each field the statement has, in the order of the table below
```

`SUBJECT` binds the statement to what it is about, so it cannot be copied under another name: the owner for `key` and `request`, `owner/name` for
`source`, `version`, `yank` and `moved` (taken from the file's path), the short name for `name` and `unname`, the handle for `handle` and `unhandle`, the seed for
the maintainers' yanks. A text value is the string itself, with no control character; a list is its items joined by `,`; a table (`seeds`) is its `key:value` pairs
sorted and joined by `,`; a field the statement does not have is left out. The signature is made with `ssh-keygen -Y sign -n tomato-seeds-v1` and the client
checks it with `ssh-keygen -Y verify` against **one** key, the one `signed_by` names, written into a one-line allowed-signers file by the client from the key
alone. Only `ssh-ed25519` keys are used. `tests/registry/gen.tom` builds these texts field by field, independently of the compiler's code (it imports nothing of `compiler/src`; it was `gen.sh`, in shell, until stage 6 of `docs/shell-to-tomato-plan.md`, and writes the same bytes).

| Kind (table) | Fields, in signing order |
| --- | --- |
| `key` (`[[key]]`) | `kind` (`root`, `rotate` or `revoke`), `public`, `retires`, `revokes`, `signed_by` |
| `source` | `git`, `path`, `mirrors`, `signed_by` |
| `version` | `version`, `commit`, `hash`, `tomato`, `modules`, `seeds`, `published`, `signed_by` |
| `yank` | `version`, `kind` (`bug`, `security`, `malware`), `reason`, `signed_by` |
| `moved` | `to`, `signed_by` |
| `request` | `ask` (`name`, `handle`, `release`), `seed`, `handle`, `key`, `signed_by` |
| `name` | `name`, `seed`, `granted`, `signed_by` (a maintainer) |
| `unname` | `name`, `reason`, `signed_by` (a maintainer) |
| `handle` | `handle`, `key`, `granted`, `signed_by` (a maintainer) |
| `unhandle` | `handle`, `reason`, `signed_by` (a maintainer) |
| maintainer `yank` (`yanks.toml`, signed as kind `maint-yank`) | `seed`, `version`, `kind` (`security`, `malware`), `reason`, `signed_by` |
| maintainer `unyank` (signed as `maint-unyank`) | `seed`, `version`, `reason`, `signed_by` |

### Owners and keys

An owner is a **domain** (`acme.example`: lowercase letters, digits and hyphens in dotted labels, no `xn--`) or a **handle** (no dot, 2 to 32 characters, not reserved,
not `k-...`); there is no key-only owner (D117a). `owners/OWNER.toml` holds the owner's keys in order: the first statement is a `root` signed by its own key; a
`rotate` adds a key (`public`) and may retire an old one (`retires`); a `revoke` ends a key (`revokes`). A later statement is signed by a key that was valid when it was
written. **A key that was retired or revoked cannot sign what came after**: a statement signed by it is valid only if it carries an `accepted` stamp earlier than the
stamp of the statement that ended the key (a statement with no stamp, as a file served by the owner would have, is not trusted if its key was ended). The client takes the
*order* inside one file from the file; across files it relies on the stamps. A domain's well-known file is **not** re-checked by this slice (the acceptor checked it).
A handle owner's root key must be one a maintainer granted in `names.toml`; with no maintainer key in your settings no handle is granted and its seeds are not vouched for.

### Seeds

In `seeds/OWNER/NAME.toml`, the last valid `[[source]]` applies; a version number is published once (the first valid statement stands, a second one for the same number is
ignored); a `[[yank]]` of the owner hides a version from the listing. `mirrors` are read and not used yet. The statements of different tables are applied in the order of the
tables, then of the file (TOML keeps no order across tables), so a rule that needs the order between a version and a yank uses the stamps.

### Short names and the maintainers' yank

`names.toml` and `yanks.toml` are applied in the order of the acceptor's stamps (statements without one first, then the order of the file's tables): a name granted, released
and granted again works with stamps. A short name is the seed's own name (`json5`, `-` and `_` alike); a name granted to a seed does not resolve once released. A maintainer's yank
hides a version from `add`'s choice and warns when the version is named; it **never stops a build, a lock or an install** (D117a); an owner's `malware` yank makes `add` and the
fetch of that version refuse unless `--allow-yanked` is given (the one consequence of D117a that is only proposed, D123a).

## Errors

E679 the settings (`[registry]`, `[registries.NAME]`, `[aliases]`, a registry name or URL, the words of `registry`, `alias`, `unalias`); E688 the words, key or index folder of `request-handle` and `maintain`; E689 an automatic check refuses the handle, there is no valid request, or the signing key is no maintainer's; E680 the index (no `config.toml`,
another format, not TOML); E681 `ssh-keygen` is missing; E682 a name or version that the registry does not have or does not vouch for (the ignored statements are listed in
the message); E683 requirements that cannot all be met; E684 a seed that is not what its signed entry says, or a lock and an index that disagree about a published version; E685 an
owner's malware yank without `--allow-yanked`; E686 the owner's key changed (`update`); E687 the owner's own server or a domain's well-known file cannot be used (not fetched, not valid, lists no key, or does not list a key the index gives the owner). E571 is also raised when a name needs a registry and none is set up. `docs/errors.md` has the one-line meanings.

## The fixture and the tests

`tests/registry/` is a signed index checked in as data: `index/` (made by `tomato run tests/registry/gen.tom main` with the test-only keys of `keys/`, which are public test data), `seeds-src/` (the seeds' files),
`tomato run tests/registry/gen.tom sources DEST` (one bare git repository for each seed, with deterministic commits, so the ids in the index are the ones the script makes on any machine) and `commits.txt`
and `fingerprints.txt`. The fixture holds a domain owner that rotated its key, a handle granted by a maintainer, versions yanked by an owner and by a maintainer, a statement signed after its key
was retired, one changed after it was signed, one signed by another owner's key, a short name that was granted and released, one granted by a key that is not a maintainer's, and seeds whose signed
entries do not match what is at their commit. `tests/run.sh` has `t_registry_logic` (`tests/registry_logic.tom`, the reader's rules and the handle checks) and `t_cli_registry` (six parts, the last two the handles and a program outside every project; the first four: setup, names and yanks and
mismatches and selection, install and offline). The sources are reached through a `git` shim that maps `https://git.fixture.example/OWNER/NAME.git` to the local repositories: there is no network.
