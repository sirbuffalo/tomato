# Bootstrap

`tomato.ll` is the LLVM IR of the `tomato` command, which is a program written in Tomato: the command line and the compiler in one
(`compiler/src/tomato.tom`, docs/shell-to-tomato-plan.md, "one IR"), as written by itself. It lets any machine with clang build a working
`tomato`, with no other tool (no shell, no awk, no make). From the root of a checkout:

    clang -O1 -Wno-override-module -o tomato compiler/bootstrap/tomato.ll runtime/tomato_rt.c -pthread -lm   # add -ldl on Linux

That is the whole bootstrap: one command, about 30 s to a minute (it compiles 35 MB of IR in one process). It is how a machine that has no
prebuilt `tomato` for it gets one: any system with clang and a POSIX C library builds it this way (Windows is not a 1.0 target).
Then `./tomato install` installs the `tomato` command (it copies the program and `examples/` into `~/.tomato/native`, starts it to check
it, and links `~/.local/bin/tomato`); run from the root of the checkout, `./tomato` also works as it is, with `std/` and `runtime/` beside it.
Started under the name `tomatoc` (a link, `ln -s tomato tomatoc`) the same program is the compiler command: `tomatoc FILE [ENTRY [STD]]` prints
the IR of FILE (ENTRY is `main` by default, and STD, the standard library's folder, is the one beside the program or, for an installed one, its embedded copy; a STD you give may be written with or without a closing slash).

Once a `tomato` exists, it builds itself faster from the same IR or from the source, in parallel parts:

    tomato build compiler/bootstrap/tomato.ll --jobs 8 -o tomato                    # the IR, in 8 parts at once (about 7 s)
    tomato build compiler/src/tomato.tom --entry main --jobs 8 -o tomato           # the source (the compile is most of the 30 s)

`--jobs N` cuts the IR into N modules (`compiler/src/cli_parts.tom`: each function in one part, declared in the others; each global defined
in the first part, declared in the others) that clang compiles at once, then links them; the IR itself is not changed. A program built from
its source by a `tomato` that was built from its source is the same file, byte for byte (the suite checks it, `t_cli_reproduces`).

After a change to anything in `compiler/src/`, `std/` or the runtime, refresh the file (the suite fails while it is out of date):

    tomato run dev/refresh.tom main

It builds a `tomato` from the checked-in IR, compiles the sources with it, and repeats with the new IR until two in a row agree (the
fixed point); that IR is written here. It needs a `tomato` to run it and builds with that one in parts (with the one clang command when the
one it has cannot), so its result does not depend on which `tomato` runs it. The site's WebAssembly files are made from this IR too
(`tomato run dev/wasm.tom main build`, with the WASI SDK).

Measured: the one command took 30 s on Linux x86-64 (clang 21, load about 10, 2026-11-28) and 13 s on an arm64 Mac (2026-11-27, load about
8); `tomato build compiler/bootstrap/tomato.ll --jobs 8` took 6.5 s on the same Linux machine.
