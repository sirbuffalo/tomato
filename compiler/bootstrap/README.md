# Bootstrap

`tomatoc.ll` is the LLVM IR of the `tomato` command, which is a program written in Tomato: the command line and the compiler in one
(`compiler/src/tomato.tom`, docs/shell-to-tomato-plan.md, "one IR"), as written by itself (stage 2, see `tests/run.sh`). It lets a
machine with only clang build a working `tomato` (no other tools):

    clang -O1 -Wno-override-module -o tomato compiler/bootstrap/tomatoc.ll runtime/tomato_rt.c -pthread -lm   # add -ldl on Linux

Run from the root of a checkout, that `./tomato` finds `std/` and `runtime/` beside it. Started under the name `tomatoc` (a link,
`ln -s tomato tomatoc`) the same program is the compiler command: `tomatoc FILE ENTRY STD` prints the IR of FILE. (The file keeps its old
name until stage 6 of the plan renames it `tomato.ll`.)

`./tomato install` (from the root of the checkout, with the program just built) installs the `tomato` command: it copies the program and the folders into `~/.tomato/native`, starts it to check it, and links `~/.local/bin/tomato`. After you change anything in `compiler/src/` or the runtime, refresh
the file with `compiler/bootstrap/refresh.sh`; a test fails while the file is out of date.

`refresh.sh` and the test suite compile the IR in eight parallel parts with
`build-object.sh`. `split.awk` retains one shared definition of every global and
distributes complete functions; the canonical IR remains unchanged for fixed-point
checks and WebAssembly. The helper requires clang, awk and the platform linker.

Checked on macOS 27 arm64 (BWK awk 20200816, Apple clang 21 and ld) on 2026-11-25 at load about 9: `build-object.sh` takes the
split path, not the fallback, and takes about 3.9 s against 6.6-7.1 s for one `clang -O1` on the whole IR; the full tier
passed 990 and failed 2: the fixed point holds and the examples and benchmarks pass (hello-world included, as the
first program test), and the two failures, neither from the split build, are `os_files` (assumes a case-sensitive
filesystem) and a wasm `--entry=test` check that sees jsc's stderr `Could not open file` note. On 2026-11-27 (load about 8) the one
clang command for the whole `tomato` program took 13 s on the same kind of Mac.
