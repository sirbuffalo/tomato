# Fifth pre-1.0 audit: the work since the fourth audit, run through the installed program

Date: 2026-11-28. Base: `main` at `3b7ceefe`, merged again with `c78ddb1c` (no `sh` in the suite and CI), `4fa3d368` (a test runner
slice) and `f5e4b753` (the macOS test fixes, D150a) during the audit; every finding below was reproduced again by the lead on `4fa3d368`
with a `tomato` built by the one clang command from that commit's `compiler/bootstrap/tomato.ll` and installed with `./tomato install`
into an empty `HOME` (`f5e4b753` changes only `tomato build`'s display of an `-o` path through a link, and tests). The bar is
Davis's for 1.0: "polished and good", and "try actually running code". The earlier audits are `docs/language-design-review.md`, the
second audit (`6f94caa6`, `2cd11515`), `docs/third-audit.md` and `docs/fourth-audit.md`; this one looks only at what landed after the
fourth (`c4d923f5`): about 30 commits and 35,000 lines (the CLI as one Tomato binary, install/update/rollback/doctor, the repl in
Tomato, std and the runtime embedded, the Tomato test runner, the release tools, the bootstrap, std stage 1, the registry client, the
warnings, the fourth audit's fixes), and repeats nothing those audits already record.

## How it was done

The lead built `tomato` on both systems with exactly the command of `compiler/bootstrap/README.md` (31 s on Linux at load about 10,
18 s on Davis's MacBook Pro at load about 40), installed it into a scratch `HOME` with `PATH` and `TMPDIR` overridden, and ran
everything through that installed program. Eight auditors (Sonnet subagents, one narrow area each) did the same on Linux, each in its
own `HOME`: they wrote and ran real programs and commands, in debug, `--mode release`, an AddressSanitizer build and the WebAssembly
path (`native/tomato-jsc.js` under node), saved a minimal repro for each finding, and edited nothing. The lead re-ran every finding,
merged those with one cause, dropped what earlier audits or `TODO.md` already carry, and ran the Mac items of `TODO.md` on the Mac
itself (all in `/tmp/tomato-audit5`, with `HOME`, `PATH` and `TMPDIR` pointing there; nothing of Davis's `~/.tomato`, `~/.local` or
shell set-up was touched, nothing was signed, uploaded, tagged or pushed).

| Area | What was run |
| --- | --- |
| install | the bootstrap command in a copy of the tree, `./tomato install` (twice, `TOMATO_HOME`/`TOMATO_BIN`, spaces, relative paths, a foreign `tomato`, unwritable folders), the installed program with the checkout moved away, `tomatoc` by `argv[0]`; `doctor` and the first `run` with no compiler, a compiler that cannot link and one without LTO; `update` and `--rollback` against local fixture releases (bad checksum, `http`, truncated and corrupt archives, five kinds of broken new program, `--minor`/`--pre`, concurrent runs and updates, INT/TERM/HUP during the download, the smoke test and the swap) |
| kill | INT, TERM and HUP to `run`, `build`, `build --jobs`, `test`, `compile`, `seed install` and the repl at each phase, to the process and to its group; leftover temp files, children and cache files; ten first runs at once on an empty cache; a damaged cache |
| std1 | a `du`/`find` over `os.walk` (symlink loops, unreadable folders), `glob` against Python's, `copytree`/`rmtree` against `cp -a`, `exchange` with a reader, `mkdtemp`/`mkstemp`, `sha256_file` of 100 MB, gzip and tar against the system `tar` and `gzip` both ways (long names, links, sparse, pax, GNU), 15 hostile archives, 1,500 fuzzed archives under ASan, `requests.download` refusals, `sys.run`/`spawn`/`tee` (5 MB both streams, 200 children), `signal.watch` cleanup, the browser errors |
| registry | the fixture index of `tests/registry`: `registry add/update/list`, aliases, `add NAME`, owner/name, handles, domain owners with the well-known check, `--from-owner`/`--index-only`, MVS, `tree`/`why`/`outdated`/`update`, key changes, yanks, `search`/`info`, `request-handle`/`maintain handle`, `verify`/`vendor`/`remove`, the `# seeds:` line of a lone program, path and git seeds, foreign symbols, tampered and malformed input |
| docs | every program and command block of `README.md`, `site/guide.html`, `docs/specification.md`, `docs/testing.md`, `docs/manifest.md`, `docs/registry.md`, `docs/errors.md`, `docs/binary-helpers.md`, `compiler/bootstrap/README.md`, `site/download.html` and `site/examples.json`, native and wasm; the prose against the program; `site/docs` and `site/wasm/std` against their sources |
| lang | eight 100 to 300 line programs (word frequency, a JSON+TOML config merger over `value`, a binary archive with `bytes`/`struct`/crc32/sha256, a class hierarchy with interfaces and optionals, an error program with `finally`/retries/bare `raise` across `await`, an async program, a calculator, a multi-entry CLI) in all four builds; every repro of the fourth audit and variations of it; D149a; the unstable and deprecation warnings; the `std/errors.txt` check |
| repl | piped and pty sessions (definitions, redefinitions, errors mid-session, imports, top-level `await`, `input()`, every colon command, `:save`/`:load`, a file on the command line), files, environment, `sys.run`/`spawn`, 100,000 lines of output, unicode and a 200,000-character line, Ctrl-C during a loop, `sleep` and a child, Ctrl-D, two repls at once, the four `tests/repl_*.exp` scripts, `TMPDIR` after each way out |
| devtools | the bootstrap again and `tomato build tomato.ll --jobs 8`, a program built from source by the program built from source (byte for byte), `--jobs` edge values, a `PATH` with no `sh`; `dev/test.tom` with `--only`, `--legacy`, `-j 1`/`-j 8`, and INT/TERM/HUP 40 s into `--fast -j 8`; `dev/build.tom` (twice, unpacked with `tar`), `dev/wasm.tom` with the WASI SDK against `site/wasm`, `dev/tables.tom`, `dev/site.tom`, `dev/release_resume.tom` (its fakes only), `freeze_errors`, `linux_setup check_lto`, `perf_snapshot`, the tools' usages |
| Mac (lead) | the Mac items of `TODO.md`: below, "The Mac items" |

A path written `$S/AREA/repro/...` is an auditor's repro script in the audit's scratch folder, which is not kept; every item carries
the commands that reproduce it.

## Blockers for 1.0

**1. On a FAT volume on macOS, `os.exchange` reports a swap and deletes one of the two files (std, Mac).** macOS 27's `msdos` file
system (FSKit) answers `renamex_np(a, b, RENAME_SWAP)` with success and does a plain rename: `b` is replaced by `a`, and `a` is gone.
`tomato_os_exchange` (`runtime/tomato_rt.c`) trusts the 0, so `os.exchange` returns `True` and the data of one name is lost. Repro on a
Mac (a FAT disk image in a scratch folder; any USB stick or SD card formatted FAT is the same):

```
hdiutil create -size 40m -fs MS-DOS -volname T fat.dmg && mkdir m && hdiutil attach -nobrowse -mountpoint $PWD/m fat.dmg && mkdir m/w
# ex2.tom: os.write_text(w+'/x','first'); os.write_text(w+'/y','second'); print(os.exchange(w+'/x', w+'/y')); print(os.listdir(w))
tomato run ex2.tom main $PWD/m/w      # True, then ['._y', 'y']: x is gone, y holds 'first'
```

A 10-line C program calling `renamex_np` shows the same (`renamex_np=0`, `a` missing). HFS+ and ExFAT answer `ENOTSUP` and take the
three-rename fallback correctly; APFS swaps. Expected: never lose a name. For example, check the file system first (`statfs`'s
`f_fstypename`: take the fallback unless it is `apfs`), or `lstat` both names after the call and fail loudly if one is gone.
`tomato install`, `update` and `--rollback` swap folders with the same call, and `cli_install.tom`'s probe on two empty folders
"succeeds" there too: with `TOMATO_HOME` on the FAT image the first install works, and every later install (and so every update) is
refused with `error: cannot put the new install in place: the old one is kept (could not exchange '.../.native.new.93861' and
'.../native': Directory not empty)`, since a rename over a non-empty folder fails. The old install survives, but it can never be
replaced. `tests/programs/os_exchange.tom`
fails there with `FileNotFoundError` at its first read.

**2. A `bool` read before it is assigned on some path is whatever the compiler makes of it (compiler, lang 1).**

```
def pick(flag: bool) -> bool:
    if flag:
        b = True
    return b
@main
def main():
    print(pick(False))      # True, in debug and in release
```

The "might not have a value" warning is given, but the program runs and prints `True` (with `b = False` in the branch it prints
`False`; used in an `if`, the result differs again). An `int` or `float` reads as 0, and text, lists, dicts, bytes and objects are
E658 at run time (D137a). Expected: E658 for a `bool` too, or `False`; a value that depends on the optimiser is the kind of undefined
behaviour the safe subset promises not to have.

## Should fix

**3. Once the program runs, `tomato run` ignores INT, TERM and HUP sent to its own process (CLI, kill 2, Mac).** A signal to the
`tomato` pid alone (what `timeout --foreground`, a supervisor, `kill PID` or "send it INT from another terminal" do) leaves the program
running. Linux: `timeout --foreground 20 tomato run sleeper.tom` (600 `await sleep(0.1)`) ran to its end, 62 s, and exited 124; a second
TERM does nothing either, though `std/signal.tom` says a second signal has its default effect. Mac: `tomato run slow.tom` went on
printing for 15 s after each of INT, TERM and HUP, and `tomato run dev/test.tom main --fast` for 30 s until SIGKILL, which left its
`tomato-*` and `tomato-test.*` folders. The same signals to the process group (what Ctrl-C does) work on both: 130, 143, 129 in 1 to 3 s
and nothing left, and a signal to the pid during the compile or the link also works (`tomato build` on the Mac: 130 and 143 in 4 s).
Expected: pass the signal on to the program (the runner then cleans up), and a second one kills it.

**4. The repl ignores TERM and HUP when it reads plain lines, and survives its terminal closing while a piece runs (repl, kill 1).**
With `TERM=dumb` (or the line editor off), `kill -TERM`, `-HUP` or `-INT` to `tomato repl` at the prompt leaves it running (20 s and
more; with the line editor it ends at once, 143 and 129). Closing the terminal while a piece runs (`while True:` / `pass`; expect's
`close` on the pty, as a closed terminal window does) leaves `tomato repl` and the piece's program alive 15 s later, the program at 100%
CPU, and the `tomato-repl-*` folder in `TMPDIR`; the auditor saw them still there after about 5 minutes. Expected: TERM and HUP end the
session with 143 and 129 and remove its folder, in every state (`cli_sys.tom` says so).

**5. A session saved with `:save` cannot be loaded again (repl 1).** `:save p.tom` writes the session as `@main` /
`def tomato_repl_main():` / `x=1`; `:reset` then `:load p.tom` is `error[E120]: 'tomato_repl_main' is defined twice in module 'main'`,
then `error[E350]: stack overflow: a function calls itself too deeply`, and `x` is not defined. In a larger session the auditor's
`:load` of a saved file ran 4 minutes with no output until it was killed. Repro: `printf 'x=1\n:save p.tom\n:reset\n:load p.tom\nx\n' |
tomato repl`. Expected: `:load` takes what `:save` wrote (and the file reads as the user's code, not an internal name), and a clash is
an ordinary error.

**6. A damaged cached runtime breaks every build until the cache is deleted, with no word of the cache (CLI, kill 5).**
`truncate -s 1000 ~/.cache/tomato/rt-*.o` (a crash or a full disk while writing it, a bad copy): every `tomato run` and `tomato build`
then fails with `.../rt-213a....o: file not recognized: file format not recognized` and `clang: error: linker command failed`, and
`tomato doctor` says `ready: programs build and run`. Only an empty file is noticed. Expected: when a link with the cached object fails,
build the object again (or check it), and name the cache in the error.

**7. A program killed by a signal loses what it printed to a pipe or file (runtime, lang 16).** `print('start')` then a loop, built,
run as `./prog main > out.txt` and sent TERM: status 143, `out.txt` is empty; under Python's `subprocess` with INT, the same. A
`finally` around the loop does not run either. Python prints `start` (and runs the `finally` for Ctrl-C). Expected: flush standard
output when a signal ends the program (the runtime already catches these for `signal.watch`), so `prog | tee log` keeps its log.

**8. A `set`, `dict` or `tuple` cannot be turned into a list or sorted, and `docs/testing.md` says it can (std, docs, lang 3).**
`list({3, 1, 2})` is E223 and `sorted(s)`, `sorted(d)` are E331, with no help; a set has only `add`, `remove` and `discard`, so a loop is
the only way; a `*words: tuple[str]` cannot be passed to `','.join` or `list()`. `docs/testing.md` line 123 tells the reader to compare
`sorted(list(s))`. Expected: `list()` and `sorted()` of any iterable (Python's spelling), or at least a help line with the way that works,
and the docs fixed.

**9. Import aliases that shadow built-ins: fourth-audit item 8 is half fixed (names, lang 5).** Type names now give E608, but
`from math import sqrt as print` silently replaces `print` (`print(1.0)` prints nothing), and `import json as Error` (or `as ValueError`,
`as range`, `as Sized`, `as self`) is accepted and ignored: `raise Error('x')` raises the built-in, and the import gets a false "imported
but never used" warning that names "the module 'json as Error'". Expected: E608/E623 for every name the language keeps, as a variable
with that name gets.

**10. `x is Subclass` does not narrow a union whose member is the base class (narrowing, lang 4).** `def f(v: int | Item)` with
`if v is Perishable: return str(v.days)` is `E168: a value of type Item | int has no fields` at `v.days`; with `v: Item` it narrows.
Expected: narrowed to `Perishable`, as for a plain class (D110a, D112a).

**11. Wrong-typed parameter defaults are not checked where they are written (compiler, lang 2).** `def g(a: str = 5, b: list[int] =
None, c: int = 1.5)` and a method `def m(self, x: int = 'no')` compile and run with no error or warning; only a call that uses the
default gets an E324, with the caret on the call. Expected: E324 at the default.

**12. Registry: an index update that drops a statement or goes back in time says nothing (registry 2).** A copy of the index with
one signed `[[yank]]` edited: `registry update` prints `updated 66cff5a24bd6 -> 250fbef70934 (5 seeds ...)`, the edited yank is
ignored, so `seed info` no longer shows 1.1.0 as yanked and `outdated` and `add` offer it; updating to the older commit prints
`updated 250fbef -> 66cff5a` with no word that it went back. A mirror can so remove a yank silently. Repro:
`$S/registry/repro/02_tampered_index_silent.sh`. Expected: a line such as `1 statement ignored (bad signature)` after `update` and in
`info`, and a warning (or a refusal without a flag) when the new commit is not a descendant of the old.

**13. `tomato doctor` says libcurl is not found on every Mac (doctor, Mac).** `note libcurl: not found in the usual folders (only programs
that use requests, and tomato update, need it)`. `cli_doctor.tom` looks for the file `/usr/lib/libcurl.4.dylib`, which macOS has kept only
in the dyld shared cache since macOS 11; `dlopen` finds it, and `requests` works (a request to a closed port gives curl's own
`Couldn't connect to server`). Expected: `ok`, by asking `dlopen` as the runtime does, or no line on macOS.

**14. With the command line tools missing, `doctor` calls the compiler `ok` (doctor, Mac).** With `DEVELOPER_DIR=/nonexistent` (what
`/usr/bin/clang` says when the tools are missing or moved): `ok the C compiler: xcrun: error: missing DEVELOPER_DIR path: /nonexistent
(/usr/bin/clang)`, then `error compile and link: this clang cannot build a program of two C files`. The fix line is right
(`xcode-select --install`), but the first line takes the error text for a version. Expected: `error the C compiler: ... the command line
tools are not installed` with the line, the case a new Mac user meets first.

**15. `tomato update` and `--rollback` on a loose copy of the program act on the folder above it (update, install 1).** A `tomato`
copied alone to `PREFIX/bin/tomato`: `tomato update` installs into `PREFIX/native` (for `/usr/local/bin/tomato`, `/usr/local/native`)
and links `~/.local/bin/tomato`; `--rollback` looks for `PREFIX/previous`; with no fixture `update` answers "is the latest". Repro:
`$S/install/repro/l1_lone_binary.sh`. Expected: refuse unless the program is in an install (`VERSION` and `bin/tomato` beside it), and
say how to install.

**16. A relative `TOMATO_HOME` or `TOMATO_BIN` makes a link that points nowhere (install 2).** `TOMATO_HOME=th TOMATO_BIN=bn ./tomato
install` reports success and links `bn/tomato -> th/native/bin/tomato` (relative to `bn/`), which does not run; `TOMATO_HOME='~/x'` makes a
folder named `~`. Expected: make them absolute, or refuse.

**17. A missing or unwritable `TMPDIR` gives std call traces, and `install` then leaves a folder (CLI, install 3).** `TMPDIR=/nonexistent
tomato run hello.tom`: `error[E505]: FileNotFoundError: could not make a temporary directory in '/nonexistent/tmp' ... at os.mkdtemp
(line 358) at cli_sys.mkdtemp (line 47) at cli_build.build_command (line 250)`; `install` the same and `~/.tomato/.native.new.PID` stays.
Expected: one line that names `TMPDIR`, and nothing left.

**18. `os.copytree` into its own subfolder copies itself until the path is too long (std, std1 1).** `os.copytree('cc', 'cc/x/new')`
makes about 2,000 nested copies and fails with a 4 KB `E515 could not copy 'cc/x/new/x/new/...': File name too long`, leaving the tree on
disk. Expected: "cannot copy a folder into itself" before anything is written (as `cp -r` does).

**19. `os.glob('**')` gives an empty path (std, std1 2).** In a folder with `g/f`: `['', 'g', 'g/f']`. Expected: `['g', 'g/f']`, what Python's
`glob('**', recursive=True)` gives. Also: `x[^1a]` negates (Python takes `^` literally, the docs list only `[!...]`), and
`*/` lists files and dangling links as well as folders.

**20. The help of `is` on a tuple says to use `==`, which tuples do not have (diagnostics, docs 2).** `a is (1, 2)` is E190 with `= help:
... a value of type tuple[int] has no identity, so compare it with ==`; `a == (1, 2)` is then `E190: cannot use '==' with tuple[int] and
tuple[int]`. `site/guide.html` line 29 says the same. Expected: either `==` on tuples (D75a and `docs/testing.md` say there is none),
or a help that says to compare the items.

**21. `seed verify` fails a project whose seeds are vendored when the store is empty (seeds, registry 1).** With `[seed-store] vendor =
"vendor"` and the store emptied: `MISSING ... the store copy ... is not there (run: tomato seed install)`, `E606 verify found 2 problems`,
status 1, though every vendor copy is `ok` and builds work; `docs/manifest.md` line 300 makes a path seed's missing folder `skipped` in
the same situation. Expected: the store copy is `skipped` when a good vendor copy serves the build, so a CI that vendors passes.

**22. Registry messages that mislead (registry 3, 4, 5).** `seed add acme.example/json5@1.1.0` on a project that already asks for
1.2.0 prints the summary for 1.1.0 and then `added acme.example/json5 1.2.0` (the higher minimum is kept, as documented, but the output
does not say so, and 1.1.0's yank warning is not shown); `seed add acme.example/nosuch` reports only the owner's server's 404 (`E687
https://acme.example/.well-known/tomato-seeds/nosuch.toml could not be fetched: curl: (22) ... 404`), not that the registry has no such
seed; errors about a command-line word still carry the absolute path of `tomato.toml` as a prefix (`E682 /abs/.../tomato.toml: ... has no
version 9.9.9`; fourth-audit P3, half fixed), and an E682 for a version that does not exist lists ignored statements about another one.

**23. Errors in a file given to the repl point at `repl:` lines, and blame the wrong definition (repl 2).** `printf 'good(1)\n' | tomato
repl bad.tom`, with an error on line 5 of `bad.tom`: `--> repl:5:14`, then `E340 the function 'good' is not defined` with a hint that
`good`'s definition was refused (the whole file was, because of `bad`). Expected: `bad.tom:5:14`, and a hint that says the file was
refused.

**24. Interrupted compiles leave clang's temporary files behind (CLI, kill 3, 4, 6).** A signal while clang writes the cached runtime
leaves `.tmp-XXXXXXXX.YYYYYYYYYY.tmp` in the cache folder (three times in three tries on an empty cache, INT to the group), and
`cli_rtcache.tom`'s sweep matches only `.tmp.` names, so they stay for ever; INT to `tomato doctor` half a second in leaves
`tomato-doctor-*` and clang's `a-*.o`, `b-*.o` in `TMPDIR` (doctor does not watch signals; rc 130). The auditor also saw clang's
`program-XXXXXX.o` left in `TMPDIR` by group signals during the link of `run`, `build`, `test` and the repl. Expected: nothing left (run
clang with `TMPDIR` set to tomato's own temporary folder, sweep clang's names too, and watch signals in `doctor`).

**25. Exit statuses and argument checks of the commands disagree (CLI, install 4).** `tomato.tom` says status 2 is a usage error. `doctor
extra`, `install --help` and an unknown command give 2; `run --bogus`, `build --bogus`, `test --bogus`, `update --bogus`, `update --help`
and `--color=bogus` give 1 (a missing `--color` value gives 2); `tomato repl --bogus` prints `error: cannot read --bogus` and exits 0;
`version --bogus`, `version extra`, `help foo` are accepted silently; `tomato --color=never version` (the help's "Options for every
command") is `unknown command '--color=never'`; `tomato update --help` and `tomato repl --help` are errors, not help. Expected: 2 and the
same treatment everywhere, and `--help` after any command shows its line of `tomato help`.

**26. `--mode release` without LTO repeats the raw linker text on every build, without the fix line (CLI, install 5).** `warning: LTO
link failed; linking without cross-module optimization` / `the linker said: ...`, every run, where `doctor` has the line (`sudo apt
install llvm lld`). Expected: the line once (or a note that `doctor` explains it), and not on every build.

**27. `dev/build.tom` takes any first word as the archive URL, and a failed run leaves an output folder it then refuses (release
tools, devtools 2, 3).** `tomato run dev/build.tom main --help` builds an archive and writes `"url": "--help"` into `latest.json` (no
argument builds at once too; there is no usage), and `dev/site.tom build` copies that file into `site/` (only `site check` notices).
`TOMATO_RELEASE_PREBUILT="Linux=/bin/true"` fails with `'Linux' is not OS-ARCH` after the old output was deleted and a partial
`tomato-0.51/` written; the next run with good input says `... is not empty and not release output; refusing to delete it`. Expected: a
usage, a check that the URL is a URL, and the inputs checked before the output folder is touched.

**28. `dev/test.tom main --only WORDS` fails every command-line test unless `install` is one of the words (test runner, devtools 4).**
`--only explain,color,compile` gives `4 passed, 22 failed`, each `sh: .../tomato-test.N/home/bin/tomato: not found` (`--legacy` the same;
on the Mac the lead's `--only cli_build_tables,cli_seeds,...` failed 459 of 495 checks the same way). `tests/README.md` describes `--only` without this.
Expected: `--only` runs the install the chosen tests need.

**29. Stale and wrong sentences in the docs (docs).**
- `README.md` line 48: `native/` holds "the repl (a shell script, until stage 3b ...)"; it holds only the two jsc helpers. Line 11 leaves
  `init` and `seed` out of the list of commands; lines 13 and 56 describe `tests/run.sh` as the suite, which since `c78ddb1c` is only the bridge of
  `dev/test.tom` (`tests/README.md` the same).
- `site/guide.html`: the Commands table has no `tomato test` (it is in `tomato help`, the README and `docs/testing.md`); "every class is a
  RuntimeError, so catch RuntimeError takes any of them" (line 421; an `AssertionError` is not one, as `docs/errors.md` says); the Lists
  block's comment `# index out of range` (line 47; the message is `index 10 is out of range for a list of 5 items`).
- `docs/testing.md` line 3: "the `test` command in `native/tomato`"; `docs/specification.md` line 406 (D88a): the repl reads pieces with
  `tomato-repl-edit` "built by the installer" (gone); `docs/manifest.md` line 109 names `release/release.sh` (gone; `dev/semver.tom`).
- `docs/decisions.md` D140a gives the gzip and tar ids as E656 to E662 and E665 to E669; the code and `docs/errors.md` use E664 to E678
  (E656 and E657 are D136a's `catch` errors).
- `compiler/bootstrap/README.md`: `tomatoc FILE ENTRY STD` needs `STD` with a trailing slash; `std` gives `E25 could not open
  'stderrors.txt'` and a compiler call trace, and from another folder the default `std/` is looked up relative to it, even for the
  installed `tomatoc`, whose std is embedded.
- `tomato help` for `seed request-handle` says "a handle (dave/thing)" (`docs/registry.md` too), but the handle is `dave`
  (`request-handle dave/thing` is E688), and it does not list `--max-per-key N`, which both commands take.
- `README.md`'s quick start builds `-o hello` and then runs `mkdir hello`, which fails in the same folder (`File exists`).

## Polish

| Id | Area | What | Repro / observed |
| --- | --- | --- | --- |
| P1 | doctor | a clang that cannot link: the first `run` prints the linker's lines, then the same lines again inside the error; `tomato test` calls it "did not compile" | a clang wrapper that fails without `-c`: `ld: library not found for -lSystem` twice (Mac and Linux) |
| P2 | install | `tomato install` (and an update) with no clang on `PATH` ends like a success: the last lines are `installed to ...`, `try: tomato run ...`, status 0; the only sign is the `doctor` error in the middle | `PATH=/usr/bin:/bin ./tomato install` with no clang there |
| P3 | install | a second foreign `tomato` in `TOMATO_BIN` overwrites the `tomato.old` kept from the first (that file is lost); a foreign symbolic link is replaced without being kept; a folder named `tomato` there fails after the install is in place (`Not a directory`) | `echo a > bin/tomato; tomato install; echo b > bin/tomato; tomato install; cat bin/tomato.old` gives `b` |
| P4 | update | the whole `doctor` report is printed in every `update` and `install`, its first line naming the temporary `.native.new.PID/bin/tomato`; `http://` is "cannot download http://..." without saying only https is allowed; an upper-case sha256 is "no valid sha256"; `--rollback` that goes forward says "rolled back to v0.51 (from v0.50)"; the writable-folder check comes after the download | Mac fixture update; `$S/install/repro/u3_failures.sh`, `d1_unwritable.sh` |
| P5 | update | a checksum-valid but corrupt archive gives `error[E666]: GzipError: could not extract ... at tarfile.extract` (a std trace); `"version": "abc"` gives `E17 the text is not a whole number at manifest.core_part` | `$S/install/repro/u3_failures.sh` |
| P6 | install | `tomato install` run from an installed `tomato` refuses with a very long sentence and no "it is already installed" | |
| P7 | std | tar errors say "could not could not" | `tarfile.entries('nonexistent.tar')`: `FileNotFoundError: could not could not open 'nonexistent.tar'`; `tarfile.create` to `/nonexdir/a.tar` the same |
| P8 | std | a file that is not a tar archive is "the archive 'n.gz' ends in the middle of a header" | `tarfile.entries` of a text file |
| P9 | std | the browser errors are worded three ways: `copy is not available in the browser playground` (no module), `signal.watch ...`, `tarfile.create ...`; `requests.download` raises `ConnectionError` E364 where D139a item 10 says `RuntimeError` E514; the repl's jsc fallback on a Mac shows "the browser playground" too | `$S/std1/repro/wasm.sh` |
| P10 | std | `os.chmod('x', 0o755)` is `E154 a number cannot be followed by letters ...` with the help "put a space or an operator between the number and the name"; nothing says Tomato has no `0o`/`0x` literals, or to write 493 | |
| P11 | std | `requests.download` refusals do not name the URL (`the url must start with https://` for `http://...`, `ftp://x/y`, `''`); a redirect to http gives curl's `Protocol "http" disabled (in redirect)` | |
| P12 | std | `tarfile.create` archives an absolute or escaping symlink without a word and `extract` then refuses it; `extract` stops at the first refused entry (0 files written for an archive that starts with one); symlinks get mtime 0 (`tar tv` shows 1969-12-31); `copytree` keeps modes and links but not mtimes | |
| P13 | std | `signal.watch()` and a program that only waits in `await sleep(...)`: INT, TERM and HUP are ignored until it calls `signal.check()`; a second signal kills it at once and the `finally` does not run (documented, but `sleep` is the wait a long-running tool uses) | `$S/std1/repro/sig.tom asleep` |
| P14 | compiler | E114 for a field an imported class does not have underlines the whole statement and has no "did you mean" | `r = await requests.get(u)` / `print(r.status_code)`: caret under all of `print(...)`, no hint of `status`; a local class gets the right caret |
| P15 | compiler | E324 wording: `len(5)` "has type int, but str is expected"; `n[0]` with `n: int` "the value being indexed has type int, but str is expected"; `min(2.5, 1)` "every value given to min() has type int" | `$S/lang/repro/i_len_int_msg.tom` and the two beside it |
| P16 | compiler | `catch struct.StructError:` without `import struct` is `E335 expected ':', but found '.'`, though E657's help tells the user to write exactly that | |
| P17 | compiler | after `catch X as e`, `e = 5` is E324 "has type int, but Error is expected": the name is retired for reading (fourth-audit 4) but keeps its type for writing | `$S/lang/repro/i4d_catch_name_reassign.tom` |
| P18 | CLI | `def main(x: float = 2.5)` is `E158 a program input cannot have a float default` (float inputs are allowed) with the caret under the whole `def` line and no help; E176 and E593 the same | |
| P19 | CLI | an entry has no `--help` (`./cli stats --help` is E352 with the usage line; only the top-level `-h` lists the entries) | |
| P20 | std | `await asyncio.sleep(0.1)` is E340 with the help listing `asyncio`'s names, never saying that `sleep` is a built-in | |
| P21 | std | text methods: `split(sep, maxsplit)` does not exist (`rsplit` has it; E128 with no help); `isupper`/`islower` do not exist (E338 suggests `upper`); Unicode spaces (U+00A0, U+2003) are not whitespace for `split()`, `strip()`, `isspace()` | |
| P22 | runtime | a missing dict key is `E06 the key is not there`, without the key | `d = {'a': 1}; d['zz']` |
| P23 | CLI | `tomato explain E999` (no such id) prints `error[E999]: an error the table does not list` and exits 0 | |
| P24 | dev | `dev/freeze_errors.tom freeze` re-freezes an edited frozen line without a word (then `check` says ok), and freezes a file that shrank | `$S/lang/repro/freeze_errors_refreeze.txt` |
| P25 | repl | piped, `sys.exit(3)` is ignored without a word (the next line runs; status 0); in a pty it ends the session | `printf 'import sys\nprint(1)\nsys.exit(3)\nprint(2)\n' \| tomato repl` prints `1 2` |
| P26 | repl | a bare expression whose value changes between runs is shown again by the next piece (the session re-runs, D104a): `t0 = time.time()`, `time.time() - t0`, `print("after")` shows two different numbers and then `after` | piped |
| P27 | CLI | `tomato compile` and a big `tomato run` take the first Ctrl-C silently and finish the in-process compile first (a 200 s compile of `compiler/src/tomato.tom` under load stopped 180 s after it); a second Ctrl-C stops at once, but nothing says so | `$S/kill/repro/compile_latency.sh` |
| P28 | registry | stale text from before the registry: E622's help "a name alone cannot be fetched until there is a registry"; `seed check` prints "there is no registry yet, so the seed is used from its git URL"; `docs/manifest.md` "There is no index field yet" (the lock has `index = "NAME"`); E622 for a version below the minimum suggests `seed update` or another rev where a registry seed needs `seed add NAME@VERSION` | `$S/registry/repro/05_stale_registry_text.sh` |
| P29 | registry | messages: a bad commit in `tomato.lock` is git's text joined with ` / ` and no help (a registry URL that does not exist too); a lock whose hash was edited is E601 "the repository does not hold what the owner published" (the lock changed); a malformed `tomato.lock` is "the configuration file ... is not valid TOML" with no `seed install` hint; `ACME.example/json5` is E621 and `acme..example/json5` E682; `seed add me/sd --path DIR` says "takes --path DIR, --git URL ... one of them once" (path seeds take no name); `seed add` outside a project does not mention `tomato init`; `seed why NAME extra` prints the whole `tomato help` | `$S/registry/repro/06_bad_lock_commit.sh` |
| P30 | registry | `seed add` prints the summary of a seed (`dave/liar 1.0.0 signed by handle dave ... status: listed`) before refusing it (E684, the entry's hash is another seed's); `seed alias j5 X` over an existing alias replaces it silently; a pre-release (`json5@2.0.0-rc.1`, or one pulled in by a dependency) gets no warning; the foreign-symbol prompt refuses a pipe (`echo y \|`, E602 "not a terminal"), where the docs say it reads standard input | |
| P31 | repl | `tomato repl \| head -2` (the repl dies of SIGPIPE, 141) leaves its `tomato-repl-*` folder in `TMPDIR` | `printf 'for i in range(100000):\n    print(i)\n\n' \| tomato repl \| head -2` |
| P32 | repl | a colon command without its argument is "unknown command": `:load` gives `error: unknown command :load (try :help)`, `:help me` the same | expected `usage: :load FILE` |
| P33 | repl | after a refused class, `P(3)` is E340 with `= help: did you mean 'x'?` (a variable of the session) above the good new `hint:` line; fourth-audit P22 is half fixed | `x = 5`, `class P:` / `n: int`, `P(3).n` |
| P34 | CLI | an empty `.ll` file is linked as it is: raw `ld` errors (`undefined reference to 'main'`, `tomato_kinds`) and no "empty file"; the failed link leaves a non-executable `x` on disk | `: > empty.ll; tomato build empty.ll -o x` |
| P35 | dev | the dev tools' usages: `dev/bench.tom` with no arguments starts the whole benchmark run; `dev/linux_setup.tom` with none downloads about 1 GB (Go, rustup) without asking; `dev/perf_snapshot.tom main --help` says `... is for Tomato v0.51, not v--help`; `dev/freeze_errors.tom` with no entry is E228 listing `check, freeze` rather than a usage | |

## Fixed on main during the audit

- **The suite failed on macOS** (found here on `3b7ceefe` and `4fa3d368`, fixed by `f5e4b753`, D150a, in a parallel task). On Davis's Mac
  the fast tier of `dev/test.tom` had 29 or 30 failures and the full tier 6 (with `TMPDIR` a physical path) or about 30 (through a
  link, as macOS's `/var/folders/...` and `/tmp` are): about 25 path comparisons between a resolved and an unresolved path, `trig_radians`
  (macOS 27's `tan` 2 units off at four huge arguments), the `/dev/full` progress-bar check, the case-clash seed fixture on a
  case-insensitive volume, and an occasional `build: from a folder below the project` (it saw another test's `[build] output`; it did not
  fail on `4fa3d368` or `f5e4b753`). The lead re-ran the fast tier on `f5e4b753` on the Mac with `TMPDIR` through a link: 2,554 passed, 0
  failed. The registry-fixture check (`gen.sh`) that failed on `3b7ceefe` passes since `c78ddb1c`, and the `lineedit_test_PID_dir`
  folders a run left in `TMPDIR` on `3b7ceefe` are no longer left.
- **Git seeds needed `sh`** (`seedstore.tom` ran `sh -c` for `git cat-file`; `E600 ... could not run 'sh'` with no `sh` on `PATH`): fixed by
  `c78ddb1c`, which writes the blob with std's file output.

## The Mac items

Davis's MacBook Pro (arm64, macOS 27.0.1, Apple clang 21, 12 cores, `/bin/sh` bash 3.2.57), tree `3b7ceefe`, everything under
`/tmp/tomato-audit5` with `HOME`, `PATH` (`~/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin`) and `TMPDIR` pointing there. The Mac was
shared: another task was running the suite on it at the same time, so the load was 7 to 47 throughout and the times below are loaded.

| `TODO.md` item | Result |
| --- | --- |
| Run the new `sys_async` test on macOS | **Done, passes.** `sys_async`, `sys_run` (the `/dev/fd` open-files check), `os_exchange`, `os_tree`, `signal_cleanup`, `hashlib_file`, `sys_tee`, `gzip_basic` and `tarfile_roundtrip` give their expected output in debug, release and an AddressSanitizer build (no report; macOS has no leak checker). |
| Run the Tomato runner on macOS (fast and full tier, and an interrupt test) | **Run; not met yet.** Fast tier at `-j 4`: `dev/test.tom` 2,791 passed and 30 failed in 558 s, `tests/run.sh` 2,780 and 31 in 604 s (the port is 8% faster); the verdicts are the same apart from 11 checks that exist only in the port (`--jobs`, `.ll` input, `TOMATO`) and one flaky `run.sh` check. Full tier: `dev/test.tom` 3,173 passed and 6 failed in 594 s; `run.sh` 3,135 and 31 in 661 s. The failures were the ones D150a fixed during the audit (below, "Fixed on main during the audit"): on `f5e4b753` the fast tier passes on the Mac, 2,554 passed and 0 failed in 459 s, with a `TMPDIR` through a symbolic link and nothing left in it. The interrupt test (the runner started with default signal dispositions, signalled 40 s in): INT, TERM and HUP to its process group end it with 130, 143 and 129 in 1 to 3 s, with nothing left in `TMPDIR` and no process left; the same signals to the `tomato` pid alone do not stop it (finding 3). The full tier on `f5e4b753` and the wall time against `run.sh` on that commit were not run again (`run.sh` no longer runs alone). |
| Run the macOS part of the stage 3 acceptance | **Done, two findings.** `doctor`: all `ok` except libcurl, reported "not found in the usual folders" on every Mac although `requests` works (finding 13). First run with no clang on `PATH`: the exact `xcode-select --install` line, status 1, nothing in the cache; with a clang that cannot link: the right line (`xcode-select --install (or ... sudo xcode-select --reset)`), the linker's lines printed twice (polish); without LTO: `doctor` warns with the line, `--mode release` links without it and says so. With the command line tools missing (simulated with `DEVELOPER_DIR=/nonexistent`) `doctor` says `ok the C compiler: xcrun: error: missing DEVELOPER_DIR path` (finding 14). `update` against a local fixture release (`dev/build.tom` with the Mac program as `prebuilt/darwin-arm64`): 0.50 to 0.51 in 9 s, a second update is a no-op, `--rollback` goes back and forward again. The binary reproduces itself: the suite's `t_cli_reproduces` passes on the Mac (two builds with different `-o` names differ only in the ad-hoc signature's identifier, 48 bytes, as expected). Startup: `tomato version` 0 to 20 ms (the suite's median 4 ms), `tomato run hello.tom` 1.15 s at load 33. `t_release_pkg` (`dev/pkg.tom`, `dev/dmg.tom` with the new install, unsigned) passes. The exchange swap on APFS: one step, for files and for folders (see the next row). |
| Run the os_exchange test on a Mac volume that is not APFS | **Done on three disk images made for it** (`hdiutil create -fs HFS+|MS-DOS|ExFAT` in `/tmp`, mounted with `-mountpoint` there and detached after; no real volume of Davis's other than APFS exists). HFS+: `renamex_np` gives `ENOTSUP`, the three renames run, the test's output is the expected one. ExFAT: the same, but macOS writes `._NAME` AppleDouble files there, so `os.listdir` (correctly) lists them and the test's expected output differs. **FAT (`msdos`): data loss**, blocker 1. |
| Check the repl on a Mac | **Done, works.** The four pty scripts (`repl_echo`, `repl_history`, `repl_interrupt`, `repl_progress`) pass; the session is native (no WebAssembly note): a file written and read back, `os.getenv('HOME')`, `os.listdir('/tmp')`, `sys.run(['echo', ...])`, a progress bar; Ctrl-C during `await sleep(60)` and during `sys.run(['sleep', '77'])` returns to the prompt in a few ms with the session's variables kept, and the child `sleep` is gone; a piece costs about 0.5 s. With no clang on `PATH` the session runs in jsc with the one-line note, and `sys.run` gives "run is not available in the browser playground" (polish: it is not a browser). |
| Check the shell-to-Tomato plan's open Mac points | **Two of three done.** `renamex_np` with `RENAME_SWAP` swaps two folders (and a folder with a file) in one step on APFS: `os.exchange` returns `True` and the test's reader in another process never saw a name missing in 3,000 reads. `pkgbuild` accepts the compiled `pkg_scripts` program as the package's scripts (`t_release_pkg`); whether `installer` runs them needs a real install as root and was not tried. The first-run cost of a freshly installed *signed* binary was not measured (nothing may be signed here); a freshly built ad-hoc-signed binary costs 0.18 to 0.29 s on its first start and 0.00 s after (three copies, three new programs), against the plan's "0.7 s or more". |
| bash 3.2 portability of the remaining shell scripts | **Done.** On `3b7ceefe` all 30 `.sh` files parse with `/bin/bash -n` and `/bin/sh -n` (bash 3.2.57), `tests/shell_portability.sh` says `ok`, and no bash-4 construct is used (`declare -A`, `${x,,}`, `mapfile`, `|&`, `coproc`, `[[ -v`, ...); `tests/run.sh` ran both tiers under `/bin/sh`. Since `c78ddb1c` `tests/run.sh` is the only one left. |

## Not counted

- Reported by an auditor and not reproduced by the lead, so left out: `kill -TERM` to the `tomato` pid during a long clang run waiting
  for clang's `cc1` child (17 to 78 s on Linux; on the Mac `tomato build --jobs 4` of `tomato.ll` stopped in 4 s), and clang's
  `program-XXXXXX.o` left in `TMPDIR` by a group signal during the link (the lead's three tries left the cache's `.tmp-*` file of item
  26 instead).
- `os.listdir` lists macOS's `._NAME` AppleDouble files on ExFAT and FAT volumes, as Python does; only the expected output of
  `tests/programs/os_exchange.tom` assumes there are none.
- The cached runtime object vanishing between the check and the link (the lead deleted the cache while a run was going) is a raw `ld`
  error; nothing but a person does that.
- Two Mac builds of the same program with different `-o` names differ in 48 bytes: the ad-hoc code signature names the file. The
  suite's reproduction check uses one name and passes.
- `\u` escapes in text literals (`" "` is E315) predate the fourth audit; `@test` on an `async def` is E520 "not supported yet";
  `# allow: unstable` silences only its own line, as `docs/provisional.md` says; the repl and `tomato test` (without `-v`) show no
  warnings, as `docs/errors.md` says; the wasm harness has no real clock or sleep, as the repl's note says.
- Everything the fourth audit and `TODO.md` already carry (the repl's O2 replay; the real `dev/release.tom --dry-run` with signing,
  which is Davis's).

## What held up

- **The one binary.** The one clang command gives a working `tomato` on both systems (31 s Linux, 18 s Mac, identical bytes to the
  lead's build on Linux); `./tomato install` lays out only the program, `examples/`, `VERSION` and `wasm/` (17 MB), and with the checkout
  moved away `init`, `run`, `test`, `build` (debug and release) and the repl all work from the embedded std and runtime. `tomatoc` by
  `argv[0]` compiles. `tomato version` 4 ms (Mac, median), 19 ms (Linux, quiet). `tomato build compiler/bootstrap/tomato.ll --jobs 8`
  6 s on the Mac.
- **Install, update, rollback.** Install twice, spaces in paths, a foreign `tomato` kept as `tomato.old`, unwritable folders and stale
  `.native.new.*` folders: all clean. Update against fixtures on both systems: no-op updates, `--minor`/`--pre`, bad checksums, `http`,
  truncated and garbage archives refused with the old install untouched; five kinds of broken new program refused by the smoke test;
  `--rollback` both ways; the documented `mv` recovery works; INT, TERM and HUP during the download, the smoke test and the swap always
  left a whole old or a whole new install, statuses 130/143/129 and nothing in `TMPDIR`; an update while 30 runs were going disturbed none.
- **Doctor and the first run** on both systems: no clang (`xcode-select --install`, `sudo apt install clang`), a clang that cannot
  link, no LTO (`--mode release` still links), unwritable cache and install folders: the right line each time, nothing half-written in the
  cache, and a good clang works straight after.
- **Signals to the process group** (Ctrl-C, a closed terminal for `run`): `run`, `build`, `build --jobs`, `compile`, `test`, `run --mode
  release` and the runner end with 130, 143, 129 and leave no `tomato-*` folder and no process (36 trials on Linux, 6 on the Mac); the
  cache's write-then-rename never left a half-written `rt-*` object; ten first runs at once on an empty cache all worked.
- **std stage 1.** 100 MB `sha256_file` in 0.38 s (Linux) with the right sum; gzip of 15 MB at level 6 in 0.74 s, readable by `gzip`;
  tar written by std read by GNU `tar` (long names, links, sparse, empty folders, unicode) and GNU, pax, ustar, oldgnu and v7 archives
  read by std; 15 hostile archives refused with nothing written outside; 1,500 fuzzed archives and the process functions under ASan
  with no report; `sys.run` (5 MB on both streams, 2 MB in, timeouts, killed children, `check`), 200 concurrent `spawn`s with no zombie,
  `tee`, `rmtree` never following a link, `walk` with loops; `exchange` 20,000 swaps with a reader and never a missing name (Linux), one
  step on APFS; D149a (`timeout=5`) everywhere it should.
- **The fourth audit's fixes** hold: items 2 to 7, 9 to 16 and 18 to 23 and polish P1, P4 to P6 and P13 to P21 (25 variants of item 2,
  printing interface values in all four builds, catch scoping, private `bytearray` internals, a full stdout giving E382 and status 1,
  `toml.dumps` refusals, narrowing on `and`/`or`/`not`/`elif`, `bytes` as `Sized`, in-place `+=`, the user's line first in std errors,
  carets on catch clauses and arguments, usage lines for entry inputs, E157 placement, `*files: tuple[File]`).
- **Programs.** Eight real programs (text, JSON+TOML over `value`, a binary format, classes and interfaces, errors and bare `raise`
  across `await`, async with tasks and cancellation, a calculator, a multi-entry CLI) give the same output in debug, release, ASan and
  wasm; every guide program matches its comments natively and in wasm; `docs/testing.md`'s rules and 24 assertion messages match.
- **Registry and seeds.** Every form of `seed add`, the well-known check, `--from-owner`/`--index-only`, MVS with its E683 naming who
  asked, key rotations and `--accept-owner-change`, yanks of each kind, `search`/`info`, `request-handle`/`maintain handle` (checked by
  `ssh-keygen`), `verify` catching tampered copies, `vendor`, the lone program's `PROGRAM.tom.lock`, path and git seeds and foreign
  symbols: nothing tampered got through, and no lock was ever wrong. Fourth-audit P1 is fixed.
- **The repl** on both systems: native sessions with real files, environment, processes and progress bars; Ctrl-C stops a piece
  (endless loop, `sleep`, a child process, which is killed) and keeps the session; the four pty scripts pass on the Mac.
- **The Mac.** The stage-1 programs in all builds; the fixture update; the package and disk image (`t_release_pkg`, unsigned);
  `renamex_np` swapping folders; the shell scripts under bash 3.2.

## Verification

- Every finding above was reproduced by the lead: the blockers and the should-fix items on `4fa3d368` (Linux, a fresh build and
  install in an empty `HOME`) and the Mac ones on the Mac; most polish rows on `3b7ceefe` or `4fa3d368` (the two merged commits did not
  touch those files); P5, P6, P12, P13, P24, P27, P30 and P35 are taken from the auditors' runs and were not re-run by the lead. What an auditor reported and the lead could not reproduce is under "Not counted". The macOS suite failures were
  checked again on `f5e4b753` (fixed, above).
- The full suite (`tomato run dev/test.tom main --times`, with a `tomato` built by the one clang command from this branch and node and
  expect on `PATH`) was run once at the end on this branch (`f5e4b753` plus this document and `TODO.md`): 3,182 passed, 0 failed, in
  1,140 s at load 83 to 111, with nothing left in its `TMPDIR`. The Mac's fast tier on `f5e4b753`: 2,554 passed, 0 failed.
