# Sixth pre-1.0 audit

Date 2026-11-29. The fresh-user baseline was local `main` at `82cce51d2`, after the shell-to-Tomato rewrite and the fifth audit's source fixes. The bar is “polished and good”. See the [fifth audit](fifth-audit.md) for its findings and [TODO.md](../TODO.md) for the open work.

## Blocker

### B1. The checked-in bootstrap shipped the pre-fix CLI

From a clean export, run the one clang command from the [bootstrap README](../compiler/bootstrap/README.md), adding `-ldl` on Linux, and run `./tomato install` with a new `HOME`. Run these commands through the installed link in a folder outside the export:

```sh
tomato run --help
tomato repl --bogus </dev/null
tomato --color=never version
```

On the baseline, the first command failed with status 1 and “unknown option”, the second printed “cannot read --bogus” and returned 0, and the last failed with status 2. The same build also printed the staging path in the install's doctor report. Those are fifth-audit findings already fixed in source. The fresh binary still exhibited them because `compiler/bootstrap/tomato.ll` was stale. The compiler could compile its current source, so tests using a compiler built from source could exercise the corrected CLI while the downloaded IR still shipped the old one.

**Fixed.** Regenerated the bootstrap through `dev/refresh.tom` and the website artifacts through `dev/wasm.tom` with WASI SDK 24. The suite's fixed-point check compares the regenerated compiler's output with the checked-in file. The CLI contract checks the source behavior through an installed binary. An isolated install marked its bundled WASM current, and a failing clang then took the REPL down the WASM fallback. That session printed `3` and `None` for arithmetic and the unavailable native environment.

### B2. An install could replace its own executable with a symlink loop

In a bootstrapped checkout with working clang:

```sh
scratch=$(mktemp -d)
TOMATO_HOME="$scratch/store" TOMATO_BIN="$scratch/store/native/bin" ./tomato install
"$scratch/store/native/bin/tomato" version
```

The baseline printed that it had installed and linked Tomato, but its own executable had moved to `tomato.old`. The new symlink pointed to itself and could not run. The destination directory already holds the right binary in this layout.

**Fixed.** The installer recognizes its own executable directory, including an existing alias to it, and uses the binary there directly. The first install into that layout no longer creates a dummy previous installation. The installed-path regression in `dev/tests_build.tom` checks that the executable is a file, runs, and leaves no `previous` folder on the first install.

## Fix

### F1. Fast submissions to the browser REPL read stale session state

Open the local website's `play.html`, choose Repl, and enter `x = 1`, `y = x + 1`, and `y` without waiting for compilation between lines. Submitting those three lines in one event-loop turn with the form's `requestSubmit()` also reproduces it. Chromium showed two E227 errors and `:program` showed only `x = 1`.

**Fixed.** Completed pieces and commands enter the same queue. Each piece sees the session committed by the previous one, including any answer to `input()`. The site test submits dependent assignments, a block, an expression, and a reset through the form without waiting between lines. Real Chromium displayed `2` for the same three-line repro.

### F2. A worker script load failure stranded the browser Run button

In the browser, block the first request for `wasm/worker.js`, click “Compile and run”, then let subsequent requests through and click it again. Chromium first showed “the toolchain failed to load: undefined”. The retry stayed at “Running…” and left a console error reading `Cannot read properties of null (reading 'terminate')`.

**Fixed.** A failed or timed-out worker is discarded, its timers are cleared, and its pending calls are settled. The next operation starts a new worker. The JS regression drives the error, retry, and two pending operations through a watchdog timeout. The real browser retry printed `hello 42` with no page error.

### F3. Testing and seed documentation gave obsolete status or error text

- `tomato test --bogus` is a usage error with status 2 in the corrected CLI. The testing guide listed status 1.
- Save the three lines `@main`, `def main():`, and `    assert False, "from audit"` as `fail.tom` and run `tomato test --mode release fail.tom`. It reports `error[E519]: AssertionError: from audit (line 3)`. Two sentences in the old guide gave different formats for this result.
- `tomato seed --bogus` is a usage error with status 2 in the corrected CLI. The registry guide said every seed error had status 1. A failure to resolve a seed name still has status 1.

**Fixed.** Updated [testing.md](testing.md) and [registry.md](registry.md). The installed CLI contract already exercises unknown options and the suite checks release-mode reporting.

### F4. The binary guide used a literal that Tomato cannot read

Put `buf = bytearray(b'abcd0')` and `buf.append(0x1f)` in a `main` function and run it. The second line gives E154. Changing it to `buf.append(31)` produces the byte `1f`, as verified with `bytes(buf).hex()`. This is a documentation correction for the language behavior discussed in fifth-audit P10. The specification also still named `list[int]` as the type for `utf8.encode` and `decode`, although a round trip through `utf8.decode(utf8.encode('é'))` uses `bytes`.

**Fixed.** Updated the [binary helpers](binary-helpers.md) example and the [specification](specification.md) summary, including its web copy.

### F5. Two suite checks depended on the temporary folder being outside the checkout

Use a `TMPDIR` inside the checkout and run `tomato run dev/test.tom main --only cli_build_tables,cli_seeds`. The build check expected an absolute path even though the output was below the command's working directory and the CLI correctly printed a relative path. The seed check hashed the whole checkout. It found the runner's own temporary symlink and failed with E576. I used this temporary layout for the full run so the WebAssembly build could rename its generated files on the same filesystem.

**Fixed.** The build check uses its fixture's parent as the working directory, so the expected path is always `bproj/out/app`. The seed check hashes a known fixture in its own working directory and compares with the fixture's independently computed hash.

## Polish

### P1. Does the browser REPL need the same `:program` output as the terminal?

This is the browser remainder of [fourth-audit P24](fourth-audit.md#polish). Enter `x = 1`, `x + 1`, and `:program`. The website shows `_core_print(x + 1)`, an internal call inserted to echo bare expressions. The native REPL shows an ordinary `print` in a runnable program. Decide whether the website should follow that presentation or show the input as typed. Recorded in TODO.md as a parity question.

### P2. Should the terminal REPL fail when a startup file cannot be read?

Run `tomato repl does-not-exist.tom </dev/null` from a fresh project. It prints “cannot read does-not-exist.tom” and exits 0. Keeping an interactive session open is useful after a startup error. Decide whether an invocation with redirected stdin should instead return a nonzero status when a file named on the command line failed. Recorded in TODO.md as a design question.

## What was exercised

- **Fresh installation.** Exported the baseline to an empty folder and built with clang 21.1.8 on Linux x86-64. The one command took 3 min 47 s on this host. Installed under a scratch `HOME`, moved the export out of the way, and ran the installed command and `tomatoc` using embedded std. Doctor verified compile, link, LTO and libcurl. Checked zero-argument quick-start commands, a lone file, a project, a native binary, missing files, bad flags, raw words after an entry, a missing temporary directory, and an empty LLVM IR file.
- **CLI and fifth-audit checks.** Ran command help and error paths for `run`, `build`, `test`, `seed`, `install`, `update`, `doctor` and `repl`. Used local `file://` update metadata for the same-version and invalid-version paths and tried rollback with an empty history. Locked and verified a local path seed offline. Exercised REPL save/reset/load, missing arguments, piped input, and the installed `tomatoc` entry point. The regenerated candidate repaired a damaged runtime cache, returned 143 when TERM went only to the CLI PID, and flushed stdout for INT, TERM and HUP to a file and to a pipe. Rechecked the fifth-audit compiler cases for unassigned bools, iterable conversions, union subclass narrowing, reserved aliases, bad defaults and tuple identity.
- **Diagnostics and std.** Checked missing colons, top-level statements, unused locals and misspelled names, assigning an int to str, a misspelled imported call and a missing `await`. Exercised CSV with a non-ASCII delimiter, blank rows and duplicate headers, JSON and MessagePack round trips with NUL and a supplementary code point, TOML leap dates and an out-of-range integer, concatenated and size-limited gzip, signed 64-bit binary boundaries, a negative Unix fractional second, a NUL in a path, file hashes, and a short struct read that leaves its cursor in place.
- **Docs and website.** Ran the README quick start, the guide's 22 program blocks, the runnable website menu examples, the testing guide's file and decorator examples, and the path seed example from the manifest guide. The guide's HTTP example needed an entry marker and used a local GET/POST fixture. Its Errors example intentionally exits with E03. Used headless Chromium with the repository's Web Worker and WebAssembly files to check Run, REPL expressions, auto-indent and blocks, language errors, reset, program display, prompts and worker recovery. Local fixtures covered the HTTP and update behavior without contacting a release or registry host.

## Mac items

- With a scratch `HOME`, repeat the one-command build and install on arm64 macOS, including `TOMATO_BIN="$TOMATO_HOME/native/bin"`. Check that the first install runs, doctor uses the dyld libcurl, and the missing Command Line Tools path explains how to install them.
- Use throwaway APFS and FAT images to repeat the fifth-audit exchange check. On FAT both original files must survive and change names. Package install, signed first launch and the remaining interactive signal checks are already tracked in [TODO.md](../TODO.md).

## Verification

One full Linux run of `tomato run dev/test.tom main -j 12` used clang 21, LTO, AddressSanitizer with leak detection, Node 22, Expect, and WASI SDK 24. It reported 3,261 passes and 27 failures. The 25 benchmark failures all came from the unconfigured Rust toolchain. The other two were the test-fixture failures in F5. The bootstrap fixed point, the compiler self-build, WASM byte-for-byte regeneration, the installer regression, browser REPL, and native WASM fallback all passed in that run.

Main advanced to `e58882287` during the full run. That commit ports the test plan to Tomato and leaves compiler, runtime, and standard-library sources unchanged. After the full run, the worktree took that update. The targeted run used a scratch copy of the port with the audit's test inputs and generated artifacts, which matched the synced worktree byte for byte. With `TMPDIR` inside that checkout, `./runner -j 8 --only cli_repl_host,wasm_play_repl,cli_build_tables,cli_seeds` reported 111 passes and 0 failures. Both corrected F5 fixtures, the browser REPL regression, and both native REPL WASM fallback checks passed.
