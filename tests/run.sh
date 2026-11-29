#!/bin/sh
# The bridge of the test suite (dev/test.tom, stage 4 of docs/shell-to-tomato-plan.md): it registers the tests and runs, one process each, the ones dev/test.tom has not ported yet. It is no longer run alone (it says so and stops); what follows describes the suite it was.
#   1. builds the compiler from compiler/bootstrap/tomato.ll and checks that it reproduces itself and that the
#      checked-in IR is current (the fixed point)
#   2. compiles and runs every example with the expected output in tests/expected
#   3. checks the command line (tomato run/build/compile/repl/update/version/help), and the CLI contract (tests/cli_contract: a black-box
#      suite of the command, written to pass any `tomato`, the script today and a Tomato program later)
#
# Tiers: with no flag the whole suite runs (what CI and a release use). --fast (or TOMATO_TEST_FAST=1) runs a representative
# subset for a developer's edit-and-test loop and for an agent's check before a merge: the same checks on every kind of program,
# but fewer programs of the kinds that have many (the AddressSanitizer builds, the WebAssembly runs, the release-mode runs, the
# benchmark comparison). It prints, at the end, exactly which tests it skipped; tests/README.md describes both tiers.
#
# --times (or TOMATO_TEST_TIMES=1) adds, after the summary, the 20 slowest tests and the time per section; nothing else changes.
#
# The tests run in parallel: -j N (or TOMATO_TEST_JOBS=N) is the number of tests running at once. The default is half the cores
# (at most 64), less when the machine is already busy (about half of its idle cores, at least 4), so that a shared machine is not
# starved; -j 1 runs the tests one after the other, printing each as it goes. Whatever N is, the output is the same and in the
# same order (a test's lines are printed when it is done, but never before the tests that come before it), and so are the final
# count and the exit status: the tests are started longest first, and printed in their place.
#
# The WebAssembly checks run each program with a 30 s limit instead of the website's 5 s (TOMATO_WASM_TIMEOUT_MS, when you have
# not set it), because a busy machine (or a hosted CI runner) is slow, and the programs run in an interpreter. A run that the
# limit stopped (and only that: never a wrong answer) is run again, with three times the limit, up to three times. Real jsc has no
# environment, so the limit is passed to native/tomato-jsc.js as an argument (--timeout-ms=N).
#
# How it works: every test is a function (t_NAME) that runs in a job of its own with its own temp folder ($work), so tests
# never share a file. The few things that are shared (the compiler built in step 1, the installed `tomato` command and the
# compiled C runtime, from the cache that `tomato run` also uses: rtcache_get) are made once, before the tests that need
# them, and only read afterwards. Tests that must not overlap with anything (the macOS package and disk image, the rebuild of
# site/wasm) are run on their own, last (last).
self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$0")/.." || exit 1
root="$(pwd)"
jobs="${TOMATO_TEST_JOBS:-}"
case "${TOMATO_TEST_TIMES:-}" in ''|0) times="" ;; *) times=1 ;; esac
case "${TOMATO_TEST_FAST:-}" in ''|0) fast="" ;; *) fast=1 ;; esac
while [ $# -gt 0 ]; do
  case "$1" in
    -j) [ $# -ge 2 ] || { echo "tests/run.sh: -j needs a number" >&2; exit 2; }; jobs="$2"; shift 2 ;;
    -j*) jobs="${1#-j}"; shift ;;
    --times) times=1; shift ;;
    --fast) fast=1; shift ;;
    --full) fast=""; shift ;;
    -h|--help) awk 'NR > 1 { if (!/^#/) exit; sub(/^# ?/, ""); print }' "$self"; exit 0 ;;
    *) echo "usage: tests/run.sh [-j N] [--fast] [--times]   (or TOMATO_TEST_JOBS=N, TOMATO_TEST_FAST=1, TOMATO_TEST_TIMES=1)" >&2; exit 2 ;;
  esac
done
cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null)"   # getconf works on macOS and Linux
case "$cores" in ''|*[!0-9]*) cores=4 ;; esac
if [ -z "$jobs" ]; then
  jobs=$((cores / 2)); [ "$jobs" -gt 64 ] && jobs=64
  # the load average (the whole number): /proc on Linux, sysctl on macOS, else uptime
  load="$(awk '{ print int($1) }' /proc/loadavg 2>/dev/null)"
  [ -n "$load" ] || load="$(sysctl -n vm.loadavg 2>/dev/null | awk '{ print int($2) }')"
  [ -n "$load" ] || load="$(uptime 2>/dev/null | sed 's/.*load averages*: //' | awk '{ print int($1) }')"
  case "$load" in ''|*[!0-9]*) ;; *)   # a busy machine: about half of what is idle, but at least 4
    free=$(((cores - load) / 2)); [ "$free" -lt 4 ] && free=4; [ "$jobs" -gt "$free" ] && jobs=$free ;;
  esac
fi
case "$jobs" in ''|*[!0-9]*) echo "tests/run.sh: the number of jobs must be a number, not '$jobs'" >&2; exit 2 ;; esac
[ "$jobs" -ge 1 ] || jobs=1

# The WebAssembly runner stops a program after 5 s, which a loaded machine or a hosted CI runner can exceed (and the big
# programs run slowly in the interpreter): give it more room. tests/run.sh passes this to native/tomato-jsc.js as
# --timeout-ms (jsc, the macOS shell, has no environment to read it from); set TOMATO_WASM_TIMEOUT_MS yourself to change it.
case "${TOMATO_WASM_TIMEOUT_MS:-}" in ''|*[!0-9]*|0) TOMATO_WASM_TIMEOUT_MS=30000 ;; esac
export TOMATO_WASM_TIMEOUT_MS
t_start="$(date +%s)"
# dev/test.tom (the runner in Tomato, docs/shell-to-tomato-plan.md stage 4) runs the tests of this script that it has not ported yet, one
# process each, with TOMATO_TEST_BRIDGE=plan (print the registered tests, one line each), prep (make the runtime objects) or job (run test
# TOMATO_TEST_JOB, whose registered arguments are TOMATO_TEST_CMD) and the folder it shares with them in TOMATO_TEST_SHARED. A normal run
# of this script sets none of them.
bridge="${TOMATO_TEST_BRIDGE:-}"
# Run alone, it is no longer the suite: dev/test.tom is (stage 6 of the plan: the workflows run it, and the tests it has ported, such as the
# bootstrap's, are only there).
[ -n "$bridge" ] || { echo "tests/run.sh: the suite is dev/test.tom now: tomato run dev/test.tom main [-j N] [--fast] [--times] (this file is its bridge for the tests not ported yet)" >&2; exit 2; }
if [ -n "$bridge" ]; then work="${TOMATO_TEST_SHARED:?TOMATO_TEST_BRIDGE needs TOMATO_TEST_SHARED}"; shared="$work"; else work="$(cd "$(mktemp -d)" && pwd -P)"; shared="$work"; fi
sha256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$@"; else sha256sum "$@"; fi; }   # macOS has shasum, some Linux systems only sha256sum

# ---- the job pool -------------------------------------------------------------------------------------------------------
# A test is first registered (spawn, section, last: in the order of the output, which gives it its number), and all of them are
# run at the end, by run_all, in the order that is best for the wall time: the ones that take long first. $shared holds, per
# job N: out.N (its output), rc.N (its status) and done.N (it is finished), and the files passed and failed (one line per test).
# Inside a job, $work is that job's own folder (removed when the job ends); $shared is still the common one.
n=0; next=1; running=""; nrun=0
free_ids=""; long_ids=""; first_ids=""; rest_ids=""; cli_ids=""; early_ids=""; gate_id=""; skipped=""
section_name=""
nap() { sleep 0.05 2>/dev/null || sleep 1; }
kill_tree() { for c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$c"; done; kill "$1" 2>/dev/null; }
cleanup() { # when interrupted: stop the jobs, and everything they started, that are still going; then remove the temp folder
  for p in $(pgrep -P $$ 2>/dev/null); do kill_tree "$p"; done
  [ -n "$bridge" ] && [ "$work" = "$shared" ] || rm -rf "$work"   # (a bridged job removes its own folder, never the runner's shared one)
}
trap cleanup EXIT; trap 'exit 130' INT TERM
ok() { echo x >> "$shared/passed"; echo "ok   $1"; }
bad() { echo x >> "$shared/failed"; echo "FAIL $1"; [ -n "$2" ] && echo "$2" | sed 's/^/     /'; }
check() { # name, expected, actual
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected: $2
got:      $3"; fi
}
if [ -n "$times" ]; then   # milliseconds: perl is on macOS and Linux; without it the timings are whole seconds
  if command -v perl >/dev/null 2>&1; then ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'; }; else ms() { echo $(($(date +%s) * 1000)); }; fi
fi
cpu_ms() { # sets $tm_cpu to the CPU time (user and system, in milliseconds) of what this job has run so far: it does not depend on how busy the machine is
  times > "$work/.times"   # (not in $(...): that would be another process, with no children yet)
  tm_cpu="$(sed -n 2p "$work/.times" | awk '{ t = 0; for (i = 1; i <= 2; i++) { split($i, a, "m"); sub(/s$/, "", a[2]); t += a[1] * 60 + a[2] } printf "%d", t * 1000 }')"
}
await_file() { # waits (up to 10 minutes) for a file another job writes; fails when it never comes
  i=0; until [ -f "$1" ]; do nap; i=$((i + 1)); [ "$i" -gt 12000 ] && return 1; done; return 0
}
await_object() { # waits for the bootstrap object t_compiler_build makes; fails at once when that build has failed
  i=0; until [ -f "$shared/c0.o.done" ]; do [ -f "$shared/c0.o.failed" ] && return 1; nap; i=$((i + 1)); [ "$i" -gt 12000 ] && return 1; done; return 0
}
job_run() { # id, function and arguments: runs it in a folder of its own
  id="$1"; shift; work="$shared/j$id"; mkdir -p "$work"; eval "section_name=\$sec_$id"
  case "$1" in   # (the ones that do not link a program with the runtime do not wait for it)
    t_install|t_compiler_build|t_cli_update|t_cli_update_versions|t_atomic_install|t_atomic_update|t_update_swap|t_cli_doctor|t_cli_embedded|t_cli_toolchain_logic|t_release_versions|t_release_resume|t_release_build|t_pkg_scripts|t_generated_tables|t_wasm_*|t_error_templates|t_error_raises|t_errors_append_only|t_sys_version|t_builtin_folder|t_docs_in_sync|t_versions|t_highlighter_lists|t_std_public_fields|t_shell_portability) ;;
    *) await_file "$shared/rt_o.path"; rt_o="$(cat "$shared/rt_o.path")" ;;
  esac
  if [ -n "$times" ]; then
    tm_start="$(ms)"; tm_label="${1#t_} $2"; "$@"; rc=$?   # (names the tests do not use)
    cpu_ms; printf '%s\t%s\t%s\t%s\n' "$(($(ms) - tm_start))" "$section_name" "$tm_label" "$tm_cpu" >> "$shared/times"
  else "$@"; rc=$?; fi
  rm -rf "$work"; return $rc
}
shquote() { # TEXT: sets $shq to TEXT between single quotes, so that eval gives it back unchanged (no process is started)
  shq_rest="$1"; shq_out=""
  while :; do
    case "$shq_rest" in
      *"'"*) shq_out="$shq_out${shq_rest%%"'"*}'\\''"; shq_rest="${shq_rest#*"'"}" ;;
      *) break ;;
    esac
  done
  shq="'$shq_out$shq_rest'"
}
register() { # KIND PLACE ARGS...: a test (function and arguments) takes the next number in the output
  kind="$1"; place="$2"; shift 2
  n=$((n + 1)); line=""
  for a in "$@"; do shquote "$a"; line="$line $shq"; done
  eval "cmd_$n=\$line; sec_$n=\$section_name; kind_$n=$kind"
  case "$place" in
    free) free_ids="$free_ids $n" ;;       # needs nothing the compiler build makes: started with it
    long) long_ids="$long_ids $n" ;;       # the longest: started before the others
    first) first_ids="$first_ids $n" ;;    # long: started before the rest
    early) early_ids="$early_ids $n" ;;    # needed by others: started at once
    gate) gate_id="$n" ;;                  # every test but the early ones waits for it
    cli) cli_ids="$cli_ids $n" ;;          # needs the installed `tomato`: started when the install is done
    *) rest_ids="$rest_ids $n" ;;
  esac
}
spawn() { register t rest "$@"; }              # NAME ARGS: a test; it is run when there is a free job
spawn_first() { register t first "$@"; }       # the same, for a test that takes long: it is started first
spawn_free() { register t free "$@"; }         # the same, for a test that does not use the compiler built above (it runs while that is built)
spawn_cli() { register t cli "$@"; }           # the same, for a test that uses the installed `tomato`
last() { register l rest "$@"; }               # a test that must be run alone, after every other test (its output still comes in its place)
section() { # prints a heading in its place
  section_name="$1"; n=$((n + 1))
  eval "txt_$n=\$1; kind_$n=s; sec_$n=\$1"
}
skip() { # NAME: a test the fast tier does not run (listed at the end, under the short name of its section)
  skip_sec="${section_name#== }"; skip_sec="${skip_sec%% (*}"; skip_sec="${skip_sec%% ==*}"
  skipped="$skipped
  $skip_sec: $1"
}
if [ "$bridge" = job ]; then register() { :; }; section() { :; }; skip() { :; }; fi   # (a bridged job runs the one test it was given: it registers none)
bridge_plan() { # the registered tests, one line each: NUMBER, KIND (s heading, t test, l test that runs alone, last), PLACE, SECTION (the function and arguments are in the file cmd.NUMBER); then the skipped ones
  i=1
  while [ "$i" -le "$n" ]; do
    eval "k=\$kind_$i; s=\$sec_$i; c=\$cmd_$i"
    p=rest
    case " $free_ids " in *" $i "*) p=free ;; esac
    case " $long_ids " in *" $i "*) p=long ;; esac
    case " $first_ids " in *" $i "*) p=first ;; esac
    case " $early_ids " in *" $i "*) p=early ;; esac
    case " $cli_ids " in *" $i "*) p=cli ;; esac
    [ "$gate_id" = "$i" ] && p=gate
    [ "$k" = s ] || printf '%s' "$c" > "$shared/cmd.$i"   # (an argument can hold a newline: the line goes in a file of its own)
    printf '%s\t%s\t%s\t%s\n' "$i" "$k" "$p" "$s"
    i=$((i + 1))
  done
  printf '%s\n' "$skipped" | while IFS= read -r l; do [ -n "$l" ] && printf 'skip\t%s\n' "$l"; done
  return 0
}
bridge_job() { # TOMATO_TEST_JOB: the number; TOMATO_TEST_CMD: the function and its arguments, as register made them; TOMATO_TEST_SECTION: its heading (for --times)
  exec 2>&1
  eval "sec_$TOMATO_TEST_JOB=\$TOMATO_TEST_SECTION"
  ( eval "job_run $TOMATO_TEST_JOB $TOMATO_TEST_CMD" ) < /dev/null
}
sections_are_done() { # a heading needs no job: it is ready to be printed
  i=1
  while [ "$i" -le "$n" ]; do
    eval "k=\$kind_$i"
    if [ "$k" = s ]; then eval "printf '%s\\n' \"\$txt_$i\"" > "$shared/out.$i"; : > "$shared/done.$i"; fi
    i=$((i + 1))
  done
}
pump() { # prints the output of the finished jobs, in the order they were registered
  while [ -f "$shared/done.$next" ]; do cat "$shared/out.$next"; rm -f "$shared/out.$next"; next=$((next + 1)); done
}
reap() { # forgets the jobs that are finished; a job that is gone without finishing (killed) is a failure, not a hang
  r=""; nrun=0
  for j in $running; do
    rid="${j%%:*}"
    [ -f "$shared/done.$rid" ] && continue
    if ! kill -0 "${j#*:}" 2>/dev/null && [ ! -f "$shared/done.$rid" ]; then
      echo "FAIL job $rid died before it finished" >> "$shared/out.$rid"; echo x >> "$shared/failed"; echo 1 > "$shared/rc.$rid"; : > "$shared/done.$rid"; continue
    fi
    r="$r $j"; nrun=$((nrun + 1))
  done
  running="$r"
}
barrier() { while :; do reap; pump; [ "$nrun" -eq 0 ] && break; nap; done; pump; }
launch() { # ID: starts a test in a job of its own, as soon as there is a free slot
  id="$1"; eval "line=\$cmd_$id"
  while :; do reap; pump; [ "$nrun" -lt "$jobs" ] && break; nap; done
  ( ( eval "job_run $id $line" ) > "$shared/out.$id" 2>&1 < /dev/null; rc=$?   # the inner subshell: a test that calls exit still gets its done marker
    [ "$rc" -gt 128 ] && { echo "FAIL job died before it finished (status $rc)" >> "$shared/out.$id"; echo x >> "$shared/failed"; }   # killed by a signal
    echo "$rc" > "$shared/rc.$id"; : > "$shared/done.$id" ) &
  running="$running $id:$!"; nrun=$((nrun + 1))
}
run_inline() { # ID: run a test here, alone, printing straight to the output (-j 1; and the tests that must be alone, after the others)
  id="$1"; eval "line=\$cmd_$id"
  ( eval "job_run $id $line" ) < /dev/null; rc=$?
  [ "$rc" -gt 128 ] && { echo "FAIL job died before it finished (status $rc)"; echo x >> "$shared/failed"; }   # killed by a signal
  echo "$rc" > "$shared/rc.$id"; : > "$shared/out.$id"; : > "$shared/done.$id"; pump
  return "$rc"
}
pop() { # LIST: sets $pick to the first number in the list called LIST (empty when there is none) and takes it out of the list
  pop_name="$1"; eval "set -- \$$pop_name"
  pick="${1:-}"; [ $# -gt 0 ] && shift
  eval "$pop_name=\"\$*\""
}
cli_ready() { # has the install finished (a job that died has not reported: its tests then fail, instead of waiting for it)
  [ -f "$shared/install.rc" ] && return 0
  [ -f "$shared/done.$install_id" ] && { echo 1 > "$shared/install.rc"; return 0; }
  return 1
}
run_all() {
  sections_are_done
  if [ "$jobs" -le 1 ]; then   # one after the other, in the order of the output
    i=1
    while [ "$i" -le "$n" ]; do
      eval "k=\$kind_$i"
      case "$k" in s) ;; *) run_inline "$i" || { [ "$i" = "$gate_id" ] && { pump; exit 1; }; } ;; esac
      pump; i=$((i + 1))
    done
    return
  fi
  set -- $early_ids; install_id="$1"
  for id in $early_ids; do launch "$id"; done
  if [ -n "$gate_id" ]; then   # the compiler: nothing else that uses it can start before it; the tests that do not run beside it
    launch "$gate_id"
    while [ -n "$free_ids" ] && [ ! -f "$shared/done.$gate_id" ]; do pop free_ids; launch "$pick"; done
    while [ ! -f "$shared/done.$gate_id" ]; do reap; pump; nap; done
    [ "$(cat "$shared/rc.$gate_id")" = 0 ] || { barrier; exit 1; }
  fi
  set -- $free_ids $long_ids $first_ids $rest_ids; todo="$*"; deferred=""
  while :; do   # the tests that need the installed `tomato` first, as soon as it is there; then the long ones; then the others
    if [ -n "$cli_ids" ] && cli_ready; then pop cli_ids
    elif [ -n "$todo" ]; then pop todo
    elif [ -n "$cli_ids" ]; then reap; pump; nap; continue
    else break; fi
    eval "k=\$kind_$pick"
    if [ "$k" = l ]; then deferred="$deferred $pick"; else launch "$pick"; fi
  done
  barrier
  for id in $deferred; do run_inline "$id"; done
  pump
}

# the C runtime, compiled once (and kept, for the next run too, in the cache that `tomato run` uses: rtcache_get below): $rt_o
# for the plain link, $rt_asan with AddressSanitizer (empty when this clang cannot build it: the tests then say so). They are made
# in the background while the compiler is built; without a usable object the C file itself is linked, as it always was.
# rtcache_get FALLBACK_DIR EXT SOURCE FLAGS...: the path of the C file SOURCE compiled with FLAGS, from the runtime cache that `tomato run`
# keeps (compiler/src/cli_rtcache.tom: the same folder and the same key, so the objects made here are the ones the installed command
# links), compiled into it on a miss, or into FALLBACK_DIR when the cache cannot be used; fails when it cannot be compiled.
rtcache_dir() {
  if [ -n "${TOMATO_CACHE_DIR:-}" ]; then printf '%s\n' "$TOMATO_CACHE_DIR"
  elif [ "$(uname)" = Darwin ]; then printf '%s\n' "${HOME:-/nonexistent}/Library/Caches/tomato"
  else printf '%s\n' "${XDG_CACHE_HOME:-${HOME:-/nonexistent}/.cache}/tomato"; fi
}
rtcache_get() {
  rtc_fallback="$1"; rtc_ext="$2"; rtc_src="$3"; shift 3
  rtc_key="$({ printf 'tomato runtime cache 1\n%s\n' "$*"; clang --version 2>&1; cat "$rtc_src"; } | sha256 | cut -d' ' -f1)"
  [ -n "$rtc_key" ] || return 1
  rtc_name="rt-$(printf '%s' "$rtc_key" | cut -c1-32).$rtc_ext"; rtc_dir="$(rtcache_dir)"
  if [ "${TOMATO_CACHE:-}" != off ] && mkdir -p "$rtc_dir" 2>/dev/null; then
    if [ -s "$rtc_dir/$rtc_name" ]; then touch "$rtc_dir/$rtc_name" 2>/dev/null; printf '%s\n' "$rtc_dir/$rtc_name"; return 0; fi
    if rtc_tmp="$(mktemp "$rtc_dir/.tmp.XXXXXX" 2>/dev/null)"; then
      if clang "$@" -c -o "$rtc_tmp" "$rtc_src" 2>/dev/null && [ -s "$rtc_tmp" ] && chmod 644 "$rtc_tmp" && mv -f "$rtc_tmp" "$rtc_dir/$rtc_name" 2>/dev/null; then
        printf '%s\n' "$rtc_dir/$rtc_name"; return 0
      fi
      rm -f "$rtc_tmp"
    fi
  fi
  [ -n "$rtc_fallback" ] && [ -d "$rtc_fallback" ] || return 1
  clang "$@" -c -o "$rtc_fallback/$rtc_name" "$rtc_src" 2>/dev/null && [ -s "$rtc_fallback/$rtc_name" ] || return 1
  printf '%s\n' "$rtc_fallback/$rtc_name"
}
if [ -z "$bridge" ] || [ "$bridge" = prep ]; then
( p="$(rtcache_get "$shared" o "$root/runtime/tomato_rt.c" -O1 -pthread -w)" || p="$root/runtime/tomato_rt.c"; echo "$p" > "$shared/rt_o.tmp"; mv "$shared/rt_o.tmp" "$shared/rt_o.path" ) > /dev/null 2>&1 &
( p="$(rtcache_get "$shared" o "$root/runtime/tomato_rt.c" -O1 -pthread -w -g -fsanitize=address)" || p=""; echo "$p" > "$shared/rt_asan.tmp"; mv "$shared/rt_asan.tmp" "$shared/rt_asan.path" ) > /dev/null 2>&1 &
# the runtimes that `tomato run` links, for the command-line tests: release's is bitcode (for link-time optimisation), debug's is the plain
# object that the tests above already made (the same flags as $rt_o). Made now, while the install is running, so that when it is done they
# all find it, instead of each of them compiling it at the same time (a cold cache)
( rtcache_get "$shared" bc "$root/runtime/tomato_rt.c" -O2 -flto -DTOMATO_RELEASE -pthread > /dev/null 2>&1 ) &
fi
[ "$bridge" = prep ] && { wait; exit 0; }   # (the runner started this to have the objects made while it builds the compiler)
use_asan() { await_file "$shared/rt_asan.path"; rt_asan="$(cat "$shared/rt_asan.path")"; }
cc() { clang -O1 -w -o "$1" "$2" "$rt_o" -pthread -lm; }
# the compiler: the tomato program built from the bootstrap IR, started through its link named tomatoc, which makes it the compiler command
# (tomatoc FILE ENTRY STD prints the IR): $c0 from the checked-in IR, $c1 from what $c0 compiles of compiler/src/tomato.tom
c0="$shared/c0/tomatoc"; c1="$shared/c1/tomatoc"
home="$shared/home"; export TOMATO_HOME="$home" TOMATO_BIN="$home/bin"; t="$home/bin/tomato"

# ---- compiler -----------------------------------------------------------------------------------------------------------
t_compiler_build() { # the compiler everything else uses: $c0 (from the bootstrap IR) and $c1 (built by c0)
  # the IR is compiled while the runtime object is made (or fetched from the cache), then they are linked: the one clang command of
  # compiler/bootstrap/README.md (dev/test.tom, which replaces this runner, builds it in parts with `tomato build --jobs`)
  clang -O1 -w -c -o "$shared/c0.o" compiler/bootstrap/tomato.ll 2> "$work/e" & ir_pid=$!
  await_file "$shared/rt_o.path"; rt_o="$(cat "$shared/rt_o.path")"
  if wait "$ir_pid"; then : > "$shared/c0.o.done"; else : > "$shared/c0.o.failed"; fi
  mkdir -p "$shared/c0" "$shared/c1"; ln -s tomato "$c0"; ln -s tomato "$c1"
  [ -f "$shared/c0.o.done" ] && clang -O1 -w -o "$shared/c0/tomato" "$shared/c0.o" "$rt_o" -pthread -lm $([ "$(uname)" = Linux ] && echo -ldl) 2>> "$work/e" && ok "builds from the bootstrap IR" || { bad "builds from the bootstrap IR" "$(head -5 "$work/e")"; return 1; }
  "$c0" compiler/src/tomato.tom main std/ > "$shared/ir1.ll" 2> "$work/e" && ok "compiles its own source" || bad "compiles its own source" "$(cat "$work/e")"
  # c1 is c0 compiled from ir1.ll: when ir1.ll is the checked-in IR (the normal case, and what t_fixed_point checks) that is the very
  # program c0 already is, so it is not built a second time (half a minute); when it is not, c1 is built, and the tests use it
  if cmp -s "$shared/ir1.ll" compiler/bootstrap/tomato.ll; then cp "$shared/c0/tomato" "$shared/c1/tomato"; else cc "$shared/c1/tomato" "$shared/ir1.ll"; fi
  [ -x "$c1" ] && : > "$shared/c1.ready"
}
await_c1() { # for a test that starts before the compiler is built (it copies the program as an installed tomato): waits for $c1
  await_file "$shared/c1.ready" || { bad "the tomato program was built (the tests that copy it wait for it)"; exit 1; }
}
t_fixed_point() {
  "$c1" compiler/src/tomato.tom main std/ > "$work/ir2.ll"
  cmp -s "$shared/ir1.ll" "$work/ir2.ll" && ok "stage 2 reproduces itself (fixed point)" || bad "stage 2 reproduces itself (fixed point)"
  cmp -s "$work/ir2.ll" compiler/bootstrap/tomato.ll && ok "compiler/bootstrap/tomato.ll is current" || bad "compiler/bootstrap/tomato.ll is current" "run: tomato run dev/refresh.tom main"
  grep -q '^;! ' "$shared/ir1.ll" && bad "the compiler's own source compiles without warnings" "$(grep '^;! ' "$shared/ir1.ll" | head -6)" || ok "the compiler's own source compiles without warnings"
}
# The package of this checkout, as `tomato install` wants one: a folder of links to the checkout's files with the program built above in it
# (the plan's bootstrap: the one clang command, then `./tomato install`). $1 is the folder.
plat() { echo "$(uname -s | tr 'A-Z' 'a-z')-$(uname -m)"; }
package_of() {
  mkdir -p "$1"; for f in VERSION std compiler runtime examples native site; do ln -s "$root/$f" "$1/$f"; done; cp "$shared/c1/tomato" "$1/tomato"
}
t_install() { # the installed `tomato` command: the command line tests use it, and only read it
  if await_file "$shared/c1.ready"; then package_of "$shared/pkg"; "$shared/pkg/tomato" install > "$shared/install.log" 2>&1; echo $? > "$shared/install.tmp"
  else echo 1 > "$shared/install.tmp"; fi   # (the program never came: the compiler build failed, so the install fails too, at once)
  mv "$shared/install.tmp" "$shared/install.rc"
}

section "== compiler =="
register t early t_install        # prints nothing: the result is reported in "command line"
register t gate t_compiler_build  # the install runs beside it; every other test waits for it
spawn_first t_fixed_point
# the tests of the bootstrap (stage 6: tomato build --jobs, IR as a FILE, the program building itself) are only in dev/test.tom, which
# registers them through this list; run alone, this runner does not have them
if [ "$bridge" = plan ]; then
  spawn_cli t_build_jobs
  spawn_free t_no_shell
  spawn_cli t_no_sh_path
  if [ -n "$fast" ]; then skip "the tomato program builds itself twice and gets the same file"; else spawn_first t_cli_reproduces; fi
fi

# ---- examples -----------------------------------------------------------------------------------------------------------
t_example() { # name, entry, the arguments
  name="$1"; entry="$2"; rest="$3"
  "$c1" "examples/$name.tom" "$entry" std/ > "$work/p.ll" 2> "$work/e" || { echo "FAIL $name $entry: $(cat "$work/e")"; echo x >> "$shared/failed"; return; }
  grep -q '^;! ' "$work/p.ll" && { echo "FAIL $name $entry: warnings"; grep '^;! ' "$work/p.ll" | head -6 | sed 's/^/     /'; echo x >> "$shared/failed"; return; }
  clang -O1 -w -o "$work/p" "$work/p.ll" "$rt_o" -pthread -lm || { echo "FAIL $name $entry: link"; echo x >> "$shared/failed"; return; }
  # shellcheck disable=SC2086
  "$work/p" $rest > "$work/out" 2>&1 < /dev/null
  if cmp -s "$work/out" "tests/expected/$name.$entry.out"; then echo "ok   $name $entry"; echo x >> "$shared/passed"; else echo "FAIL $name $entry"; diff "$work/out" "tests/expected/$name.$entry.out" | head -5 | sed 's/^/     /'; echo x >> "$shared/failed"; fi
}
section "== examples =="
grep -v '^#' tests/examples.txt | while read -r name entry rest; do echo "$name $entry $rest"; done > "$shared/list.$$"
while read -r name entry rest; do spawn t_example "$name" "$entry" "$rest"; done < "$shared/list.$$"

# ---- programs -----------------------------------------------------------------------------------------------------------
# the fast tier builds only these with AddressSanitizer (one or two programs of each kind of thing the suite looks at)
fast_asan=" bare_raise bare_raise_async at_neg_rmul float_ownership loop_lifetime fast_paths loop_nests shapes objects cycle gc_cycles containers modules native_sort function_values lambdas sort_stable str_fast alloc_pool text_index json_accept json_fuzz msgpack_basic bigint_ownership bigint_unwind toml_valid toml_api value_shared json_files msgpack_file_basics open_errors mixed_tuples compact_lists temp_unwind async_tasks async_cancel async_sync socket_local socket_udp error_path_release error_classes time_module web_modules datetime_arith csv_module re_api re_limits sys_args sys_run sys_async os_tree signal_cleanup hashlib_file gzip_basic tarfile_roundtrip os_files file_lines file_loop_close file_closed file_drop_loop string_io assert_ok testing_lib testing_diff "
# What the AddressSanitizer tests build (PATH:ARGUMENT, see t_asan); a program that is also one of the "decided rules" programs is built
# once, with AddressSanitizer, for both tests (t_program_asan)
asan_specs1="tests/programs/error_tree: tests/programs/bare_raise: tests/programs/bare_raise_async: tests/programs/at_neg_rmul: tests/programs/angle_lists: tests/programs/loop_lifetime: tests/programs/fast_paths: tests/programs/loop_nests: examples/shapes: examples/objects:4 tests/programs/cycle: tests/programs/gc_cycles: tests/programs/containers: tests/programs/modules: tests/programs/borrow_elision: tests/programs/native_sort: tests/programs/function_values: tests/programs/lambdas: tests/programs/sort_stable: tests/programs/sort_errors: tests/programs/sort_key_cmp: tests/programs/sort_cmp_native: tests/programs/sort_field: tests/programs/str_fast: tests/programs/alloc_pool: tests/programs/text_index: tests/programs/fstring_fuse: tests/programs/cache_lru: tests/programs/cache_multi: tests/programs/memoize: tests/programs/bit_types: tests/programs/int_shift: tests/programs/big_shift: tests/programs/int_bitwise_big: tests/programs/bit_chunks: tests/programs/json_strict: tests/programs/json_accept: tests/programs/json_dumps: tests/programs/json_access: tests/programs/json_depth: tests/programs/json_utf8: tests/programs/json_fuzz: tests/programs/msgpack_basic: tests/programs/msgpack_errors: tests/programs/msgpack_fuzz: tests/programs/bigint_ownership: tests/programs/bigint_ops: tests/programs/bigint_frames: tests/programs/bigint_unwind: tests/programs/big_numbers: tests/programs/big_mul: tests/programs/big_decimal: tests/programs/big_karatsuba: tests/programs/big_ntt: tests/programs/big_division: tests/programs/int_bitwise_runs: tests/programs/big_bad_text: tests/programs/int64_convert: tests/programs/unlimited_int: tests/programs/toml_valid: tests/programs/toml_invalid: tests/programs/toml_api:WORK tests/programs/value_shared: tests/programs/json_files:WORK tests/programs/msgpack_files:WORK tests/programs/msgpack_file_basics:WORK tests/runtime/msgpack_full_disk: tests/programs/open_errors: tests/programs/unicode_case: tests/programs/unicode_case_full: tests/programs/unicode_class: tests/programs/mixed_tuples: tests/programs/tuple_type_args: tests/programs/union_show: tests/programs/optional_values: tests/programs/optional_lookups: tests/programs/optional_narrowing: tests/programs/optional_narrowing_flow: tests/programs/optional_narrowing_assign: tests/programs/optional_compound_assign: tests/programs/union_narrowing_nests: tests/programs/union_narrowing_elif: tests/programs/type_is: tests/programs/type_is_nests: tests/programs/type_is_class: tests/programs/type_is_class_nests: tests/programs/optional_error_paths: tests/programs/toml_big: tests/programs/compact_lists: tests/programs/compact_fuzz: tests/programs/temp_unwind: tests/programs/text_dict_methods: tests/programs/dict_literal_inference: tests/programs/dict_keys_any: tests/programs/dict_keys_objects: tests/programs/dict_keys_forms: tests/programs/dict_keys_cycles: tests/programs/tuple_for: tests/programs/list_methods: tests/programs/utf8_invalid: tests/programs/async_tasks: tests/programs/async_cancel: tests/programs/async_sleep: tests/programs/async_toolkit: tests/programs/async_sync: tests/programs/async_queue_drop: tests/programs/async_gc_release: tests/programs/socket_local: tests/programs/socket_udp: tests/programs/socket_fair: tests/programs/error_path_release: tests/programs/int_ranges: tests/programs/range_wide: tests/programs/int_to_float: tests/programs/float_any_size: tests/programs/float_floor_mod: tests/programs/float_ownership: tests/programs/float_loops: tests/programs/float_keys: tests/programs/float_nests: tests/programs/float_library: tests/programs/fast_ranges: tests/runtime/error_classes: tests/programs/time_module: tests/programs/url_parse: tests/programs/url_quote: tests/programs/html_escape: tests/programs/base64_codec: tests/programs/hex_codec: tests/programs/web_modules: tests/programs/html_fuzz: tests/programs/web_large: tests/programs/datetime_arith: tests/programs/datetime_format: tests/programs/datetime_parse: tests/runtime/datetime_errors: tests/programs/csv_module: tests/programs/textwrap_module: tests/programs/statistics_module: tests/programs/union_narrowing_and: tests/programs/union_narrowing_expr: tests/programs/optional_container_text: tests/programs/unset_variable: tests/programs/unset_bool: tests/programs/iterable_conversions: tests/programs/union_subclass_narrowing:"
asan_specs2="tests/programs/sys_args:7  tests/programs/os_env: tests/programs/os_files:WORK tests/programs/sys_run:WORK tests/programs/sys_async:WORK tests/programs/ospath_text: tests/programs/file_lines:WORK tests/programs/file_loop_close:WORK tests/programs/file_modes:WORK tests/programs/file_closed:WORK tests/programs/file_drop_loop:WORK tests/programs/bytes_files:WORK tests/programs/os_tree:WORK tests/programs/os_exchange:WORK tests/programs/hashlib_file:WORK tests/programs/sys_tee:WORK tests/programs/signal_cleanup:WORK tests/programs/signal_flush:WORK tests/programs/gzip_basic:WORK tests/programs/tarfile_roundtrip:WORK tests/programs/string_io: tests/programs/re_api: tests/programs/re_limits: tests/programs/hashlib_vectors: tests/programs/struct_ints: tests/programs/struct_floats: tests/programs/struct_float_sweep: tests/programs/wave2_bytes: tests/programs/hmac_vectors: tests/programs/round_divmod_any_all: tests/programs/text_methods_more: tests/programs/math_more: tests/programs/fstring_specs: tests/runtime/text_math_caught: tests/programs/assert_ok: tests/programs/testing_lib: tests/programs/testing_diff: tests/programs/bytes_type: tests/programs/list_method_raise: tests/programs/bytes_gaps: tests/programs/bytearray_type: tests/programs/bytearray_names: tests/programs/text_split_words: tests/programs/bytes_sized_iterable: tests/programs/bytearray_inplace: tests/programs/catch_scope: tests/programs/interface_text:"
asan_paths=" $(printf '%s\n' $asan_specs1 $asan_specs2 | sed 's/:.*//' | tr '\n' ' ')"
lent_loops_ok() { # IR NAME: a program whose first line says "# borrowed loops: N" must compile exactly N loops that borrow their item
  want="$(sed -n '1s/^# borrowed loops: //p' "tests/programs/$2.tom")"
  [ -z "$want" ] || [ "$(grep -c 'lent\.slot\.[0-9]* = alloca' "$1")" = "$want" ]
}
# Does the IR carry a warning other than the unstable-feature one? A program of tests/programs may use the marker names and `start` (U5, U6: D129a) without
# `# allow: unstable` on every use (that would put the comment on about forty files); the warning is tested by tests/errors/unstable_* and the CLI tests.
own_warnings() { awk '/^;! (warning|error)/ { skip = ($0 ~ /is an unstable feature/) } /^;! / && !skip { found = 1 } END { exit !found }' "$1"; }
t_program() {
  name="$1"
  "$c1" "tests/programs/$name.tom" main std/ > "$work/p.ll" 2> "$work/e"
  if own_warnings "$work/p.ll"; then echo "FAIL program $name has warnings"; echo x >> "$shared/failed"; return; fi
  lent_loops_ok "$work/p.ll" "$name" || { echo "FAIL program $name: the number of loops that borrow their item changed"; echo x >> "$shared/failed"; return; }
  arg=""; case "$name" in toml_api|json_files|msgpack_files|msgpack_file_basics|os_files|file_lines|file_loop_close|file_modes|file_closed|file_drop_loop|bytes_files|sys_run|sys_async|os_tree|os_exchange|hashlib_file|sys_tee|signal_cleanup|signal_flush|gzip_basic|tarfile_roundtrip) arg="$work" ;; sys_basics) arg="alpha" ;; sys_args) arg="7 b c" ;; esac   # they write files: into this test's own folder, not a shared /tmp; the sys programs take inputs
  # shellcheck disable=SC2086
  [ -s "$work/p.ll" ] && clang -O1 -w -o "$work/p" "$work/p.ll" "$rt_o" -pthread -lm && "$work/p" $arg > "$work/out" 2>&1
  if cmp -s "$work/out" "tests/expected/$name.main.out"; then echo "ok   program $name"; echo x >> "$shared/passed"; else echo "FAIL program $name"; { head -3 "$work/e"; diff "$work/out" "tests/expected/$name.main.out" | head -5; } | sed 's/^/     /'; echo x >> "$shared/failed"; fi
}
t_program_asan() { # the same test as t_program, for a program that an AddressSanitizer test builds too: its output (standard output and standard error)
  # from that build, which asan_build makes once for both: the same IR, the same -O1, with the checks of AddressSanitizer added
  name="$1"
  asan_build "tests/programs/$name"
  if own_warnings "$asan_ll"; then echo "FAIL program $name has warnings"; echo x >> "$shared/failed"; return; fi
  lent_loops_ok "$asan_ll" "$name" || { echo "FAIL program $name: the number of loops that borrow their item changed"; echo x >> "$shared/failed"; return; }
  arg=""; case "$name" in toml_api|json_files|msgpack_files|msgpack_file_basics|os_files|file_lines|file_loop_close|file_modes|file_closed|file_drop_loop|bytes_files|sys_run|sys_async|os_tree|os_exchange|hashlib_file|sys_tee|signal_cleanup|signal_flush|gzip_basic|tarfile_roundtrip) arg="$work" ;; sys_basics) arg="alpha" ;; sys_args) arg="7 b c" ;; esac   # they write files: into this test's own folder, not a shared /tmp; the sys programs take inputs
  # shellcheck disable=SC2086
  [ -x "$asan_exe" ] && "$asan_exe" $arg > "$work/out" 2>&1
  if cmp -s "$work/out" "tests/expected/$name.main.out"; then echo "ok   program $name"; echo x >> "$shared/passed"; else echo "FAIL program $name"; { head -3 "$asan_err"; diff "$work/out" "tests/expected/$name.main.out" | head -5; } | sed 's/^/     /'; echo x >> "$shared/failed"; fi
}
section "== decided rules (programs) =="
grep -v '^#' tests/programs.txt > "$shared/list.$$"
while read -r name; do
  # one that an AddressSanitizer test builds too (in this tier) is built once, with AddressSanitizer, for both
  if case "$asan_paths" in *" tests/programs/$name "*) true ;; *) false ;; esac && { [ -z "$fast" ] || case " $fast_asan " in *" $name "*) true ;; *) false ;; esac; }; then spawn_first t_program_asan "$name"
  else spawn t_program "$name"; fi
done < "$shared/list.$$"

# ---- memory -------------------------------------------------------------------------------------------------------------
asan_build() { # PATH (without .tom): the IR of a program, with what the compiler said, and its AddressSanitizer build: $asan_ll, $asan_err, $asan_exe.
  # Made once, by the first of the tests that need it (the others wait for it); fails when this clang cannot build with AddressSanitizer
  use_asan; ab_key="$(printf '%s' "$1" | tr '/' '_')"; ab_dir="$shared/asan"; mkdir -p "$ab_dir"
  asan_ll="$ab_dir/$ab_key.ll"; asan_err="$ab_dir/$ab_key.err"; asan_exe="$ab_dir/$ab_key.exe"
  if mkdir "$ab_dir/$ab_key.lock" 2>/dev/null; then
    "$c1" "$1.tom" main std/ > "$asan_ll" 2> "$asan_err"
    clang -O1 -w -g -fsanitize=address -o "$asan_exe.tmp" "$asan_ll" "$rt_asan" -pthread -lm 2>/dev/null && mv "$asan_exe.tmp" "$asan_exe"
    : > "$ab_dir/$ab_key.done"
  else await_file "$ab_dir/$ab_key.done"; fi
  [ -x "$asan_exe" ]
}
t_asan() { # PATH:ARGUMENT, the argument being a folder the program may write into when it is $work
  spec="$1"; path="${spec%%:*}"; name="$(basename "$path")"; arg="${spec#*:}"; [ "$arg" = WORK ] && arg="$work"
  if asan_build "$path"; then
    # a failure shows the head of the sanitizer report (with ASAN_SYMBOLIZER_PATH set, as the Linux CI job does, that includes the leaking allocation's stack)
    # shellcheck disable=SC2086
    out="$("$asan_exe" $arg 2>&1 >/dev/null | head -14)"
    [ -z "$out" ] && ok "asan $name" || bad "asan $name" "$out"
  else bad "asan $name" "this clang cannot build with -fsanitize=address"; fi
}
spawn_asan() { # PATH:ARGUMENT
  sa_name="${1%%:*}"; sa_name="${sa_name##*/}"   # (the basename, without starting a process: this runs for every test of the section)
  case " $fast_asan " in *" $sa_name "*) ;; *) [ -n "$fast" ] && { skip "asan $sa_name"; return; } ;; esac
  spawn_first t_asan "$1"
}
section "== memory (AddressSanitizer and the runtime's leak check) =="
for spec in $asan_specs1; do
  spawn_asan "$spec"
done

section "== memory: round, text methods, math additions and f-string specs =="
for spec in $asan_specs2; do
  spawn_asan "$spec"
done

t_bigfloat() { # floats of any size, at the C level: fixed cases, then random ones against an exact reference (tests/bigfloat.c)
  if clang -O1 -w -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -o "$work/bigfloat" tests/bigfloat.c -pthread -lm 2> "$work/e"; then
    out="$("$work/bigfloat" 1500 2>&1 | head -14)"
    [ "$out" = ok ] && ok "floats of any size (asan and ubsan, against an exact reference)" || bad "floats of any size" "$out"
  else bad "floats of any size" "tests/bigfloat.c does not build: $(head -3 "$work/e")"; fi
}
section "== memory: floats of any size (the C runtime; the compiler uses them in the programs float_any_size and float_ownership) =="
spawn t_bigfloat

t_bigdiv() {
  if clang -O1 -w -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -o "$work/bigdiv" tests/bigdiv.c -lm 2> "$work/e"; then
    out="$("$work/bigdiv" 2>&1 | head -14)"
    [ "$out" = ok ] && ok "big integer division (asan and ubsan, against bitwise division)" || bad "big integer division" "$out"
  else bad "big integer division" "tests/bigdiv.c does not build: $(head -3 "$work/e")"; fi
}
spawn t_bigdiv

t_bigmul() {
  if clang -O1 -w -g -fsanitize=address,undefined -fno-sanitize-recover=undefined -o "$work/bigmul" tests/bigmul.c -lm 2> "$work/e"; then
    out="$("$work/bigmul" 2>&1 | head -14)"
    [ "$out" = ok ] && ok "big integer multiplication (asan and ubsan, Karatsuba and squaring against schoolbook)" || bad "big integer multiplication" "$out"
  else bad "big integer multiplication" "tests/bigmul.c does not build: $(head -3 "$work/e")"; fi
}
spawn t_bigmul

t_bigdec() { # FLAGS: decimal conversion both ways against the plain loops; as shipped, and with tiny cutoffs (many levels deep on small numbers)
  if clang -O1 -w -g -fsanitize=address,undefined -fno-sanitize-recover=undefined $1 -o "$work/bigdec" tests/bigdec.c -pthread -lm 2> "$work/e"; then
    out="$("$work/bigdec" 2>&1 | head -14)"
    [ "$out" = ok ] && ok "big integer decimal text${1:+ ($1)} (asan and ubsan, against the plain loops)" || bad "big integer decimal text $1" "$out"
  else bad "big integer decimal text" "tests/bigdec.c does not build: $(head -3 "$work/e")"; fi
}
spawn t_bigdec ""
spawn t_bigdec "-DDEC_BASE_LIMBS=8 -DDEC_RECIP_LIMBS=1 -DDEC_PARSE_DIGITS=19"

t_sort_fallback() {
  "$c1" tests/programs/native_sort.tom main std/ > "$work/p.ll" 2>/dev/null && clang -O1 -w -o "$work/p" "$work/p.ll" "$(rtcache_get "$work" o "$root/runtime/tomato_rt.c" -O1 -pthread -w -DSORT_DEPTH_MUL=0)" -pthread -lm && "$work/p" > "$work/out" 2>&1
  check "sort with the depth limit forced to 0" "$(cat tests/expected/native_sort.main.out)" "$(cat "$work/out")"
}
# Release mode makes other code (fused integer expressions, copies for small arguments, no error tests after calls that cannot raise).
# The runtime is built without TOMATO_RELEASE, so it reports what was never freed, and with AddressSanitizer. A release program
# leaves freeing what its entry function holds to the end of the process, so leaks are only looked for (the second argument)
# in programs whose entry function holds nothing: there, whatever is left at the end was leaked.
# A task waiting for a lock that the cycle collector frees must leave the runtime's list of lock waiters: the deadlock report after it
# names only the task that is really waiting, and AddressSanitizer sees no read of the freed frame or lock
t_lock_gc() {
  use_asan
  "$c1" tests/runtime/async_lock_gc.tom main std/ > "$work/g.ll" 2> "$work/e"
  if clang -O1 -w -g -fsanitize=address -o "$work/g" "$work/g.ll" "$rt_asan" -pthread -lm 2>/dev/null; then
    ASAN_OPTIONS=detect_leaks=0 "$work/g" > "$work/out" 2>&1
    n="$(grep -c '^  task [0-9]* is waiting' "$work/out")"
    if [ "$n" = 1 ] && grep -q 'task 1 is waiting at line 31 for a lock held since line 30' "$work/out" && ! grep -q 'AddressSanitizer' "$work/out"; then ok "lock waiters freed by the collector leave no stale report"
    else bad "lock waiters freed by the collector leave no stale report" "$(head -8 "$work/out")"; fi
  else bad "lock waiters freed by the collector leave no stale report" "does not build"; fi
}
t_release_asan() { # program, "leaks" to look for leaks too
  use_asan
  arg=""; case "$1" in file_closed|sys_run|sys_async|os_tree|os_exchange|hashlib_file|sys_tee|signal_cleanup|signal_flush|gzip_basic|tarfile_roundtrip) arg="$work" ;; esac   # it writes files: into this test's own folder
  "$c1" "tests/programs/$1.tom" main std/ release > "$work/p.ll" 2> "$work/e"
  if clang -O1 -w -g -fsanitize=address -o "$work/rel" "$work/p.ll" "$rt_asan" -pthread -lm 2>/dev/null; then
    if [ "$2" = leaks ]; then "$work/rel" $arg > "$work/out" 2> "$work/e"; cat "$work/e" >> "$work/out"
    else ASAN_OPTIONS=detect_leaks=0 "$work/rel" $arg > "$work/out" 2> "$work/e"; grep -v "never freed" "$work/e" >> "$work/out"; fi
    cmp -s "$work/out" "tests/expected/$1.main.out" && ok "release $1" || bad "release $1" "$(diff "$work/out" "tests/expected/$1.main.out" | head -5)"
  else bad "release $1" "does not build"; fi
}
t_release_leak() { # fused expressions over big numbers; the test itself is tested by taking the frees out of the runtime
  use_asan
  printf 'def work():\n    x = 2 ** 70\n    xs = [2 ** 65, 7]\n    for i in range(40):\n        x = x * 3 - i * xs[i %% 2] + 1\n        xs[1] = xs[1] * xs[0] - x %% 1000003\n    print(x %% 97, xs[1] %% 97)\n\n@main\ndef main():\n    work()\n' > "$work/leak.tom"
  "$c1" "$work/leak.tom" main std/ release > "$work/p.ll" 2> "$work/e" && clang -O1 -w -g -fsanitize=address -o "$work/rel" "$work/p.ll" "$rt_asan" -pthread -lm
  check "release: big numbers in fused expressions are freed" "55 51" "$("$work/rel" 2>&1)"
  sed 's/^#define INT_CONSUME(m, x, y) .*/#define INT_CONSUME(m, x, y) do { } while (0)/' runtime/tomato_rt.c > "$work/leaky.c"
  clang -O1 -w -o "$work/leaky" "$work/p.ll" "$(rtcache_get "$work" o "$work/leaky.c" -O1 -pthread -w)" -pthread -lm   # (kept in the cache by what the file holds)
  case "$("$work/leaky" 2>&1)" in *"never freed"*) ok "release: a big number that is not freed is reported";; *) bad "release: a big number that is not freed is reported";; esac
}
# An uncaught error in release mode prints one line, `error[ID]: Class: message (line N)` (a runtime failure: no class), and no trace.
# The long message is 10000 bytes; the same programs run under AddressSanitizer, whose runtime reports nothing.
t_release_error_line() {
  use_asan
  long="$(awk 'BEGIN { s = "config file missing key "; for (i = 0; i < 2000; i++) s = s "port "; printf "error[E11]: ValueError: %s (line 5)", s }')"
  for spec in "release_long_message:$long" "divide_by_zero:error[E01]: division by zero (line "; do
    name="${spec%%:*}"; want="${spec#*:}"
    "$c1" "tests/runtime/$name.tom" main std/ release > "$work/p.ll" 2> "$work/e"
    if clang -O1 -w -g -fsanitize=address -o "$work/rel" "$work/p.ll" "$rt_asan" -pthread -lm 2>/dev/null; then
      ASAN_OPTIONS=detect_leaks=0 "$work/rel" > "$work/out" 2> "$work/err"; rc=$?
      lines="$(wc -l < "$work/err" | tr -d ' ')"
      case "$(cat "$work/err")" in "$want"*) ok "release ASan: $name prints the class, the message and the line" ;; *) bad "release ASan: $name prints the class, the message and the line" "$(head -c 300 "$work/err")" ;; esac
      check "release ASan: $name is one line, no trace, status 1" "1 1" "$lines $rc"
    else bad "release ASan: $name" "does not build"; fi
  done
}
section "== release mode (AddressSanitizer; the same output as debug mode) =="
for name in fast_paths loop_nests float_loops float_nests int_ranges int_fast_paths small_int_loops int_boundary temp_unwind native_sort compact_lists containers raise_paths raise_dead file_closed sys_run sys_async optional_narrowing_flow optional_narrowing_assign optional_compound_assign union_narrowing_nests union_narrowing_elif type_is type_is_nests type_is_class type_is_class_nests shadow_functions shadow_classes bare_raise bare_raise_async shadow_locals shadow_core bytes_type bytearray_type catch_scope; do
  case "$name" in fast_paths|loop_nests|float_loops|float_nests|int_ranges|containers|raise_paths|raise_dead|file_closed) ;; *) [ -n "$fast" ] && { skip "release $name"; continue; } ;; esac   # (the fast tier: nine of the fifteen)
  case "$name" in fast_paths|loop_nests|float_loops|float_nests|raise_paths|raise_dead|sys_run|sys_async|optional_compound_assign|union_narrowing_nests) spawn_first t_release_asan "$name" leaks ;; *) spawn_first t_release_asan "$name" ;; esac
done
spawn_first t_release_leak
spawn t_release_error_line
spawn_first t_lock_gc

section "== sort: the heapsort fallback gives the same results =="
spawn t_sort_fallback

t_socket_many() { # more waiting tasks than descriptors the process may open
  "$c1" tests/programs/socket_many.tom main std/ > "$work/p.ll" 2>/dev/null && clang -O1 -w -o "$work/p" "$work/p.ll" "$rt_o" -pthread -lm
  check "300 tasks accept on one server with ulimit -n 64" "$(cat tests/expected/socket_many.main.out)" "$(ulimit -n 64; "$work/p" 2>&1)"
}
t_fd_wait() {
  clang -O1 -w -ffunction-sections -fdata-sections tests/fd_wait.c -Wl,-dead_strip -lm -o "$work/fd_wait" 2>/dev/null ||
    clang -O1 -w -ffunction-sections -fdata-sections tests/fd_wait.c -Wl,--gc-sections -lm -o "$work/fd_wait" || { bad "descriptor wait lifecycle builds" "compile failed"; return; }
  "$work/fd_wait" && ok "descriptor wait lifecycle" || bad "descriptor wait lifecycle" "test failed"
}
section "== descriptor wait lifecycle =="
spawn t_fd_wait
t_tty_slots() {   # the raw-mode slots of the terminal block: a descriptor closed by other means and then reused (on pseudo-terminals)
  clang -O1 -w -ffunction-sections -fdata-sections tests/tty_slots.c -Wl,-dead_strip -lm -o "$work/tty_slots" 2>/dev/null ||
    clang -O1 -w -ffunction-sections -fdata-sections tests/tty_slots.c -Wl,--gc-sections -lm -o "$work/tty_slots" || { bad "terminal raw slots build" "compile failed"; return; }
  "$work/tty_slots" >/dev/null && ok "terminal raw slots: a reused descriptor number is not taken for the raw terminal it was" || bad "terminal raw slots" "test failed"
}
spawn t_tty_slots

section "== sockets: more waiting tasks than descriptors the process may open =="
spawn t_socket_many

t_socket_lookup_async() { # force a slow lookup while a timer and cancellation run
  "$c1" tests/programs/socket_lookup_async.tom main std/ > "$work/p.ll" 2> "$work/compile.err" &&
    clang -O1 -w -o "$work/p" "$work/p.ll" "$rt_o" tests/runtime/socket_slow_lookup.c -Wl,--wrap=getaddrinfo -pthread -lm || { bad "slow lookup compiles" "$(cat "$work/compile.err")"; return; }
  check "slow lookup leaves timers and cancellation running" "timer ran: True
lookup cancelled
next lookup: 127.0.0.1" "$("$work/p" 2>&1)"
}
if [ "$(uname)" = Linux ]; then spawn t_socket_lookup_async; fi

# ---- requests -----------------------------------------------------------------------------------------------------------
start_httpd() { # a local server for this job: sets $port and $httpd_pid
  clang -O1 -w -o "$work/httpd" tests/http_server.c 2>/dev/null || return 1
  "$work/httpd" > "$work/httpd.port" & httpd_pid=$!
  i=0; while [ ! -s "$work/httpd.port" ] && [ $i -lt 600 ]; do nap; i=$((i + 1)); done   # the server prints its port once it is listening (up to 30 s on a busy machine)
  port="$(cat "$work/httpd.port")"
}
t_requests() { # one local server for this job's own requests; four parts: 1 requests_local (and with AddressSanitizer), 2 overlap, 3 the example builds, 4 requests.download
  part="${1:-1}"
  if step 1; then
    use_asan
    if start_httpd; then
      "$c1" tests/programs/requests_local.tom main std/ > "$work/rq.ll" 2> "$work/e"
      if own_warnings "$work/rq.ll"; then bad "requests_local has warnings" "$(grep '^;! ' "$work/rq.ll" | head -4)"; fi
      if clang -O1 -w -o "$work/rq" "$work/rq.ll" "$rt_o" -pthread -lm 2>/dev/null; then
        check "requests against the local server" "$(cat tests/expected/requests_local.main.out)" "$("$work/rq" "http://127.0.0.1:$port" 2>&1)"
        if clang -O1 -w -g -fsanitize=address -o "$work/rq_asan" "$work/rq.ll" "$rt_asan" -pthread -lm 2>/dev/null; then
          out="$("$work/rq_asan" "http://127.0.0.1:$port" 2>&1 >/dev/null | head -14)"
          [ -z "$out" ] && ok "asan requests_local" || bad "asan requests_local" "$out"
        else bad "asan requests_local" "this clang cannot build with -fsanitize=address"; fi
      else bad "requests against the local server" "did not build: $(cat "$work/e")"; fi
      kill "$httpd_pid" 2>/dev/null
    else bad "requests test server" "tests/http_server.c did not build"; fi
  fi
  if step 2; then
    start_httpd || bad "requests test server" "tests/http_server.c did not build"
    # five requests that each take 1 s must overlap: the whole run is far below 5 s (when serialized they take 5 s or more). On a busy
    # machine one run can be slow by itself, so a run that took too long is made again (up to three runs); a wrong output is not
    cp tests/programs/requests_overlap.tom "$work/overlap.tom"
    "$c1" "$work/overlap.tom" main std/ > "$work/ov.ll" 2>/dev/null && clang -O1 -w -o "$work/ov" "$work/ov.ll" "$rt_o" -pthread -lm
    ov_try=1
    while :; do
      t0="$(date +%s)"; ovo="$("$work/ov" "http://127.0.0.1:$port" 2>&1)"; t1="$(date +%s)"
      [ "$ovo" = done ] && [ $((t1 - t0)) -ge 4 ] && [ "$ov_try" -lt 3 ] && { ov_try=$((ov_try + 1)); continue; }
      break
    done
    [ "$ovo" = done ] && [ $((t1 - t0)) -lt 4 ] && ok "requests overlap (5 x 1 s took $((t1 - t0)) s)" || bad "requests overlap" "output '$ovo' after $((t1 - t0)) s"
    kill "$httpd_pid" 2>/dev/null
  fi
  if step 3; then
    "$c1" examples/http_get.tom main std/ > "$work/hg.ll" 2> "$work/e" && clang -O1 -w -o "$work/hg" "$work/hg.ll" "$rt_o" -pthread -lm && ok "examples/http_get.tom builds" || bad "examples/http_get.tom builds" "$(cat "$work/e")"
  fi
  if step 4; then # requests.download (stage 1 of the shell-to-Tomato plan): refuses http and an http redirect, no partial file; with AddressSanitizer too
    use_asan
    if start_httpd; then
      "$c1" tests/programs/requests_download.tom main std/ > "$work/dl.ll" 2> "$work/e"
      if own_warnings "$work/dl.ll"; then bad "requests_download has warnings" "$(grep '^;! ' "$work/dl.ll" | head -4)"; fi
      mkdir -p "$work/dl1" "$work/dl2"
      if clang -O1 -w -o "$work/dl" "$work/dl.ll" "$rt_o" -pthread -lm 2>/dev/null; then
        check "requests.download against the local server" "$(cat tests/expected/requests_download.main.out)" "$("$work/dl" "http://127.0.0.1:$port" "$work/dl1" 2>&1)"
        if clang -O1 -w -g -fsanitize=address -o "$work/dl_asan" "$work/dl.ll" "$rt_asan" -pthread -lm 2>/dev/null; then
          out="$("$work/dl_asan" "http://127.0.0.1:$port" "$work/dl2" 2>&1 >/dev/null | head -14)"
          [ -z "$out" ] && ok "asan requests_download" || bad "asan requests_download" "$out"
        else bad "asan requests_download" "this clang cannot build with -fsanitize=address"; fi
      else bad "requests.download against the local server" "did not build: $(cat "$work/e")"; fi
      kill "$httpd_pid" 2>/dev/null
    else bad "requests test server" "tests/http_server.c did not build"; fi
  fi
}
t_sha256_file_speed() { # hashlib.sha256_file of a 100 MB file: the right sum, in under 2 s (measured by the program itself; a loaded machine gets up to three tries)
  head -c 104857600 /dev/urandom > "$work/big.bin" 2>/dev/null || { bad "hashlib.sha256_file of 100 MB" "could not make the file"; return; }
  want="$(sha256 "$work/big.bin" | cut -d' ' -f1)"
  cat > "$work/sp.tom" <<'EOF2'
import hashlib
import time

@main
def main(path: str):
    t = time.monotonic()
    h = hashlib.sha256_file(path)
    print(h, time.monotonic() - t)
EOF2
  "$c1" "$work/sp.tom" main std/ > "$work/sp.ll" 2>/dev/null && clang -O1 -w -o "$work/sp" "$work/sp.ll" "$rt_o" -pthread -lm || { bad "hashlib.sha256_file of 100 MB" "did not build"; return; }
  try=1
  while :; do
    out="$("$work/sp" "$work/big.bin" 2>&1)"; got="${out%% *}"; secs="${out#* }"
    quick="$(awk -v s="$secs" 'BEGIN { print (s + 0 < 2.0) ? 1 : 0 }')"
    [ "$got" = "$want" ] && [ "$quick" = 1 ] && break
    [ "$got" = "$want" ] || break
    [ "$try" -ge 3 ] && break
    try=$((try + 1))
  done
  if [ "$got" = "$want" ] && [ "$quick" = 1 ]; then ok "hashlib.sha256_file: 100 MB, the right sum, $secs s (limit 2 s)"
  else bad "hashlib.sha256_file of 100 MB" "want $want in under 2 s, got $got in $secs s"; fi
}
spawn t_sha256_file_speed
section "== requests (tests/http_server.c is a local server: no internet needed) =="
for part in 1 2 3 4; do register t long t_requests "$part"; done

# ---- the same programs through WebAssembly ------------------------------------------------------------------------------
section "== the same programs through WebAssembly (site/wasm, the website and repl path) =="
# a JavaScript shell: jsc on macOS, else Node running the same script through native/jsc-on-node.js (the script is not changed)
jsc_mac=/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc; have_js=""
if [ -x "$jsc_mac" ]; then have_js=1; jsc() { "$jsc_mac" "$@"; }
elif command -v node > /dev/null 2>&1; then have_js=1; jsc() { node "$root/native/jsc-on-node.js" "$@"; }; fi
# the toolchain script, with the run limit. A run the limit stopped (the toolchain says error[E369]: it ran out of time, on a machine that
# is busy) is run again with three times the limit, up to three runs in all; a wrong answer, a compile error, a crash or anything else is
# the first run's result, never run again. What it prints is what the last run printed (standard output, then standard error).
tjsc() {
  tj_ms="$TOMATO_WASM_TIMEOUT_MS"; tj_try=1
  while :; do
    jsc native/tomato-jsc.js -- "--timeout-ms=$tj_ms" "$@" > "$work/tj.out" 2> "$work/tj.err"; tj_rc=$?
    if [ "$tj_try" -lt 3 ] && grep -q '^error\[E369\]' "$work/tj.err"; then tj_ms=$((tj_ms * 3)); tj_try=$((tj_try + 1)); continue; fi
    cat "$work/tj.out"; cat "$work/tj.err" >&2; return "$tj_rc"
  done
}
t_wasm_program() {
  name="$1"
  tjsc site/wasm run "tests/programs/$name.tom" > "$work/js.out" 2> "$work/js.err"
  # the runner drops one trailing newline and adds an "~rc" line; compare ignoring both
  if [ "$(cat "$work/js.out")" = "$(cat "tests/expected/$name.main.out")" ]; then ok "wasm $name"; else bad "wasm $name" "$(diff "$work/js.out" "tests/expected/$name.main.out" | head -4; head -2 "$work/js.err")"; fi
}
# rejected programs and runtime errors through the same path (the messages and failures must agree with native)
t_wasm_neg() { m="$(tjsc site/wasm run "tests/negative/$1.tom" 2>&1)"; case "$m" in *"$2"*"~rc 1"*) ok "wasm rejects $1";; *) bad "wasm rejects $1" "wanted: $2
got: $m";; esac; }
t_wasm_rt() { m="$(tjsc site/wasm run "tests/runtime/$1.tom" 2>&1)"; case "$m" in *"$2"*"~rc $3"*) ok "wasm runtime $1";; *) bad "wasm runtime $1" "wanted: $2 (rc $3)
got: $m";; esac; }
# the fast tier runs these through WebAssembly (the others only in the full suite): a few of each kind
fast_wasm=" p:angles p:at_neg_rmul p:containers p:compact_fuzz p:open_errors p:modules p:numbers_rules p:iter_protocol p:async_tasks p:async_sync p:bigint_ops p:function_values p:sort_stable p:text_dict_methods p:time_module p:int_ranges p:web_modules p:datetime_parse p:random_basic p:secrets_basic p:re_api p:os_browser p:os_new_browser p:ospath_text p:assert_ok n:type_mismatch n:private_field n:bad_return r:divide_by_zero r:index r:error_classes r:caught r:stack_overflow r:async_lock_deadlock r:overflow r:datetime_errors r:trace_calls r:random_randint_empty r:exit_status "
wasm_wanted() { # KIND:NAME (p program, n rejected, r runtime error): is it run in this tier?
  case " $fast_wasm " in *" $1 "*) return 0 ;; esac
  [ -z "$fast" ] && return 0
  skip "wasm ${1#?:}"; return 1
}
wasm_program() { wasm_wanted "p:$1" && spawn_free t_wasm_program "$1"; }
wasm_neg() { wasm_wanted "n:$1" && spawn_free t_wasm_neg "$@"; }
wasm_rt() { wasm_wanted "r:$1" && spawn_free t_wasm_rt "$@"; }
t_wasm_browser() { r="$(tjsc site/wasm run tests/programs/requests_browser.tom 2>&1 | grep "no network:")"; check "wasm requests raise ConnectionError" "no network: True" "$r"; r="$(tjsc site/wasm run tests/programs/requests_browser.tom 2>&1 | grep "no download")"; check "wasm requests.download raises RuntimeError" "no download: E514 requests.download is not available in the browser playground (it has no network access or files to write)" "$r"; }
# the website repl wraps what you type in a program (wrapMain): a piece with only an import must still be checked, not fail with "no @main"
t_wasm_repl_import() {
  jsc tests/repl_wrap.js -- 'from itertools import progres_bar' > "$work/imp.tom" 2>&1
  m="$(tjsc site/wasm run "$work/imp.tom" 2>&1)"
  case "$m" in *"error[E226]: module 'itertools' has no 'progres_bar'"*"did you mean 'progress_bar'?"*"~rc 1"*) ok "wasm repl: a bad import is reported as itself";; *) bad "wasm repl: a bad import is reported as itself" "$m";; esac
  jsc tests/repl_wrap.js -- 'from itertools import progress_bar' > "$work/imp2.tom" 2>&1
  m="$(tjsc site/wasm run "$work/imp2.tom" 2>&1)"
  case "$m" in *"~rc 0"*) ok "wasm repl: a good import alone runs";; *) bad "wasm repl: a good import alone runs" "$m";; esac
  # the echo of a bare expression (site/play.html) is _core_print(...): the built-in, even where the session defines print
  printf 'def print(x: int):\n    _core_print("mine", x)\n\n@main\ndef m():\n    _core_print(6 * 7)\n    print(5)\n' > "$work/echo.tom"
  m="$(tjsc site/wasm run "$work/echo.tom" 2>&1)"
  case "$m" in "42
mine 5"*"~rc 0"*) ok "wasm repl: the echo uses the built-in print when the session defines print";; *) bad "wasm repl: the echo uses the built-in print when the session defines print" "$m";; esac
}
# the website repl's session logic (site/play.html) through node: a redefinition replaces the old one, a definition shows nothing, and an error
# is reported at the piece that was typed (fourth audit 26); tests/play_repl.js stubs the page and runs the page's own script
t_wasm_play_repl() {
  if ! command -v node > /dev/null 2>&1; then echo "skip: node is not installed, so the website repl's session logic was not run"; return; fi
  printf '%s' '["def f() -> int:\n    return 1\n", "print(f())", "def f() -> int:\n    return 2\n", "print(f())", "f() + 1", "def g(x: int) -> int:\n    return x\n", "g(1)", "def g(s: str) -> str:\n    return s\n", "1 +"]' > "$work/pieces.json"
  r="$(node tests/play_repl.js < "$work/pieces.json" 2>&1 | sed 1d | grep -v '^in:')"
  check "website repl: a function defined again replaces the old one, with no output of its own; an error is at the typed piece" "out:1
out:2
out:3
out:1
e:error[E324]: argument 1 of 'g' (the parameter 's') has type int, but str is expected |  --> session:1:7 |   | | 1 | print(g(1)) |   |       ^ | hint: the earlier lines of the session run again with the new g, and one of them does not work with it; the earlier definition is kept
e:error[E335]: expected a value or expression, but found the end of the line |  --> repl:1:4 |   | | 1 | 1 + |   |    ^" "$r"
  printf '%s' '["class A:\n    v: int = \"x\"\n", "v = 3", "A(v)", "class A:\n    v: int = 1\n", "A(2)"]' > "$work/pieces2.json"
  r="$(node tests/play_repl.js < "$work/pieces2.json" 2>&1 | sed 1d | grep -v '^in:')"
  check "website repl: a use of a class whose definition was refused says why it was refused, and a good definition clears that" "e:error[E324]: the default of field v has type str, but int is expected |  --> repl:1:1 |   | | 1 | class A: |   | ^^^^^^^^
e:error[E340]: the function 'A' is not defined |  --> repl:1:1 |   | | 1 | A(v) |   | ^ | hint: the class 'A' was not defined: its definition was refused with error[E324]: the default of field v has type str, but int is expected
e:error[E128]: 'A' takes 0 arguments, but 1 given |  --> repl:1:1 |   | | 1 | A(2) |   | ^" "$r"
}
t_wasm_sockets() { r="$(tjsc site/wasm run tests/programs/socket_browser.tom 2>&1 | grep '^no ')"; check "wasm sockets raise SocketError" "no sockets: True E446
no listening: E446
no udp: E446
no lookup: E446" "$r"; }
t_wasm_test_entry() { # the entry name `test` in the browser path: the driver runs the @test functions, with the line, and the status is 1
  printf 'from testing import assert_equal, skip\n\n@test.adds\ndef adds():\n    assert_equal(1 + 1, 2)\n\n@test.fails\ndef fails():\n    assert_equal(1 + 1, 3)\n\n@test.lookup\ndef lookup():\n    skip("no network")\n' > "$work/wt.tom"
  m="$(tjsc site/wasm run "$work/wt.tom" --entry=test 2>&1 | grep -v '^Could not open file: ')"   # real jsc's read() prints that on standard error for each std module it looks for beside the program, caught or not (tomato-repl drops it too)
  case "$m" in "ok   adds
FAIL fails
     expected 3, got 2  (raised on line 9)
skip lookup  (no network)
1 passed, 1 failed, 1 skipped
~rc 1") ok "wasm: the entry test runs the @test functions";; *) bad "wasm: the entry test runs the @test functions" "$m";; esac
  m="$(tjsc site/wasm run "$work/wt.tom" --entry=test.adds 2>&1 | grep -v '^Could not open file: ')"
  case "$m" in "ok   adds
1 passed, 0 failed, 0 skipped
~rc 0") ok "wasm: the entry test.adds runs one test";; *) bad "wasm: the entry test.adds runs one test" "$m";; esac
  m="$(tjsc site/wasm run "$work/wt.tom" 2>&1)"
  case "$m" in *"no function is marked @main"*"~rc 1") ok "wasm: a test file without @main is not a program";; *) bad "wasm: a test file without @main is not a program" "$m";; esac
}
t_wasm_config() { # the browser path takes the limits from a tomato.toml given to the compiler (D77g); without one the defaults apply
  cat > "$work/wl.tom" <<'EOF2'
from math import exp
@main
def main():
    try:
        print(len(str(exp(float('1e5000')))) > 0)
    catch OverflowError as e:
        print(e.message, e.id)
    try:
        print(len(f"{float('1e1500'):.1f}"))
    catch OverflowError as e:
        print(e.message, e.id)
EOF2
  printf '[limits]\nexp_bits = 2048\nformat_digits = 1000\n' > "$work/wl.toml"
  m="$(tjsc site/wasm run "$work/wl.tom" 2>&1 | grep -v '^Could not open file: ')"
  case "$m" in "True
1503
~rc 0") ok "wasm: no tomato.toml means the default limits";; *) bad "wasm: no tomato.toml means the default limits" "$m";; esac
  m="$(tjsc site/wasm run "$work/wl.tom" "--config=$work/wl.toml" 2>&1 | grep -v '^Could not open file: ')"
  case "$m" in "the result is too large to calculate: its exponent would have more than 2048 bits E528
the number is too large to write with f: it has more than 1000 digits before the point E529
~rc 0") ok "wasm: the limits come from a tomato.toml given to the compiler";; *) bad "wasm: the limits come from a tomato.toml given to the compiler" "$m";; esac
  printf '[limits]\nexp_bits = 5\n' > "$work/wl.toml"
  m="$(tjsc site/wasm compile "$work/wl.tom" "--config=$work/wl.toml" 2>&1)"
  case "$m" in *"error[E543]: /tomato.toml: limits.exp_bits must be a whole number from 2048 to 2147483647, not 5"*"~rc 1") ok "wasm: a bad tomato.toml is an error";; *) bad "wasm: a bad tomato.toml is an error" "$m";; esac
}
t_wasm_seeds_line() { # the `# seeds:` line is a plain comment to the browser (docs/manifest.md): no project there, so no E622, even for a line that is not valid
  printf '# seeds: me/lib, other/thing>=1.2\n@main\ndef main():\n    print("ok")\n' > "$work/sd.tom"
  m="$(tjsc site/wasm run "$work/sd.tom" 2>&1 | grep -v '^Could not open file: ')"
  case "$m" in "ok
~rc 0") ok "wasm: a # seeds: line is a comment in the browser";; *) bad "wasm: a # seeds: line is a comment in the browser" "$m";; esac
  printf '# seeds: not a seed name\n@main\ndef main():\n    print("ok")\n' > "$work/sd2.tom"
  m="$(tjsc site/wasm run "$work/sd2.tom" 2>&1 | grep -v '^Could not open file: ')"
  case "$m" in "ok
~rc 0") ok "wasm: a bad # seeds: line is a comment in the browser";; *) bad "wasm: a bad # seeds: line is a comment in the browser" "$m";; esac
}
t_wasm_unstable() { # the website's compiler (WebAssembly) gives the same unstable-feature and deprecation warnings as the native one: once for each feature, none when allowed or stable
  for n in errors/unstable_use errors/unstable_dotted errors/unstable_allow errors/unstable_quiet errors/unstable_markers errors/unstable_start deprecated/use deprecated/module deprecated/allow deprecated/quiet; do
    tjsc site/wasm compile "tests/$n.tom" 2> /dev/null | grep '^;! ' | sed 's/^;! //' | grep -v '^ *-->' > "$work/w.$(basename $n)"
    grep -v '^ *-->' "tests/$n.out" > "$work/n.$(basename $n)"
    if cmp -s "$work/w.$(basename $n)" "$work/n.$(basename $n)"; then ok "wasm warnings: $n"; else bad "wasm warnings: $n" "$(diff "$work/w.$(basename $n)" "$work/n.$(basename $n)" | head -6)"; fi
  done
}
t_wasm_site_errors() { r="$(jsc tests/site_errors.js 2>&1)"; [ "$r" = ok ] && ok "website: tomatoErrors keeps the words, escapes them, styles with classes" || bad "website: tomatoErrors" "$r"; }
t_highlighter_lists() { :; }   # ported (dev/tests_misc.tom): dev/test.tom runs it, never this bridge
t_std_public_fields() { :; }   # ported (dev/tests_misc.tom): dev/test.tom runs it, never this bridge
t_wasm_site_editor() { r="$(jsc tests/site_editor.js 2>&1)"; [ "$r" = ok ] && ok "website: editor auto-indent after a colon, backspace and tab" || bad "website: editor auto-indent" "$r"; }
t_wasm_missing() { [ -n "$CI" ] && bad "wasm path" "jsc (macOS) or node is required in CI" || echo "skip: neither jsc nor node is available on this system"; }
if [ -n "$have_js" ]; then
  for name in optional_interface import_as trig_radians wave2_bytes hashlib_browser hmac_vectors struct_ints struct_floats angles angle_lists at_neg_rmul containers compact_lists compact_fuzz open_errors msgpack_file_basics unicode_case list_methods finally inheritance fixed_width text_and_maps modules numbers_rules range_value iter_protocol async_tasks async_toolkit async_sync async_queue_drop generics bigint_ops bigint_ownership bigint_frames bigint_unwind big_karatsuba big_division function_values lambdas sort_stable sort_errors sort_key_cmp cache_lru cache_multi memoize bit_types bit_names builtin_layout text_dict_methods dict_literal_inference dict_keys_any dict_keys_objects dict_keys_forms dict_keys_cycles tuple_for unicode_class mixed_tuples union_show optional_values optional_lookups optional_narrowing optional_narrowing_flow optional_narrowing_assign optional_compound_assign union_narrowing_nests union_narrowing_elif type_is type_is_nests type_is_class type_is_class_nests type_in_old optional_error_paths shadow_functions shadow_print shadow_library shadow_classes shadow_std shadow_locals shadow_core bare_raise bare_raise_async time_module int_ranges range_wide int_to_float fast_ranges tuple_type_args url_parse url_quote html_escape base64_codec hex_codec web_modules datetime_arith datetime_format datetime_parse csv_module textwrap_module statistics_module re_api ospath_text os_browser os_new_browser terminal_browser string_io assert_ok testing_lib testing_diff float_any_size float_floor_mod float_ownership float_loops float_keys float_nests float_library float_limits bytes_type bytes_gaps bytearray_type bytearray_names text_split_words bytes_sized_iterable bytearray_inplace catch_scope interface_text union_narrowing_and union_narrowing_expr optional_container_text unset_variable unset_bool iterable_conversions union_subclass_narrowing; do
    wasm_program "$name"
  done
  spawn_free t_wasm_browser
  spawn_free t_wasm_unstable
  spawn_free t_wasm_sockets
  wasm_neg foreign_runtime_decl "belongs to the runtime and cannot be used here"
  wasm_neg type_mismatch "cannot use '+' with int and str"
  wasm_neg shadow_type_function "'str' is the name of a built-in type, so it cannot be defined here"
  wasm_neg shadow_len_own_signature "argument 1 of 'len' (the parameter 'x') has type str, but int is expected"
  wasm_neg shadow_local_param_called "'len' is a variable, not a function, so it cannot be called"
  wasm_neg shadow_type_param "'str' is the name of a built-in type, so a variable cannot have it"
  wasm_neg bytearray_private_field "the field 'n' is private to class 'bytearray.bytearray'"
  wasm_neg bytearray_private_method "the method '_room' is private to class 'bytearray.bytearray'"
  wasm_neg catch_name_after_try "the name 'e' belongs to a catch block that has ended, so it has no value here"
  wasm_neg fixed_range "300 does not fit in uint[length=8]"
  wasm_neg float_length_32 "float has no length"
  wasm_neg float_length_key "float has no length"
  wasm_neg private_field "the field 'x' is private to class 'C'"
  wasm_neg entry_reserved_bench "uses a name the language reserves"
  wasm_neg entry_reserved_operator_dotted "uses a name the language reserves"
  wasm_neg type_arg_count "'list' does not take several types here"
  wasm_neg type_in_unknown "this type is not supported here"
  wasm_neg is_int_values "cannot use 'is' with int and int"
  wasm_neg is_unrelated_classes "they can never be the same object"
  wasm_neg is_not_exit_assign "is known to be int after the check above"
  wasm_neg is_class_wrong_field "'Dog' has no field 'lives'"
  wasm_neg bad_return "the returned value has type str, but int is expected"
  wasm_neg bytes_literal_non_ascii "a bytes literal holds only ASCII characters"
  wasm_rt bytes_decode_invalid "invalid UTF-8: the byte 0xc3 at position 1" 1
  wasm_neg bytes_literal_capital_b "a bytes literal starts with a lower case b, not B"
  wasm_neg bytearray_bytes_mix "the value has type bytearray, but bytes is expected"
  wasm_rt bytearray_byte_range "a byte must be a whole number from 0 to 255, but this is 256" 1
  wasm_neg trig_needs_angle "argument 1 of 'sin' (the parameter 'a') has type float, but math.Angle is expected"
  wasm_neg math_pow_moved "math has no pow: write base ** exponent"
  wasm_neg math_abs_moved "is built in, and math no longer has its own"
  wasm_neg math_max_qualified "is built in, and math no longer has its own"
  wasm_neg datetime_static_method "the datetime module makes these values with free functions, not methods"
  wasm_neg testing_run_all_private "module 'testing' does not export '_run_all'"
  wasm_rt divide_by_zero "division by zero" 1
  wasm_rt optional_int_none "None where a value is needed" 1
  wasm_rt index "error[E04]: index 5 is out of range for a list of 1 item" 1
  wasm_rt csv_unclosed_quote "a quoted CSV field is not closed" 1
  wasm_rt statistics_empty "statistics needs at least one data point" 1
  wasm_rt error_classes "$(cat tests/runtime/error_classes.out)" 0
  wasm_rt error_class_uncaught "error[E04]: index 5 is out of range for a list of 1 item" 1
  wasm_rt error_std_uncaught "error[E51]:" 1
  wasm_rt datetime_errors "$(cat tests/runtime/datetime_errors.out)" 0
  wasm_rt datetime_overflow "error[E407]: OverflowError: date value out of range" 1
  wasm_rt list_pop_empty "pop from an empty list" 1
  wasm_rt overflow "integer overflow" 1
  wasm_rt dict_missing_key "the key 'b' is not there" 1
  wasm_rt caught "caught boom" 0
  wasm_rt async_lock_deadlock "task 1 is waiting at line 6 for a lock held since line 5" 1
  wasm_rt async_lock_deadlock_task "task 2 is waiting at line 4 for a lock held since line 9" 1
  wasm_rt stack_overflow "stack overflow" 1
  wasm_rt tan_quarter "tan is not defined at 90 deg" 1
  wasm_rt caught_domain "caught sqrt needs a number that is not negative" 0
  for name in round_divmod_any_all text_methods_more math_more fstring_specs; do wasm_program "$name"; done
  wasm_rt partition_empty "partition needs a separator that is not empty" 1
  wasm_rt divmod_zero "division by zero" 1
  wasm_rt factorial_negative "factorial needs a number that is not negative, but got -1" 1
  wasm_rt text_math_caught "$(cat tests/runtime/text_math_caught.out)" 0
  wasm_neg fstring_text_sign "a format spec for text cannot have a sign"
  wasm_neg round_bad_type "round() takes an int or a float, but this is str"
  wasm_rt exp_large "1.970071114017047e+434" 0
  wasm_rt trace_calls "at half (line 10)" 1
  wasm_rt bare_raise_line "error: ValueError: bad value (raised on line 13)" 1
  wasm_rt url_bad_ipv6 "Invalid IPv6 URL" 1
  wasm_rt base64_bad_padding "misplaced padding" 1
  wasm_rt hex_bad_digit "a hex text holds only the digits" 1
  wasm_rt exit_status "pending" 3
  wasm_neg assert_not_bool "a condition has type int, but bool is expected"
  wasm_neg std_float_none_int_none "argument 'timeout' of 'run' has type int | None, but float | None is expected"
  wasm_rt assert_failed "error[E519]: AssertionError: x should be 4, but is 3 (raised on line 3)" 1
  spawn_free t_wasm_test_entry
  spawn_free t_wasm_config
  spawn_free t_wasm_seeds_line
  spawn_free t_wasm_site_errors
  spawn_free t_wasm_repl_import
  spawn_free t_wasm_play_repl
  spawn_free t_wasm_site_editor
else spawn_free t_wasm_missing; fi

t_shell_portability() { :; }   # ported (dev/tests_misc.tom): dev/test.tom runs it, never this bridge
spawn_free t_highlighter_lists
spawn_free t_std_public_fields
spawn_free t_shell_portability

# ---- command line -------------------------------------------------------------------------------------------------------
tool_bin() { # NAME: dev/NAME.tom built once for the whole run (the first test that needs it builds it, the others wait), so each test starts a program instead of compiling it
  tb_d="$shared/tools"; mkdir -p "$tb_d"
  if mkdir "$tb_d/$1.lock" 2> /dev/null; then
    need_install
    if PATH="$shared/home/bin:$PATH" "$shared/home/bin/tomato" build "dev/$1.tom" -o "$tb_d/$1.tmp" --entry main > "$tb_d/$1.log" 2>&1; then mv "$tb_d/$1.tmp" "$tb_d/$1"; else : > "$tb_d/$1.failed"; fi
  fi
  tb_i=0; until [ -x "$tb_d/$1" ] || [ -f "$tb_d/$1.failed" ]; do nap; tb_i=$((tb_i + 1)); [ "$tb_i" -gt 12000 ] && return 1; done
  [ -x "$tb_d/$1" ]
}
need_install() { # waits (up to 10 minutes) for t_install; a job whose install never reported fails instead of waiting for ever
  i=0; until [ -f "$shared/install.rc" ]; do
    nap; i=$((i + 1))
    [ "$i" -gt 12000 ] && { bad "tomato install did not finish"; exit 1; }
  done
}
step() { [ "$part" = "$1" ]; }   # a test that is split in parts runs the checks of its own part: t_cli_modes 2 is the second part of t_cli_modes
# Each job makes its own copies of the small programs the checks use, and waits for the install (t_install, started first).
cli_setup() { need_install; cli_files; }
cli_files() {
  printf 'print(1)\n' > "$work/top.tom"
  printf '@main\ndef main():\n    x = 0\n    print(5 // x)\n' > "$work/dz.tom"
  printf '@main\ndef main():\n    print(tets)\n' > "$work/typo.tom"
  printf '@main\ndef main(a: str, b: str):\n    print("[" + a + "][" + b + "]")\n' > "$work/echo.tom"
  printf '@main\ndef main():\n    print(range(100))\n    print(range(1, 100))\n    print(range(5, 10, 2))\n' > "$work/rangeprint.tom"
  printf '@main\ndef main():\n    half(0)\n\ndef half(n: int) -> int:\n    return 10 // n\n' > "$work/trace.tom"
  printf '@main\ndef main():\n    raise Error("bad")\n' > "$work/raised.tom"
  printf '@main\ndef main():\n    unused = 1\n    print(2)\n' > "$work/warn.tom"
}
t_cli_modes() {
  part="${1:-1}"; cli_setup
  if step 1; then
  [ "$(cat "$shared/install.rc")" = 0 ] && ok "tomato install" || bad "tomato install" "$(tail -5 "$shared/install.log" 2>/dev/null)"
  r="$($t run "$work/top.tom" 2>&1)"; case "$r" in *"put it inside a function marked @main"*) ok "top-level code gives a clear hint";; *) bad "top-level code gives a clear hint" "$r";; esac
  check "version" "Tomato v$(cat VERSION) (compiler written in Tomato)" "$($t version)"
  check "mode debug is readable" "error[E01]: division by zero
  at main (line 4)" "$($t run "$work/dz.tom" 2>&1)"
  check "mode release prints the error on one line" "error[E01]: division by zero (line 4)" "$($t run "$work/dz.tom" --mode release 2>&1)"
  fi; if step 2; then
  check "release keeps caught messages and IDs" "$(cat tests/runtime/error_classes.out)" "$($t run tests/runtime/error_classes.tom --mode release 2>&1)"
  check "open error keeps its message and ID in release" "$(cat tests/expected/open_errors.main.out)" "$($t run tests/programs/open_errors.tom --mode release 2>&1)"
  fi; if step 3; then
  check "uncaught open error has its debug ID" "error[E25]: could not open '/nonexistent_dir_for_tomato/missing.txt': No such file or directory
  at main (line 3)" "$($t run tests/runtime/open_missing.tom 2>&1)"
  check "release: a long message is printed whole on one line" "error[E11]: ValueError: config file missing key $(awk 'BEGIN { for (i = 0; i < 2000; i++) printf "port "; }') (line 5)" "$($t run tests/runtime/release_long_message.tom --mode release 2>&1)"
  check "release: a runtime error keeps its message, and no trace" "error[E01]: division by zero (line 4)" "$($t run tests/runtime/divide_by_zero.tom --mode release 2>&1)"
  check "uncaught open error has its release ID" "error[E25]: could not open '/nonexistent_dir_for_tomato/missing.txt': No such file or directory (line 3)" "$($t run tests/runtime/open_missing.tom --mode release 2>&1)"
  check "an uncaught use of a closed file has its debug ID and line" "error[E547]: I/O operation on a closed file
  at main (line 7)" "$($t run tests/runtime/file_closed_uncaught.tom 2>&1)"
  check "an uncaught use of a closed file has its release ID and line" "error[E547]: I/O operation on a closed file (line 7)" "$($t run tests/runtime/file_closed_uncaught.tom --mode release 2>&1)"
  r="$($t run tests/runtime/std_error_line.tom 2>&1)"
  check "an error raised in std shows the program's line (debug)" "error[E505]: FileNotFoundError: could not list the directory '/nonexistent_dir_for_tomato/': No such file or directory (raised on line 6)" "$(printf '%s\n' "$r" | head -n 1)"
  case "$r" in *"  at os.listdir (line "*"  at main (line 6)") ok "an error raised in std: the trace names the module of each std frame";; *) bad "an error raised in std: the trace names the module of each std frame" "$r";; esac
  check "an error raised in std shows the program's line (release)" "error[E505]: FileNotFoundError: could not list the directory '/nonexistent_dir_for_tomato/': No such file or directory (line 6)" "$($t run tests/runtime/std_error_line.tom --mode release 2>&1)"
  check "an error raised in a built-in written in Tomato shows the program's line, in release too" "error[E391]: ValueError: a byte must be a whole number from 0 to 255, but item 1 is 256 (line 4)" "$($t run tests/runtime/builtin_error_line.tom --mode release 2>&1)"
  fi; if step 4; then
  r="$($t run tests/runtime/msgpack_missing.tom --mode release 2>&1)"
  case "$r" in "error[E25]: IOError: could not open"*"(line "[1-9]*")") ok "load_msgpack open error has its release ID";; *) bad "load_msgpack open error has its release ID" "$r";; esac
  fi; if step 5; then
  r="$($t run tests/runtime/error_std_uncaught.tom --mode release 2>&1)"
  case "$r" in "error[E51]: ValueError: sqrt needs"*"(line "[1-9]*")") ok "release prints a library error ID and line";; *) bad "release prints a library error ID and line" "$r";; esac
  check "mode normal was renamed to release" "error[E281]: the mode 'normal' was renamed to 'release': use --mode release (the old release mode is gone)" "$($t run "$work/dz.tom" --mode normal 2>&1)"
  check "unknown mode is refused" "error[E282]: the mode must be debug or release, not 'fast'" "$($t run "$work/dz.tom" --mode fast 2>&1)"
  fi; if step 6; then
  $t build "$work/dz.tom" -o "$work/dz_rel" --mode release > /dev/null 2>&1; check "build --mode release makes a release binary" "error[E01]: division by zero (line 4)" "$("$work/dz_rel" 2>&1)"
  $t compile "$work/dz.tom" --mode release > "$work/dz_rel.ll" 2>&1
  grep -q tomato_report_uncaught "$work/dz_rel.ll" && ok "compile --mode release works" || bad "compile --mode release works" "$(head -3 "$work/dz_rel.ll")"
  printf 'class Point:\n    x: int = 0\n\nclass MyError(Error):\n    pass\n\n@main\ndef main():\n    p = Point()\n    print(p.x)\n    raise MyError("m")\n' > "$work/names.tom"
  $t compile "$work/names.tom" --mode release > "$work/names_rel.ll" 2>&1
  if grep -q 'c"Point\\00"' "$work/names_rel.ll" || ! grep -q 'c"MyError\\00"' "$work/names_rel.ll"; then bad "release names the error classes (an uncaught error prints its class) and no others"; else ok "release names the error classes (an uncaught error prints its class) and no others"; fi
  if grep -Eq 'br i1 .*label %stop\.[0-9]+, label %ok\.[0-9]+, !prof !1$' "$work/dz_rel.ll" && grep -q '^!1 = !{!"branch_weights", i32 1, i32 10}$' "$work/dz_rel.ll"; then ok "release marks error branches unlikely"; else bad "release marks error branches unlikely"; fi
  $t compile "$work/dz.tom" --mode debug > "$work/dz_debug.ll" 2>&1
  if grep -Eq 'br i1 .*label %stop\.[0-9]+, label %ok\.[0-9]+$' "$work/dz_debug.ll" && ! grep -q '!prof' "$work/dz_debug.ll"; then ok "debug error branches remain unweighted"; else bad "debug error branches remain unweighted"; fi
  if [ -n "$have_js" ]; then
    $t compile tests/runtime/error_classes.tom --mode release > "$work/errors_rel.ll" 2>&1
    r="$(tjsc site/wasm run-ir "$work/errors_rel.ll" 2> "$work/errors_rel.err")"
    check "wasm interpreter runs weighted error branches" "$(cat tests/runtime/error_classes.out)" "$r"
    grep -q '^~rc 0$' "$work/errors_rel.err" && ok "weighted wasm run succeeds" || bad "weighted wasm run succeeds" "$(cat "$work/errors_rel.err")"
  fi
  fi
}
# release links with LTO and an inlined runtime: the same programs must print exactly what debug mode prints
t_cli_release_like_debug() { cli_setup; check "release mode runs $1 like debug" "$(cat "tests/expected/$1.main.out")" "$($t run "tests/programs/$1.tom" --mode release --no-warnings 2>&1)"; }
t_cli_no_lto() { # release with a clang whose linker has no LLVM plugin (-flto fails when linking): clang merges the runtime into the program instead
  cli_setup
  mkdir -p "$work/nolto"; printf '#!/bin/sh\ncase " $* " in *" -flto "*) case " $* " in *" -c "*) ;; *) exit 1 ;; esac ;; esac\nexec "%s" "$@"\n' "$(command -v clang)" > "$work/nolto/clang"; chmod +x "$work/nolto/clang"
  m=release; PATH="$work/nolto:$PATH" $t run tests/programs/int_fast_paths.tom --mode "$m" > "$work/out" 2> "$work/err"
  check "without link-time optimisation in the linker ($m)" "$(cat tests/expected/int_fast_paths.main.out)" "$(cat "$work/out")"
  check "LTO fallback is visible ($m)" 'warning: LTO link failed; using clang bitcode merge instead (release programs are 2 to 3 times slower)' "$(head -1 "$work/err")"
  # Also force the merge to fail: the plain link must announce its loss of cross-module optimization.
  printf '#!/bin/sh\ncase " $* " in *" -mlink-bitcode-file "*) exit 1 ;; *" -flto "*) case " $* " in *" -c "*) ;; *) exit 1 ;; esac ;; esac\nexec "%s" "$@"\n' "$(command -v clang)" > "$work/nolto/clang"
  PATH="$work/nolto:$PATH" $t run tests/programs/int_fast_paths.tom --mode "$m" > "$work/out" 2> "$work/err"
  check "plain link output ($m)" "$(cat tests/expected/int_fast_paths.main.out)" "$(cat "$work/out")"
  check "plain link warning ($m)" 'warning: LTO link failed; linking without cross-module optimization (release programs are 2 to 3 times slower)' "$(head -1 "$work/err")"
}
t_cli_require_lto() { # Release gate: the real Tomato build must take the successful LTO link path.
  [ "${TOMATO_TEST_REQUIRE_LTO:-0}" = 1 ] || return 0
  cli_setup; mkdir -p "$work/spy"
  printf '#!/bin/sh\ncase " $* " in *" -flto "*) case " $* " in *" -c "*) ;; *) echo link >> "%s/lto-links" ;; esac ;; esac\nexec "%s" "$@"\n' "$work" "$(command -v clang)" > "$work/spy/clang"
  chmod +x "$work/spy/clang"
  for m in release; do   # (debug mode does not use LTO: t_cli_debug_link)
    rm -f "$work/lto-links" "$work/lto-program"
    PATH="$work/spy:$PATH" $t build tests/programs/int_fast_paths.tom --mode "$m" -o "$work/lto-program" > "$work/out" 2> "$work/err"
    if [ -x "$work/lto-program" ] && [ -s "$work/lto-links" ] && [ ! -s "$work/err" ]; then ok "Tomato $m build used LTO"; else bad "Tomato $m build used LTO" "$(cat "$work/err")"; fi
  done
}
t_cli_debug_link() { # debug mode links without LTO: the inline fast paths (runtime/tomato_inline.ll) are put in front of the program and its calls renamed
  cli_setup; mkdir -p "$work/spy"
  printf '#!/bin/sh\nfor a in "$@"; do case "$a" in *.inl.ll) cp "$a" "%s/merged.ll"; [ -n "$FAIL_INLINE" ] && exit 1 ;; esac; done\necho "$*" >> "%s/args"\nexec "%s" "$@"\n' "$work" "$work" "$(command -v clang)" > "$work/spy/clang"
  chmod +x "$work/spy/clang"
  PATH="$work/spy:$PATH" $t run tests/programs/int_fast_paths.tom > "$work/out" 2> "$work/err"
  check "debug link: the program runs right" "$(cat tests/expected/int_fast_paths.main.out)" "$(cat "$work/out")"
  check "debug link: no warning" "" "$(cat "$work/err")"
  check "debug link: no LTO and no bitcode merge" "0" "$(grep -c -e '-flto' -e 'mlink-bitcode' "$work/args")"
  check "debug link: the inline fast paths are in the program" "yes" "$(grep -q '^define internal i64 @tomato_inl_int_add_c' "$work/merged.ll" && grep -q 'call i64 @tomato_inl_int_sub_c(' "$work/merged.ll" && echo yes)"
  check "debug link: the program no longer calls the runtime's own copies" "0" "$(grep -v '^  *%.* = call i64 @tomato_int_[a-z0-9_]*_c(i64 %x, i64 %y, i32 %m)$' "$work/merged.ll" | grep -c 'call i64 @tomato_int_\(add\|sub\|mul\)_c(')"
  rm -f "$work/merged.ll"
  FAIL_INLINE=1 PATH="$work/spy:$PATH" $t run tests/programs/int_fast_paths.tom > "$work/out" 2> "$work/err"
  check "debug link: without the inline fast paths the program still runs right" "$(cat tests/expected/int_fast_paths.main.out)" "$(cat "$work/out")"
  check "debug link: ... and says so" "warning: the inline fast paths could not be used; linked without them (slower)" "$(sed -n 1p "$work/err")"
  # text that looks like a call of a runtime function, inside string constants, must not be renamed (it made clang reject the merged program,
  # and the build fell back to the link without the inline copies)
  cat > "$work/inl_strings.tom" <<'EOS'
@main
def main():
    print('call void @tomato_retain(ptr')
    print('x @tomato_x(1) and @tomato_int_add_c(2) "q" @tomato_retain(')
    n = 0
    for i in range(3):
        n += i
    print(f'@tomato_int_dup({n})')
EOS
  rm -f "$work/merged.ll" "$work/args"
  PATH="$work/spy:$PATH" $t run "$work/inl_strings.tom" > "$work/out" 2> "$work/err"
  check "debug link: a program with @tomato_ text in strings runs right" "$(printf 'call void @tomato_retain(ptr\nx @tomato_x(1) and @tomato_int_add_c(2) "q" @tomato_retain(\n@tomato_int_dup(3)')" "$(cat "$work/out")"
  check "debug link: ... without a warning" "" "$(cat "$work/err")"
  check "debug link: ... the strings are kept as written, the calls are renamed" "yes" "$(grep -q 'c"call void @tomato_retain(ptr' "$work/merged.ll" && ! grep -q 'c".*@tomato_inl_' "$work/merged.ll" && grep -q 'call i64 @tomato_inl_int_add_c(' "$work/merged.ll" && echo yes)"
}
t_cli_inline_paths() { # the inline copies must do what the runtime's functions do: programs about the edges of the small number range, in the debug link
  cli_setup; check "debug link runs $1 like the plain link" "$(cat "tests/expected/$1.main.out")" "$($t run "tests/programs/$1.tom" --no-warnings 2>&1)"
}
t_cli_runtime_cache() { # the compiled runtime is kept in the cache folder: a hit, a miss for every change of key, concurrent runs, no cache
  # three parts, each with a cache folder of its own: 1 the entries (a hit, release is another entry), 2 the changes of the key (the runtime
  # source, the clang version), 3 concurrent runs and no cache. They use a copy of the command that the compiler built above completes
  # (the same layout as dev/bench.tom makes), not the installed one: the test is about the cache, and need not wait for the install
  part="${1:-1}"; cli_files
  h="$work/h"; mkdir -p "$h/bin"; cp "$shared/c1/tomato" "$h/bin/tomato"; ln -s tomato "$h/bin/tomatoc"; cp -R runtime std VERSION "$h/"   # a copy whose runtime the test may change
  mkdir -p "$work/spy"; real="$(command -v clang)"
  # a clang that logs each compile of an object (-c) and, with FAKE_CLANG_VERSION, reports another version
  printf '#!/bin/sh\ncase " $* " in *" -c "*) echo "$*" >> "%s/compiles" ;; esac\n[ -n "$FAKE_CLANG_VERSION" ] && [ "$1" = --version ] && { echo "$FAKE_CLANG_VERSION"; exit 0; }\nexec "%s" "$@"\n' "$work" "$real" > "$work/spy/clang"; chmod +x "$work/spy/clang"
  export TOMATO_CACHE_DIR="$work/cache"; PATH="$work/spy:$PATH"
  r() { $h/bin/tomato run "$work/echo.tom" main a b "$@"; }   # (a program with arguments: --mode goes before them)
  compiles() { [ -f "$work/compiles" ] && wc -l < "$work/compiles" | tr -d ' ' || echo 0; }
  files() { ls "$work/cache" 2>/dev/null | grep -c '^rt-'; }
  want="[a][b]"
  if step 1; then
  check "runtime cache: a first run is right" "$want" "$(r 2>&1)"
  check "runtime cache: a first run compiles the runtime once and stores it" "1 1" "$(compiles) $(files)"
  ino="$(ls -i "$work/cache"/rt-* | cut -d' ' -f1)"
  check "runtime cache: a second run is right" "$want" "$(r 2>&1)"
  check "runtime cache: a second run is a hit (no compile, the file is not replaced)" "1 1 $ino" "$(compiles) $(files) $(ls -i "$work/cache"/rt-* | cut -d' ' -f1)"
  $h/bin/tomato build "$work/echo.tom" -o "$work/echo_d" > /dev/null 2>&1; check "runtime cache: build uses the same entry" "1 1" "$(compiles) $(files)"
  check "runtime cache: a built program runs" "$want" "$("$work/echo_d" main a b 2>&1)"
  check "runtime cache: release is another entry" "$want" "$($h/bin/tomato run --mode release "$work/echo.tom" main a b 2>&1)"
  check "runtime cache: release compiled the runtime once more" "2 2" "$(compiles) $(files)"
  $h/bin/tomato run --mode release "$work/echo.tom" main a b > /dev/null 2>&1; check "runtime cache: release hits too" "2 2" "$(compiles) $(files)"
  fi; if step 2; then
  r > /dev/null 2>&1; c0="$(compiles)"; f0="$(files)"   # (this part starts from one stored entry)
  printf '\n/* a change to the runtime */\n' >> "$h/runtime/tomato_rt.c"
  check "runtime cache: a changed runtime source is right" "$want" "$(r 2>&1)"
  check "runtime cache: a changed runtime source is a miss with its own entry" "$((c0 + 1)) $((f0 + 1))" "$(compiles) $(files)"
  check "runtime cache: another clang version is a miss with its own entry" "$want" "$(FAKE_CLANG_VERSION='clang version 0.0 (fake)' r 2>&1)"
  check "runtime cache: another clang version compiled once more" "$((c0 + 2)) $((f0 + 2))" "$(compiles) $(files)"
  fi; if step 3; then
  # concurrent runs on an empty cache: all right, one entry, no leftover temporary file, and the entry is whole (the next run hits)
  rm -rf "$work/cache"; : > "$work/compiles"; k=0; : > "$work/conc.out"
  while [ $k -lt 8 ]; do ( r > "$work/conc.$k" 2>&1 ) & k=$((k + 1)); done; wait
  k=0; bad_runs=0; while [ $k -lt 8 ]; do [ "$(cat "$work/conc.$k")" = "$want" ] || bad_runs=$((bad_runs + 1)); k=$((k + 1)); done
  check "runtime cache: 8 concurrent runs on an empty cache are all right" "0" "$bad_runs"
  check "runtime cache: concurrent runs leave one entry and no temporary file" "1 0" "$(files) $(ls -A "$work/cache" | grep -c '^\.tmp\.')"
  n0="$(compiles)"; r > /dev/null 2>&1; check "runtime cache: the entry the concurrent runs left is whole (a hit)" "$n0" "$(compiles)"
  fi; if step 4; then
  $h/bin/tomato build "$work/echo.tom" -o "$work/echo_d" > /dev/null 2>&1
  # no cache: off, and a folder that cannot be made (a file is in the way); both still run, and nothing is stored
  rm -rf "$work/cache"; check "runtime cache: TOMATO_CACHE=off still runs" "$want" "$(TOMATO_CACHE=off r 2>&1)"
  check "runtime cache: TOMATO_CACHE=off stores nothing" "0" "$(files)"
  : > "$work/notdir"; check "runtime cache: an unusable cache folder still runs" "$want" "$(TOMATO_CACHE_DIR="$work/notdir/x" r 2>&1)"
  check "runtime cache: the program is the same with and without the cache" "$(TOMATO_CACHE=off $h/bin/tomato build "$work/echo.tom" -o "$work/e_off" >/dev/null 2>&1; "$work/e_off" main a b 2>&1)" "$("$work/echo_d" main a b 2>&1)"
  fi
}
t_cli_build_keeps_source() { # tomato build of a file without .tom (or -o naming the source) must not overwrite the source
  cli_setup; mkdir -p "$work/bk"; printf '@main\ndef main():\n    print(7)\n' > "$work/bk/noext"; cp "$work/bk/noext" "$work/bk/p q.tom"
  (cd "$work/bk" && $t build noext > /dev/null 2>&1); r1=$?
  $t build "$work/bk/p q.tom" -o "$work/bk/p q.tom" > /dev/null 2>&1; r2=$?
  check "build refuses to overwrite its own source" "1 1 2" "$r1 $r2 $(cat "$work/bk/noext" "$work/bk/p q.tom" | grep -c 'print(7)')"
}
t_cli_release_no_leak() { cli_setup; $t build tests/programs/cycle.tom -o "$work/cyc_rel" --mode release > /dev/null 2>&1; check "release mode does not print a leak report" "$(cat tests/expected/cycle.main.out)" "$("$work/cyc_rel" 2>&1)"; }
t_cli_explain() {
  cli_setup
  check "explain decodes a release code" "error[E01]: ZeroDivisionError: division by zero" "$($t explain E01:4 "$work/dz.tom" 2>&1 | head -1)"
  check "explain shows the source line like a compile error" "error[E01]: ZeroDivisionError: division by zero
 --> $work/dz.tom:4
  |
4 |     print(5 // x)
  |     ^^^^^^^^^^^^^" "$($t explain E01:4 "$work/dz.tom")"
  check "explain decodes an id without a file" "error[E04]: IndexError: index out of range" "$($t explain E04)"
  check "explain accepts an ID with no source location" "error[E350]: RuntimeError: stack overflow: a function calls itself too deeply" "$($t explain E350:0 "$work/dz.tom")"
  check "explain rejects a malformed source line" "1" "$($t explain 'E04:4abc' "$work/dz.tom" >/dev/null 2>&1; echo $?)"
  check "run with inputs" "17 True" "$($t run examples/args.tom prime 17)"
  check "run with inputs and *args" "$(printf '8 2 True\nb\nc')" "$($t run tests/programs/sys_args.tom main 7 b c)"
  printf '@main\ndef main(n: int = 3):\n    print(n)\n' > "$work/bigin.tom"
  check "a big number given to an input with a default is freed" "99999999999999999999999" "$($t run "$work/bigin.tom" main 99999999999999999999999 2>&1)"
  check "--version is version" "$($t version)" "$($t --version)"
  case "$($t help)" in *"tomato explain"*"tomato version"*) ok "help lists every command";; *) bad "help lists every command" "$($t help)";; esac
  check "explain says when the line is not in the file" "error[E01]: ZeroDivisionError: division by zero
  (line 999 is past the end of $work/dz.tom: is this the file the program was built from?)" "$($t explain E01:999 "$work/dz.tom")"
  check "unknown command exits 2" "2" "$($t wghwrltghs >/dev/null 2>&1; echo $?)"
}
t_cli_config() { # [limits] in tomato.toml and the user's config.toml (D77g): found by tomato, read by the compiler, written into the program
  cli_setup
  P="$work/proj"; mkdir -p "$P/sub/deep" "$work/uh"
  cat > "$P/sub/deep/lim.tom" <<'EOF2'
from math import exp
@main
def main():
    try:
        print(len(str(exp(float('1e5000')))) > 0)
    catch OverflowError as e:
        print(e.message, e.id)
    try:
        print(len(f"{float('1e1500'):.1f}"))
    catch OverflowError as e:
        print(e.message, e.id)
    try:
        print(len(str(float('1e5000') ** float('1e5000'))) > 0)
    catch OverflowError as e:
        print(e.message, e.id)
EOF2
  here="$(cd "$P" && pwd -P)"
  noconf() { TOMATO_HOME="$work/uh" "$@"; }
  check "config: no files, the built-in defaults" "project file: none found
user file: none found
limits.exp_bits = 65536  (built-in default)
limits.format_digits = 100000  (built-in default)" "$(cd "$P" && noconf $t config)"
  check "config: with no limits set the program prints as before" "True
1503
True" "$(noconf $t run "$P/sub/deep/lim.tom")"
  noconf $t compile "$P/sub/deep/lim.tom" 2>&1 | grep -q tomato_set_limits && bad "config: default limits add nothing to the IR" || ok "config: default limits add nothing to the IR"
  printf '[limits]\nexp_bits = 2048\nformat_digits = 1_000\n' > "$P/tomato.toml"
  check "config: the nearest tomato.toml is found from a parent folder" "project file: $here/tomato.toml
user file: none found
limits.exp_bits = 2048  ($here/tomato.toml)
limits.format_digits = 1000  ($here/tomato.toml)" "$(noconf $t config "$P/sub/deep/lim.tom")"
  want="the result is too large to calculate: its exponent would have more than 2048 bits E528
the number is too large to write with f: it has more than 1000 digits before the point E529
the result is too large to calculate: its exponent would have more than 2048 bits E528"
  check "config: run uses the project limits (E528 and E529 say the number)" "$want" "$(noconf $t run "$P/sub/deep/lim.tom")"
  check "config: release mode uses them too" "$want" "$(noconf $t run "$P/sub/deep/lim.tom" --mode release)"
  noconf $t build "$P/sub/deep/lim.tom" -o "$work/lim_bin" > /dev/null 2>&1; rm "$P/tomato.toml"
  check "config: a built program keeps its limits and reads no file" "$want" "$("$work/lim_bin")"
  printf '[limits]\nexp_bits = 4096\nformat_digits = 7000\n' > "$work/uh/config.toml"
  printf '# a seed manifest too\n[seed]\nname = "a.example/x"\nversion = "1.0.0"\ntomato = "0.51"\n\n[limits]\nformat_digits = 9000\n' > "$P/sub/tomato.toml"
  check "config: the project file overrides the user's file, setting by setting; other tables are left alone" "project file: $here/sub/tomato.toml
user file: $work/uh/config.toml
limits.exp_bits = 4096  ($work/uh/config.toml)
limits.format_digits = 9000  ($here/sub/tomato.toml)
seed: a.example/x 1.0.0 (needs Tomato 0.51 or newer)" "$(TOMATO_HOME="$work/uh" $t config "$P/sub/deep/lim.tom")"
  rm "$P/sub/tomato.toml"; printf '[limits]\nformat_digits = 1000\n' > "$work/uh/config.toml"
  check "config: the user's file alone (the other limit stays at its default)" "True
the number is too large to write with f: it has more than 1000 digits before the point E529
True" "$(TOMATO_HOME="$work/uh" $t run "$P/sub/deep/lim.tom")"
  rm -f "$work/uh/config.toml"
  badcfg() { printf '%s' "$2" > "$P/tomato.toml"; r="$(noconf $t run "$P/sub/deep/lim.tom" 2>&1)"; rc=$?; check "config: $1" "$3
1" "$r
$rc"; }
  badcfg "a limit below what a double reaches is refused" '[limits]
exp_bits = 100
' "error[E543]: $here/tomato.toml: limits.exp_bits must be a whole number from 2048 to 2147483647, not 100"
  badcfg "a limit above what the runtime can build is refused" '[limits]
format_digits = 2147483648
' "error[E543]: $here/tomato.toml: limits.format_digits must be a whole number from 1000 to 2147483647, not 2147483648"
  badcfg "a limit that is not an integer is refused" '[limits]
format_digits = "many"
' "error[E543]: $here/tomato.toml: limits.format_digits must be a whole number from 1000 to 2147483647, not \"many\""
  badcfg "an unknown setting is an error" '[limits]
exp_bit = 5000
' "error[E542]: $here/tomato.toml: unknown setting limits.exp_bit (the settings are exp_bits and format_digits)"
  badcfg "limits must be a table" 'limits = 5
' "error[E541]: $here/tomato.toml: limits must be a table ([limits]), not an integer"
  r="$(printf '[limits\n' > "$P/tomato.toml"; noconf $t config "$P/sub/deep/lim.tom" 2>&1)"
  case "$r" in "error[E540]: the configuration file $here/tomato.toml is not valid TOML: "*) ok "config: text that is not TOML is an error naming the file";; *) bad "config: text that is not TOML is an error naming the file" "$r";; esac
  rm -f "$P/tomato.toml"; printf '[limits]\n' > "$work/uh/config.toml"; chmod 000 "$work/uh/config.toml"
  if [ ! -r "$work/uh/config.toml" ]; then   # (not when the tests run as root, which reads anything)
    r="$(noconf $t config "$P/sub/deep/lim.tom" 2>&1)"
    case "$r" in "error[E539]: the configuration file $work/uh/config.toml cannot be read: "*) ok "config: a file that cannot be read is an error naming the file";; *) bad "config: a file that cannot be read is an error naming the file" "$r";; esac
  fi
  check "explain knows the configuration errors" "error[E543]: ConfigError: {}: limits.{} must be a whole number from {} to {}, not {}" "$($t explain E543)"
  case "$($t help)" in *"tomato config [FILE]"*) ok "tomato help lists the config command";; *) bad "tomato help lists the config command" "$($t help)";; esac
}
t_cli_manifest() { # the strict reader of tomato.toml (D92a, D92b, D95a): tables, keys, errors with ids, the `tomato` minimum, `tomato config`
  cli_setup
  P="$work/mproj"; mkdir -p "$P/sub" "$work/uh"
  printf '@main\ndef main():\n    print(1)\n' > "$P/sub/prog.tom"
  here="$(cd "$P" && pwd -P)"
  noconf() { TOMATO_HOME="$work/uh" "$@"; }
  head='[project]
name = "demo"
version = "0.3.0"
tomato = "0.51"
'
  printf '%s' "$head" > "$P/tomato.toml"
  check "manifest: a project manifest is accepted" "1" "$(noconf $t run "$P/sub/prog.tom" 2>&1)"
  check "manifest: tomato config names the kind, the name, the version and the compiler it needs" "project file: $here/tomato.toml
user file: none found
limits.exp_bits = 65536  (built-in default)
limits.format_digits = 100000  (built-in default)
project: demo 0.3.0 (needs Tomato 0.51 or newer)" "$(noconf $t config "$P/sub/prog.tom")"
  printf '[seed]\nname = "acme.example/demo"\nversion = "1.0.0-rc.1"\ntomato = "0.51.0"\n' > "$P/tomato.toml"
  check "manifest: a seed manifest is accepted; config shows it" "seed: acme.example/demo 1.0.0-rc.1 (needs Tomato 0.51.0 or newer)" "$(noconf $t config "$P/sub/prog.tom" | tail -n 1)"
  printf '[limits]\nexp_bits = 4096\n' > "$P/tomato.toml"
  check "manifest: a settings-only file (D77g) is still accepted" "1" "$(noconf $t run "$P/sub/prog.tom" 2>&1)"
  badman() { printf '%s' "$2" > "$P/tomato.toml"; r="$(noconf $t run "$P/sub/prog.tom" 2>&1)"; check "manifest: $1" "$3" "$r"; }
  badman "an unknown table is an error, so a typo is caught" '[sedes]
' "error[E555]: $here/tomato.toml:1: unknown table [sedes] (the tables are project, seed, seeds, test-seeds, seed-store, build, limits; every setting is in a table)"
  badman "a key outside every table is an error" 'name = "x"
' "error[E555]: $here/tomato.toml:1: unknown key name (the tables are project, seed, seeds, test-seeds, seed-store, build, limits; every setting is in a table)"
  badman "a project and a seed together" "$head"'[seed]
name = "a.example/x"
version = "1.0.0"
tomato = "0.51"
' "error[E556]: $here/tomato.toml:5: the file has both [project] and [seed]: a folder is a project (a program that uses seeds) or a seed (a package), not both"
  badman "an unknown key in [project]" "$head"'license = "MIT"
' "error[E558]: $here/tomato.toml:5: unknown setting project.license (the settings of [project] are name, version, tomato)"
  badman "a missing setting" '[project]
name = "demo"
version = "0.3.0"
' "error[E557]: $here/tomato.toml:1: [project] needs the setting tomato"
  badman "a version needs three numbers" '[project]
name = "demo"
version = "0.3"
tomato = "0.51"
' "error[E560]: $here/tomato.toml:3: project.version is \"0.3\", which is not a version: it needs three numbers, MAJOR.MINOR.PATCH, such as 1.2.0"
  badman "a seed name needs an owner" '[seed]
name = "json5"
version = "1.0.0"
tomato = "0.51"
' "error[E561]: $here/tomato.toml:2: seed.name \"json5\" is not a seed name: a seed name is owner/name with exactly one slash"
  badman "a git seed in a seed is refused" '[seed]
name = "a.example/x"
version = "1.0.0"
tomato = "0.51"
[seeds]
"b.example/y" = { git = "https://h/y.git", rev = "abc" }
' "error[E563]: $here/tomato.toml:6: seeds.\"b.example/y\" is a git seed, and only a project can use those: a seed can use only registered seeds, written as \"1.2.0\""
  badman "[seeds] without a project or a seed" '[seeds]
"b.example/y" = "1.0.0"
' "error[E567]: $here/tomato.toml:1: [seeds] needs a [project] table (a program) or a [seed] table (a package) in the same file"
  badman "the build mode is checked" "$head"'[build.test]
mode = "fast"
' "error[E565]: $here/tomato.toml:6: build.test.mode must be \"debug\" or \"release\", not \"fast\""
  badman "build.target is reserved" "$head"'[build]
target = "wasm"
' "error[E566]: $here/tomato.toml:6: build.target is reserved for a later version and cannot be set yet"
  badman "an unknown build setting" "$head"'[build]
flags = []
' "error[E558]: $here/tomato.toml:6: unknown setting build.flags (the settings of [build] are mode and output, and a table [build.ENTRY] sets them for one entry)"
  badman "a [seeds.ENTRY] table is refused and points at [test-seeds] (D94b)" "$head"'[seeds.test]
"a.example/x" = "1.0.0"
' "error[E590]: $here/tomato.toml:5: [seeds.test] is not allowed: a table in [seeds] names a seed with a slash, \"owner/name\"; seeds used only by tests go in [test-seeds], the one table for them"
  badman "a [test-seeds] table below it is refused too" "$head"'[test-seeds.x]
"a.example/x" = "1.0.0"
' "error[E590]: $here/tomato.toml:5: [test-seeds.x] is not allowed: a table in [test-seeds] names a seed with a slash, \"owner/name\"; seeds used only by tests go in [test-seeds], the one table for them"
  badman "[test-seeds] needs a project or a seed" '[test-seeds]
"a.example/x" = "1.0.0"
' "error[E567]: $here/tomato.toml:1: [test-seeds] needs a [project] table (a program) or a [seed] table (a package) in the same file"
  badman "[test-seeds] takes seeds, not other keys" "$head"'[test-seeds]
foo = "1.0.0"
' "error[E555]: $here/tomato.toml:6: unknown key \"foo\" in [test-seeds]: a seed is written \"owner/name\" with a slash"
  printf '%s[test-seeds]\n"a.example/x" = "1.0.0"\n' "$head" > "$P/tomato.toml"
  check "manifest: a manifest with [test-seeds] is accepted" "1" "$(noconf $t run "$P/sub/prog.tom" 2>&1)"
  rm -f "$P/tomato.toml"
  badman "a minimum compiler version newer than this one stops the build" '[project]
name = "demo"
version = "0.3.0"
tomato = "9.1"
' "error[E562]: $here/tomato.toml:4: this needs Tomato 9.1 or newer, and this is Tomato $(cat VERSION)
  = help: install a newer release with \`tomato update\`"
  badman "a minimum equal to this compiler passes" "[project]
name = \"demo\"
version = \"0.3.0\"
tomato = \"$(cat VERSION)\"
" "1"
  check "manifest: the file is checked by every command, config included" "error[E555]: $here/tomato.toml:1: unknown table [x] (the tables are project, seed, seeds, test-seeds, seed-store, build, limits; every setting is in a table)" "$(printf '[x]\n' > "$P/tomato.toml"; noconf $t config "$P/sub/prog.tom" 2>&1)"
  check "manifest: so is compile" "error[E555]: $here/tomato.toml:1: unknown table [x] (the tables are project, seed, seeds, test-seeds, seed-store, build, limits; every setting is in a table)" "$(noconf $t compile "$P/sub/prog.tom" 2>&1)"
  check "explain knows the manifest errors" "error[E555]: ConfigError: {}: unknown {} {} (the tables are {}; every setting is in a table)" "$($t explain E555)"
  check "tomato help lists the seed commands" "14" "$($t help | grep -c 'tomato seed ')"
}
t_cli_build_tables() { # [build] and [build.ENTRY] (D92c): mode and output, the flags win, a seed's [build] is ignored
  cli_setup
  P="$work/bproj"; mkdir -p "$P/sub" "$work/uh"
  here="$(cd "$P" && pwd -P)"
  noconf() { TOMATO_HOME="$work/uh" "$@"; }
  # a program that fails: debug mode says what and where, release mode prints the same on one line, with no trace
  printf '@main\ndef main():\n    print(1)\n\n@crash\ndef crash():\n    raise ValueError("boom")\n\n@other\ndef other():\n    raise ValueError("boom")\n\n@test\ndef a_test():\n    assert 1 + 1 == 2\n' > "$P/sub/prog.tom"
  head='[project]
name = "demo"
version = "0.3.0"
tomato = "0.51"
'
  mode_of() { case "$("$@" 2>&1)" in "error[E"[0-9]*"]: "*" (line "[0-9]*")") echo release ;; "error: ValueError: boom"*) echo debug ;; *) echo other ;; esac; }
  printf '%s' "$head" > "$P/tomato.toml"
  check "build tables: no [build] means debug" "debug" "$(mode_of noconf $t run "$P/sub/prog.tom" crash)"
  printf '%s[build]\nmode = "release"\n' "$head" > "$P/tomato.toml"
  check "build tables: [build] mode release applies to run" "release" "$(mode_of noconf $t run "$P/sub/prog.tom" crash)"
  check "build tables: --mode debug wins over the file" "debug" "$(mode_of noconf $t run --mode debug "$P/sub/prog.tom" crash)"
  printf '%s[build]\nmode = "debug"\n' "$head" > "$P/tomato.toml"
  check "build tables: --mode release wins over a debug file" "release" "$(mode_of noconf $t run --mode release "$P/sub/prog.tom" crash)"
  printf '%s[build]\nmode = "release"\n[build.crash]\nmode = "debug"\n' "$head" > "$P/tomato.toml"
  check "build tables: [build.ENTRY] overrides [build] for that entry" "debug release" "$(mode_of noconf $t run "$P/sub/prog.tom" crash) $(mode_of noconf $t run "$P/sub/prog.tom" other)"
  check "build tables: build takes --entry the same way" "wrote e1" "$(cd "$P" && noconf $t build sub/prog.tom --entry crash -o e1 2>&1)"
  printf '%s[build]\nmode = "release"\n[build.test]\nmode = "debug"\n' "$head" > "$P/tomato.toml"
  r="$(noconf $t test "$P/sub/prog.tom" 2>&1)"
  case "$r" in "ok   $P/sub/prog.tom  (1 passed)"*"tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok") ok "build tables: tomato test reads [build.test]";; *) bad "build tables: tomato test reads [build.test]" "$r";; esac
  r="$(noconf $t test --mode release "$P/sub/prog.tom" 2>&1)"
  case "$r" in *"(1 passed)"*"tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok") ok "build tables: tomato test --mode release still runs";; *) bad "build tables: tomato test --mode release still runs" "$r";; esac
  # output
  printf '%s[build]\noutput = "out/app"\n[build.crash]\noutput = "/dev/null/never"\n' "$head" > "$P/tomato.toml"
  r="$(noconf $t build "$P/sub/prog.tom" 2>&1)"
  check "build tables: [build] output is relative to the manifest's folder and its folder is made" "wrote $here/out/app" "$(echo "$r" | sed "s#$work/bproj#$here#")"
  check "build tables: the program is there and runs" "1" "$("$P/out/app" 2>&1)"
  rm -rf "$P/out"
  r="$(cd "$work" && noconf $t build "$P/sub/prog.tom" -o "$work/other_app" 2>&1)"
  check "build tables: -o wins over output" "wrote other_app" "$r"
  ln -s "$work" "$work.link"; r="$(cd "$work" && noconf $t build "$P/sub/prog.tom" -o "$work.link/other_app2" 2>&1)"; rm -f "$work.link"
  check "build tables: -o through a link to the current folder is shown as below it" "wrote other_app2" "$r"
  [ ! -e "$P/out" ] && ok "build tables: -o leaves the output folder alone" || bad "build tables: -o leaves the output folder alone"
  r="$(noconf $t run "$P/sub/prog.tom" 2>&1)"
  check "build tables: run ignores output" "1" "$r"
  # a seed's [build] is read and ignored; a bad one is still an error
  printf '[seed]\nname = "acme.example/demo"\nversion = "1.0.0"\ntomato = "0.51"\n[build]\nmode = "release"\n' > "$P/tomato.toml"
  check "build tables: [build] of a seed is ignored" "debug" "$(mode_of noconf $t run "$P/sub/prog.tom" crash)"
  check "build tables: tomato config says so" "build: ignored, the [build] of a seed is not read" "$(noconf $t config "$P/sub/prog.tom" | tail -n 1)"
  printf '[limits]\n[build]\nmode = "release"\n' > "$P/tomato.toml"
  check "build tables: a settings-only file applies [build]" "release" "$(mode_of noconf $t run "$P/sub/prog.tom" crash)"
  check "build tables: tomato config shows the top [build] table" "build.mode = release  ($here/tomato.toml)" "$(noconf $t config "$P/sub/prog.tom" | tail -n 1)"
  check "build tables: tomato compile prints no settings comment" "0" "$(noconf $t compile "$P/sub/prog.tom" | grep -c '^;%')"
  # build and test honor the mode (D92c item 3), the flags win, the dotted-prefix rule holds, a seed's folder ignores [build]
  printf '@main\ndef main():\n    print(1)\n\n@oth.x\ndef x():\n    raise ValueError("boom")\n\n@grp.one\ndef one():\n    raise ValueError("boom")\n\n@grp.two\ndef two():\n    raise ValueError("boom")\n\n@test.t\ndef t():\n    assert 1 + 1 == 2\n' > "$P/sub/dot.tom"
  printf '%s[build]\nmode = "release"\n' "$head" > "$P/tomato.toml"
  noconf $t build "$P/sub/dot.tom" -o "$work/b_rel" > /dev/null 2>&1
  check "build tables: build uses [build] mode (the built program prints the release error line)" "release" "$(mode_of "$work/b_rel" grp.one)"
  noconf $t build "$P/sub/dot.tom" -o "$work/b_dbg" --mode debug > /dev/null 2>&1
  check "build tables: build --mode debug wins over [build] mode release" "debug" "$(mode_of "$work/b_dbg" grp.one)"
  printf '%s[build]\nmode = "release"\n[build.grp]\nmode = "debug"\n' "$head" > "$P/tomato.toml"
  check "build tables: [build.grp] applies to grp.one (the dotted-prefix rule)" "debug" "$(mode_of noconf $t run "$P/sub/dot.tom" grp.one)"
  printf '%s[build]\nmode = "debug"\n[build.grp.one]\nmode = "release"\n' "$head" > "$P/tomato.toml"
  check "build tables: [build.grp.one] applies to grp.one and not to grp (a table below the entry is not used)" "release debug" "$(mode_of noconf $t run "$P/sub/dot.tom" grp.one) $(mode_of noconf $t run "$P/sub/dot.tom" grp)"
  check "build tables: a table for the prefix text (grp.o) does not apply" "debug" "$(printf '%s[build]\nmode = "debug"\n[build.grp.o]\nmode = "release"\n' "$head" > "$P/tomato.toml"; mode_of noconf $t run --no-warnings "$P/sub/dot.tom" grp.one)"   # (a table that names no entry is a warning now: --no-warnings keeps it out of the way)
  printf '%s[build]\nmode = "debug"\n[build.grp.one]\nmode = "release"\n' "$head" > "$P/tomato.toml"
  noconf $t build "$P/sub/dot.tom" --entry grp.one -o "$work/b_ent" > /dev/null 2>&1
  check "build tables: build --entry reads [build.ENTRY]" "release" "$(mode_of "$work/b_ent")"
  printf '%s[build]\nmode = "release"\n[build.test]\nmode = "debug"\n[build.test.t]\noutput = "should/not/matter"\n' "$head" > "$P/tomato.toml"
  r="$(noconf $t test "$P/sub/dot.tom" 2>&1)"; case "$r" in *"(1 passed)"*": ok") ok "build tables: tomato test runs with [build.test] and ignores output";; *) bad "build tables: tomato test runs with [build.test] and ignores output" "$r";; esac
  [ ! -e "$P/should" ] && ok "build tables: tomato test makes no output folder" || bad "build tables: tomato test makes no output folder"
  # a seed's own folder: its [build] mode and output are ignored by run, build and test
  printf '[seed]\nname = "acme.example/demo"\nversion = "1.0.0"\ntomato = "0.51"\n[build]\nmode = "release"\noutput = "seedout/app"\n[build.test]\nmode = "release"\n' > "$P/tomato.toml"
  r="$(cd "$P" && noconf $t build sub/dot.tom -o sb 2>&1)"; check "build tables: build in a seed's folder ignores its [build] output" "wrote sb" "$r"
  check "build tables: ... and its mode" "debug" "$(mode_of "$P/sb" grp.one)"
  [ ! -e "$P/seedout" ] && ok "build tables: no seed output folder" || bad "build tables: no seed output folder"
  check "build tables: tomato test in a seed's folder ignores [build.test]" "debug" "$(noconf $t test "$P/sub/dot.tom" >/dev/null 2>&1; mode_of noconf $t run "$P/sub/dot.tom" grp.one)"
  # the user's config.toml: [build] mode is the default under the project's [build] and the flags; nothing else of [build] is allowed there
  printf '[build]\nmode = "release"\n' > "$work/uh/config.toml"
  rm -f "$P/tomato.toml"
  check "build tables: the user's [build] mode applies with no project file" "release" "$(mode_of noconf $t run "$P/sub/dot.tom" grp.one)"
  check "build tables: --mode wins over the user's [build] mode" "debug" "$(mode_of noconf $t run --mode debug "$P/sub/dot.tom" grp.one)"
  printf '%s' "$head" > "$P/tomato.toml"
  check "build tables: a project without [build] still gets the user's mode" "release" "$(mode_of noconf $t run "$P/sub/dot.tom" grp.one)"
  printf '%s[build]\nmode = "debug"\n' "$head" > "$P/tomato.toml"
  check "build tables: the project's [build] mode wins over the user's" "debug" "$(mode_of noconf $t run "$P/sub/dot.tom" grp.one)"
  printf '%s[build.grp]\nmode = "debug"\n' "$head" > "$P/tomato.toml"
  check "build tables: the user's mode is the base of the project's entry tables" "debug release" "$(mode_of noconf $t run "$P/sub/dot.tom" grp.one) $(mode_of noconf $t run "$P/sub/dot.tom" oth.x)"
  check "build tables: tomato config shows the user's mode" "1" "$(noconf $t config "$P/sub/dot.tom" | grep -c "^build.mode = release  ($work/uh/config.toml")"
  noconf $t build "$P/sub/dot.tom" -o "$work/b_user" > /dev/null 2>&1
  check "build tables: build uses the user's mode too" "release" "$(mode_of "$work/b_user" grp.one)"
  printf '[build]\noutput = "x"\n' > "$work/uh/config.toml"
  case "$(noconf $t run "$P/sub/dot.tom" 2>&1)" in "error[E558]: $work/uh/config.toml:2: unknown setting build.output"*) ok "build tables: output is refused in the user's file";; *) bad "build tables: output is refused in the user's file" "$(noconf $t run "$P/sub/dot.tom" 2>&1)";; esac
  printf '[build]\nmode = "fast"\n' > "$work/uh/config.toml"
  check "build tables: a bad mode in the user's file is E565" "error[E565]: $work/uh/config.toml:2: build.mode must be \"debug\" or \"release\", not \"fast\"" "$(noconf $t run "$P/sub/dot.tom" 2>&1)"
  rm -f "$work/uh/config.toml"
  rm -f "$P/tomato.toml"
  check "build tables: with no manifest --mode alone decides" "release debug" "$(mode_of noconf $t run --mode release "$P/sub/prog.tom" crash) $(mode_of noconf $t run "$P/sub/prog.tom" crash)"
  check "build tables: a bad --mode is still refused first" "error[E282]: the mode must be debug or release, not 'fast'" "$(noconf $t run "$P/sub/prog.tom" --mode fast 2>&1)"
}
t_cli_seeds() { # local seeds (D95a): tomato seed install/check/hash, tomato.lock, the seed lookup between the program's folder and std/
  cli_setup
  W="$work/sd"; mkdir -p "$W/app/sub" "$W/thing/src" "$W/other/src" "$work/uh"
  noconf() { TOMATO_HOME="$work/uh" "$@"; }
  sum256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d' ' -f1; else sha256sum | cut -d' ' -f1; fi; }
  # the seed hash v1 of section 6, computed with find, sort and the system's sha256 (independent of the Tomato code)
  indep_hash() { printf 'sha256:%s' "$(cd "$1" && find . -type f ! -path './.git/*' ! -path './builds/*' | sed 's#^\./##' | LC_ALL=C sort | while read -r f; do m=644; [ -x "$f" ] && m=755; printf '%s  %s  %s\n' "$(sum256 < "$f")" "$m" "$f"; done | sum256)"; }
  printf '[seed]\nname = "acme.example/thing"\nversion = "0.3.0"\ntomato = "0.51"\ndescription = "a thing"\nlicense = "MIT"\n' > "$W/thing/tomato.toml"
  printf 'export def greet(n: str) -> str:\n    return "hello " + n\n' > "$W/thing/src/thing.tom"
  printf 'from thing import greet\n\nexport def shout(n: str) -> str:\n    return greet(n).upper()\n' > "$W/thing/src/thing_extra.tom"
  printf '[seed]\nname = "acme.example/other"\nversion = "1.4.2"\ntomato = "0.51"\n' > "$W/other/tomato.toml"
  printf 'export def seven() -> int:\n    return 7\n' > "$W/other/src/other.tom"
  printf 'from thing import greet\nfrom thing_extra import shout\n\n@main\ndef main():\n    print(greet("tomato"))\n    print(shout("tomato"))\n' > "$W/app/sub/prog.tom"
  printf 'from other import seven\n\n@main\ndef main():\n    print(seven())\n\n@test\ndef sevens():\n    assert seven() == 7\n' > "$W/app/sub/needs_other.tom"
  head='[project]
name = "app"
version = "0.1.0"
tomato = "0.51"
[seeds]
"acme.example/thing" = { path = "../thing" }
'
  printf '%s' "$head" > "$W/app/tomato.toml"
  here="$(cd "$W" && pwd -P)"
  r="$(cd "$W/app" && noconf $t run sub/prog.tom 2>&1)"
  check "seeds: a build with no lock says to run tomato seed install" "error[E569]: $here/app/tomato.toml: this uses the seed acme.example/thing, but there is no tomato.lock beside it
  = help: run: tomato seed install" "$r"
  h="$(indep_hash "$W/thing")"
  r="$(cd "$W/app" && noconf $t seed install 2>&1)"
  check "seeds: install locks a path seed and says what it wrote" "acme.example/thing 0.3.0  $h  (path ../thing)
wrote tomato.lock (1 seed)" "$r"
  check "seeds: the lock holds the name, version, source, path, content hash and modules" '# tomato.lock: generated by `tomato seed install`, do not edit
version = 1

[[seed]]
name = "acme.example/thing"
version = "0.3.0"
source = "path"
path = "../thing"
hash = "'"$h"'"
modules = ["thing", "thing_extra"]
seeds = []' "$(cat "$W/app/tomato.lock")"
  check "seeds: the content hash agrees with find, sort and sha256sum" "$h" "$(cd "$W/app" && noconf $t seed hash ../thing)"
  check "seeds: a program uses the seed's modules" "hello tomato
HELLO TOMATO" "$(cd "$W/app" && noconf $t run sub/prog.tom 2>&1)"
  check "seeds: so does a release build" "hello tomato
HELLO TOMATO" "$(cd "$W/app" && noconf $t run sub/prog.tom --mode release 2>&1)"
  case "$(cd "$W/app" && noconf $t compile sub/prog.tom 2>&1)" in *"hello "*) ok "seeds: tomato compile finds them too";; *) bad "seeds: tomato compile finds them too";; esac
  check "seeds: install --locked passes when the lock is current" "acme.example/thing 0.3.0  $h  (path ../thing)
tomato.lock is up to date" "$(cd "$W/app" && noconf $t seed install --locked 2>&1)"
  # the same program compiles to the same IR twice (design section 15, stage 2)
  (cd "$W/app" && noconf $t compile sub/prog.tom > "$work/ir1.ll" 2>&1; noconf $t compile sub/prog.tom > "$work/ir2.ll" 2>&1)
  cmp -s "$work/ir1.ll" "$work/ir2.ll" && ok "seeds: a seeded program compiles to the same IR twice" || bad "seeds: a seeded program compiles to the same IR twice"
  # the project's own file shadows a seed's module (as it shadows std)
  printf 'export def greet(n: str) -> str:\n    return "mine " + n\n' > "$W/app/sub/thing.tom"
  check "seeds: a file next to the program shadows the seed's module" "mine tomato
MINE TOMATO" "$(cd "$W/app" && noconf $t run sub/prog.tom 2>&1)"
  printf 'export def greet(n: str) -> str:\n    unused = 1\n    return "mine " + n\n' > "$W/app/sub/thing.tom"
  case "$(cd "$W/app" && noconf $t run sub/prog.tom 2>&1)" in *"warning: the variable 'unused'"*" --> sub/thing.tom:2:5"*) ok "seeds: a file that shadows a seed's module is the program's own code (its warnings show, with its own name)";; *) bad "seeds: a file that shadows a seed's module is the program's own code (its warnings show, with its own name)" "$(cd "$W/app" && noconf $t run sub/prog.tom 2>&1)";; esac
  rm "$W/app/sub/thing.tom"
  printf 'export def extra() -> int:\n    return 1\n' > "$W/thing/src/thing_util.tom"; printf 'from thing_util import extra\n@main\ndef main():\n    print(extra())\n' > "$W/app/sub/util.tom"
  case "$(cd "$W/app" && noconf $t run sub/util.tom 2>&1)" in *"cannot find the module 'thing_util'"*"if a seed has a new module, run: tomato seed install"*) ok "seeds: a module added to a seed after the lock says to run install";; *) bad "seeds: a module added to a seed after the lock says to run install" "$(cd "$W/app" && noconf $t run sub/util.tom 2>&1)";; esac
  rm "$W/thing/src/thing_util.tom"
  # a path seed is a working folder: a change does not stop a build, but the lock is no longer current
  printf '\n' >> "$W/thing/src/thing.tom"
  check "seeds: a changed seed still builds (path seeds are for development)" "hello tomato
HELLO TOMATO" "$(cd "$W/app" && noconf $t run sub/prog.tom 2>&1)"
  r="$(cd "$W/app" && noconf $t seed install --locked 2>&1; echo "rc=$?")"; r="$(printf '%s\n' "$r" | sed -E 's/sha256:[0-9a-f.]+/H/g')"
  check "seeds: install --locked fails when the seed's content changed, and says so" "error[E578]: $here/app/tomato.toml: tomato.lock does not match this manifest: the files of the path seed acme.example/thing (../thing) changed since the lock was written (hash H in tomato.lock, H now): run \`tomato seed install\` and commit the new lock
rc=1" "$r"
  (cd "$W/app" && noconf $t seed install >/dev/null 2>&1)
  check "seeds: install again records the new hash" "$(indep_hash "$W/thing")" "$(sed -n 's/^hash = "\(.*\)"/\1/p' "$W/app/tomato.lock")"
  # [test-seeds] (D94b): a seed only a test needs is locked with test_only, and compiled only for tests
  printf '%s[test-seeds]\n"acme.example/other" = { path = "../other" }\n' "$head" > "$W/app/tomato.toml"
  (cd "$W/app" && noconf $t seed install >/dev/null 2>&1)
  check "seeds: a seed of [test-seeds] is in the lock with test_only" 'name = "acme.example/other"
version = "1.4.2"
source = "path"
path = "../other"
hash = "'"$(indep_hash "$W/other")"'"
modules = ["other"]
seeds = []
test_only = true' "$(sed -n '/name = "acme.example\/other"/,/^test_only/p' "$W/app/tomato.lock")"
  check "seeds: the seed of [test-seeds] is not in a plain build" "1" "$(cd "$W/app" && noconf $t run sub/needs_other.tom 2>&1 | grep -c "cannot find the module 'other'")"
  check "seeds: the option --test-seeds finds it" "7" "$(cd "$W/app" && noconf $t run --test-seeds sub/needs_other.tom 2>&1)"
  check "seeds: so does build --test-seeds" "7" "$(cd "$W/app" && noconf $t build sub/needs_other.tom --test-seeds -o "$work/no_bin" >/dev/null 2>&1 && "$work/no_bin" 2>&1)"
  r="$(cd "$W/app" && noconf $t test sub/needs_other.tom 2>&1)"
  case "$r" in *"ok   sub/needs_other.tom  (1 passed)"*"tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok") ok "seeds: tomato test reads [test-seeds], so its seeds are found";; *) bad "seeds: tomato test reads [test-seeds], so its seeds are found" "$r";; esac
  printf '%s' "$head" > "$W/app/tomato.toml"
  # the lock must hold what the run uses
  r="$(cd "$W/app" && printf '# tomato.lock\nversion = 1\n' > tomato.lock && noconf $t run sub/prog.tom 2>&1)"
  check "seeds: a seed missing from the lock says to install" "error[E569]: $here/app/tomato.toml: the seed acme.example/thing is in tomato.toml but not in tomato.lock
  = help: run: tomato seed install" "$r"
  (cd "$W/app" && noconf $t seed install >/dev/null 2>&1)
  printf 'x = [\n' > "$W/app/tomato.lock"
  case "$(cd "$W/app" && noconf $t run sub/prog.tom 2>&1)" in "error[E540]: the configuration file $here/app/tomato.lock is not valid TOML: "*) ok "seeds: a lock that is not TOML is an error naming the file";; *) bad "seeds: a lock that is not TOML is an error naming the file";; esac
  printf 'version = 3\n' > "$W/app/tomato.lock"
  check "seeds: a lock of another version is refused" "error[E578]: $here/app/tomato.lock: this lock is not version 1 or 2 (a newer Tomato wrote it?): run \`tomato seed install\` to write it again" "$(cd "$W/app" && noconf $t run sub/prog.tom 2>&1)"
  (cd "$W/app" && noconf $t seed install >/dev/null 2>&1)
  # errors name the seed, warnings from a seed are not shown
  printf 'export def bad() -> int:\n    return "x"\n' > "$W/thing/src/thing_bad.tom"
  printf 'export def w():\n    unused = 1\n    return\n' > "$W/thing/src/thing_warn.tom"
  (cd "$W/app" && noconf $t seed install >/dev/null 2>&1)
  printf 'from thing_bad import bad\n@main\ndef main():\n    print(bad())\n' > "$W/app/sub/bad.tom"
  printf 'from thing_warn import w\n@main\ndef main():\n    w()\n    print("done")\n' > "$W/app/sub/warn.tom"
  check "seeds: an error in a seed names the seed, its version and the file" "error[E324]: the returned value has type str, but int is expected
 --> acme.example/thing 0.3.0: src/thing_bad.tom:2:12
  |
2 |     return \"x\"
  |            ^^^" "$(cd "$W/app" && noconf $t run sub/bad.tom 2>&1)"
  check "seeds: a warning in a seed is not shown" "done" "$(cd "$W/app" && noconf $t run sub/warn.tom 2>&1)"
  rm "$W/thing/src/thing_bad.tom" "$W/thing/src/thing_warn.tom"
  (cd "$W/app" && noconf $t seed install >/dev/null 2>&1)
  # a module that is also in std: the compiler says so instead of choosing
  mkdir -p "$W/mathseed/src"
  printf '[seed]\nname = "acme.example/math"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/mathseed/tomato.toml"
  printf 'export def f() -> int:\n    return 1\n' > "$W/mathseed/src/math.tom"
  printf '[project]\nname = "app"\nversion = "0.1.0"\ntomato = "0.51"\n[seeds]\n"acme.example/math" = { path = "../mathseed" }\n' > "$W/app/tomato.toml"
  case "$(cd "$W/app" && noconf $t seed install 2>&1)" in "error[E579]: $here/mathseed/tomato.toml: the module 'math' has the name of a standard module, so imports of it would change meaning") ok "seeds: install refuses a module with a standard module's name";; *) bad "seeds: install refuses a module with a standard module's name" "$(cd "$W/app" && noconf $t seed install 2>&1)";; esac
  printf 'version = 1\n\n[[seed]]\nname = "acme.example/math"\nversion = "1.0.0"\nsource = "path"\npath = "../mathseed"\nhash = "sha256:0"\nmodules = ["math"]\n' > "$W/app/tomato.lock"
  printf 'import math\n@main\ndef main():\n    print(math.pi)\n' > "$W/app/sub/usemath.tom"
  check "seeds: a seed module that is also a standard module is an error naming both" "error[E581]: the module 'math' is in the seed acme.example/math 1.0.0 and in the standard library, so the import is ambiguous
 --> sub/usemath.tom:1:8
  |
1 | import math
  |        ^^^^
  = help: the standard library gained a module of the seed's name: ask the seed's author to rename it, or put your own math.tom next to the program" "$(cd "$W/app" && noconf $t run sub/usemath.tom 2>&1)" 
  printf '%s' "$head" > "$W/app/tomato.toml"; rm -f "$W/app/tomato.lock"
  (cd "$W/app" && noconf $t seed install >/dev/null 2>&1)
  # two seeds with one module
  mkdir -p "$W/twin/src"
  printf '[seed]\nname = "twin.example/thing"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/twin/tomato.toml"
  printf 'export def greet(n: str) -> str:\n    return "twin"\n' > "$W/twin/src/thing.tom"
  printf '%s"twin.example/thing" = { path = "../twin" }\n' "$head" > "$W/app/tomato.toml"
  check "seeds: two seeds that provide one module cannot be installed together" "error[E577]: $here/app/tomato.toml: the seeds acme.example/thing and twin.example/thing both provide the module 'thing': one program holds one copy of a module" "$(cd "$W/app" && noconf $t seed install 2>&1)"
  printf '%s' "$head" > "$W/app/tomato.toml"
  # what install cannot do yet
  badseed() { printf '%s%s\n' "$head" "$2" > "$W/app/tomato.toml"; check "seeds: $1" "$3" "$(cd "$W/app" && noconf $t seed install 2>&1 | sed "s#$here#HERE#g")"; }
  badseed "a git seed whose rev is not a full commit id is refused before git is started" '"d.example/g" = { git = "https://h/g.git", rev = "abc" }' "error[E598]: HERE/app/tomato.toml: the rev \"abc\" of the seed d.example/g is not a full commit id (40 lowercase hex digits): a tag or a branch moves, so the manifest names the commit (git rev-parse TAG^{commit} prints it)"
  badseed "a git seed with a URL of another scheme is refused" '"d.example/g" = { git = "http://h/g.git", rev = "0123456789012345678901234567890123456789" }' "error[E598]: HERE/app/tomato.toml: the git URL of the seed d.example/g cannot be used: the scheme http:// is not used for seeds (the schemes are https, ssh and file)"
  badseed "a registry seed with no registry set up is an error that says how to set one up" '"d.example/r" = "1.2.0"' "error[E571]: there is no registry set up, so a seed cannot be looked up by name
  = help: tomato seed registry add NAME URL [--maintainer KEY] sets one up; or add the seed from where it lives: tomato seed add gh:USER/REPO --rev COMMIT, tomato seed add --git URL --rev COMMIT, or --path DIR"
  badseed "a path that is not a folder" '"d.example/nope" = { path = "../nope" }' "error[E572]: HERE/app/tomato.toml: the seed d.example/nope is at \"../nope\", which is not a folder (a relative path starts at the folder of tomato.toml)"
  mkdir -p "$W/bare"
  badseed "a folder with no tomato.toml" '"d.example/bare" = { path = "../bare" }' "error[E572]: HERE/app/tomato.toml: the seed d.example/bare at \"../bare\" has no tomato.toml: the folder of a seed needs one with a [seed] table"
  badseed "a seed listed under another name than its own" '"acme.example/alias" = { path = "../thing" }' "error[E573]: HERE/app/tomato.toml: \"acme.example/alias\" is listed with the path \"../thing\", but the seed there is called \"acme.example/thing\""
  printf '[project]\nname = "x"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/bare/tomato.toml"
  badseed "a folder that is a project, not a seed" '"d.example/bare" = { path = "../bare" }' "error[E572]: HERE/bare/tomato.toml: the folder is listed as the seed d.example/bare, but its tomato.toml has no [seed] table"
  # the seed's own rules
  mkdir -p "$W/hasdeps/src"
  printf '[seed]\nname = "d.example/hasdeps"\nversion = "1.0.0"\ntomato = "0.51"\n[seeds]\n"a.example/y" = "1.0.0"\n' > "$W/hasdeps/tomato.toml"
  printf 'export def f() -> int:\n    return 1\n' > "$W/hasdeps/src/hasdeps.tom"
  badseed "a seed that uses seeds cannot be installed yet" '"d.example/hasdeps" = { path = "../hasdeps" }' "error[E574]: HERE/app/tomato.toml: the seed d.example/hasdeps itself uses the seed a.example/y, and seeds that use seeds cannot be installed yet: there is no registry"
  mkdir -p "$W/badname/src"
  printf '[seed]\nname = "d.example/badname"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/badname/tomato.toml"
  printf 'export def f() -> int:\n    return 1\n' > "$W/badname/src/helpers.tom"
  badseed "a module that does not fit the seed's name" '"d.example/badname" = { path = "../badname" }' "error[E575]: HERE/badname/tomato.toml: the module 'helpers' does not fit the seed name d.example/badname: a seed may contain only badname.tom and badname_*.tom"
  rm "$W/badname/src/helpers.tom"
  badseed "a seed with no modules" '"d.example/badname" = { path = "../badname" }' "error[E575]: HERE/badname/tomato.toml: the seed has no modules: put badname.tom in HERE/badname/src"
  printf 'export def f() -> int:\n    return 1\n' > "$W/badname/src/badname.tom"; ln -s src/badname.tom "$W/badname/link.tom"
  badseed "a symbolic link in a seed" '"d.example/badname" = { path = "../badname" }' "error[E576]: HERE/badname: link.tom is a symbolic link, which a seed cannot contain (it could point outside the seed)"
  rm "$W/badname/link.tom"
  printf '[seed]\nname = "d.example/badname"\nversion = "1.0.0"\ntomato = "9.0"\n' > "$W/badname/tomato.toml"
  badseed "a seed that needs a newer Tomato" '"d.example/badname" = { path = "../badname" }' "error[E562]: HERE/badname/tomato.toml:4: this needs Tomato 9.0 or newer, and this is Tomato $(cat VERSION)
  = help: install a newer release with \`tomato update\`"
  # one seed in two tables
  printf '%s[test-seeds]\n"acme.example/thing" = { path = "../other" }\n' "$head" > "$W/app/tomato.toml"
  case "$(cd "$W/app" && noconf $t seed install 2>&1)" in "error[E564]: "*"the seed acme.example/thing has the path \"../thing\" in [seeds] and \"../other\" in [test-seeds]") ok "seeds: one seed with two paths is an error";; *) bad "seeds: one seed with two paths is an error";; esac
  # no seeds at all
  printf '[project]\nname = "app"\nversion = "0.1.0"\ntomato = "0.51"\n' > "$W/app/tomato.toml"; rm -f "$W/app/tomato.lock"
  check "seeds: a manifest with no seeds locks nothing" "the manifest lists no seeds: nothing to lock" "$(cd "$W/app" && noconf $t seed install 2>&1)"
  [ ! -e "$W/app/tomato.lock" ] && ok "seeds: and writes no lock" || bad "seeds: and writes no lock"
  rm -f "$W/app/tomato.toml"
  check "seeds: install needs a tomato.toml" "error: there is no tomato.toml in this folder or a parent folder" "$(cd "$W/app" && noconf $t seed install 2>&1)"
  # tomato seed check and hash
  check "seeds: check of a good seed prints its modules and hash" "acme.example/thing 0.3.0: ok
modules: thing, thing_extra
$(indep_hash "$W/thing")" "$(cd "$W/thing" && noconf $t seed check 2>&1)"
  check "seeds: check of a seed without a description or license says so" "acme.example/other 1.4.2: ok
modules: other
note: seed.description is not set
note: seed.license is not set
$(indep_hash "$W/other")" "$(cd "$W/other" && noconf $t seed check 2>&1)"
  # a [build.ENTRY] that names no entry is a warning (D92c): a marker in src/ or tests/ equal to it or below it counts
  cp -r "$W/other" "$W/warn"; mkdir -p "$W/warn/tests"
  printf '\n@greet.loud\ndef loud():\n    pass\n' >> "$W/warn/src/other.tom"; printf '@test.a\ndef a():\n    pass\n' > "$W/warn/tests/t.tom"
  printf '[seed]\nname = "acme.example/other"\nversion = "1.4.2"\ntomato = "0.51"\n[build.greet]\nmode = "debug"\n[build.test.a]\nmode = "debug"\n[build.mian]\nmode = "debug"\n[build.greet.quiet]\nmode = "debug"\n' > "$W/warn/tomato.toml"
  check "seeds: check warns about a [build.ENTRY] that names no entry" "warning: [build.greet.quiet] names no entry: no function in src/ or tests/ is marked @greet.quiet (or @greet.quiet.something), so the table is never used (a typo?)
warning: [build.mian] names no entry: no function in src/ or tests/ is marked @mian (or @mian.something), so the table is never used (a typo?)" "$(cd "$W/warn" && noconf $t seed check 2>&1 | grep '^warning:')"
  printf '[seed]\nname = "local/x"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/bare/tomato.toml"; mkdir -p "$W/bare/src"; printf 'export def f() -> int:\n    return 1\n' > "$W/bare/src/x.tom"
  case "$(cd "$W/bare" && noconf $t seed check 2>&1 | sed "s#$here#HERE#")" in 'error[E580]: HERE/bare/tomato.toml: the owner "local" is not one a registry accepts: '*) ok "seeds: check wants a domain or a handle owner";; *) bad "seeds: check wants a domain or a handle owner" "$(cd "$W/bare" && noconf $t seed check 2>&1)";; esac
  # no key-only owner (D117a): a k- owner is no owner, whatever its length
  printf '[seed]\nname = "k-abcdefghijklmnopqrstuvwxyz/x"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/bare/tomato.toml"
  check "seeds: check refuses a key owner (k-...), D117a" "error[E580]: $here/bare/tomato.toml: the owner \"k-abcdefghijklmnopqrstuvwxyz\" is not one a registry accepts: it is a domain name with a dot (acme.example) or a handle (a short name with no dot, 2 to 32 characters) (a handle does not start with k-, which is for keys)" "$(cd "$W/bare" && noconf $t seed check 2>&1)"
  printf '[seed]\nname = "dave/x"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/bare/tomato.toml"
  check "seeds: check accepts a handle owner and notes the grant" "note: the owner dave is a handle: a registry has to grant it (tomato seed request-handle dave, a reviewed pull request), and until it does, the seed is used from its git URL" "$(cd "$W/bare" && noconf $t seed check 2>&1 | grep '^note: the owner')"
  printf '[project]\nname = "x"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/bare/tomato.toml"
  check "seeds: check of a project is refused" "error[E572]: $here/bare/tomato.toml: this is not a seed: it has no [seed] table (a [project] is a program that uses seeds)" "$(cd "$W/bare" && noconf $t seed check 2>&1)"
  # hash: modes, nested folders, .git left out, content order
  mkdir -p "$W/h/a/b" "$W/h/.git"; printf 'one' > "$W/h/z.txt"; printf 'two' > "$W/h/a/b/y"; printf 'x' > "$W/h/.git/config"; printf '#!/bin/sh\n' > "$W/h/run.sh"; chmod 755 "$W/h/run.sh"
  mkdir -p "$W/h2"; printf 'one' > "$W/h2/z.txt"; chmod 644 "$W/h2/z.txt"
  check "seeds: a group or other execute bit alone is mode 644, as git records it" "$(cd "$W/h2" && noconf $t seed hash .)" "$(mkdir -p "$W/h3" && printf 'one' > "$W/h3/z.txt" && chmod 654 "$W/h3/z.txt" && cd "$W/h3" && noconf $t seed hash .)"
  check "seeds: the hash covers nested files, modes, byte order and leaves .git out" "$(indep_hash "$W/h")" "$(noconf $t seed hash "$W/h")"
  r="$(noconf $t seed hash 2>&1)"; case "$r" in "sha256:"*) ok "seeds: hash of no argument is the current folder's";; *) bad "seeds: hash of no argument is the current folder's" "$r";; esac
  check "seeds: hash of a missing folder" "error[E572]: $W/nope is not a folder" "$(noconf $t seed hash "$W/nope" 2>&1)"
  check "seeds: an unknown seed command" "error: unknown seed command 'frob' (run 'tomato help'; the commands here are install, add, remove, update, verify, vendor, check, hash, outdated, tree, why, search, info, registry, alias, unalias, request-handle and maintain)" "$(noconf $t seed frob 2>&1)"
}
t_cli_seed_store() { # tomato seed add/remove/vendor, git seeds and the seed store, the foreign-symbol question (D100a); local bare git repos only, no network
  cli_setup
  if ! command -v git >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "seed store: git is required in CI" || echo "skip: git is not installed, so the seed store tests did not run"
    return
  fi
  W="$work/ss"; mkdir -p "$W"; cd "$W" || return 1
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t.t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t.t
  th="$W/home"; mkdir -p "$th"; here="$(pwd -P)"
  tm() { TOMATO_HOME="$th" "$@"; }
  sum256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d' ' -f1; else sha256sum | cut -d' ' -f1; fi; }
  # the seed hash v1 of section 6 with find, sort and the system's sha256 (independent of the Tomato code), as in t_cli_seeds
  indep_hash() { printf 'sha256:%s' "$(cd "$1" && find . -type f ! -path './.git/*' ! -path './builds/*' | sed 's#^\./##' | LC_ALL=C sort | while read -r f; do m=644; [ -x "$f" ] && m=755; printf '%s  %s  %s\n' "$(sum256 < "$f")" "$m" "$f"; done | sum256)"; }
  norm() { sed "s#$here#HERE#g"; }
  commit() { git -C "$1" add -A >/dev/null && git -C "$1" commit -q -m "$2" && git -C "$1" rev-parse HEAD; }   # DIR MESSAGE: prints the commit id
  bare() { rm -rf "$2"; git clone -q --bare "$1" "$2"; }                                                       # REPO BARE
  seed_toml() { printf '[seed]\nname = "%s"\nversion = "%s"\ntomato = "0.51"\n' "$1" "$2"; }                  # NAME VERSION
  # ---- the seeds: a path seed, and a git seed in two commits (the second declares a foreign symbol)
  mkdir -p "$W/loc/src"
  seed_toml acme.example/loc 0.3.0 > "$W/loc/tomato.toml"
  printf 'export def local_name() -> str:\n    return "loc"\n' > "$W/loc/src/loc.tom"
  git init -q -b main "$W/gs"; mkdir -p "$W/gs/src"
  seed_toml g.example/gs 1.0.0 > "$W/gs/tomato.toml"
  printf 'export def hi() -> str:\n    return "hi from git"\n' > "$W/gs/src/gs.tom"
  printf '#!/bin/sh\necho tool\n' > "$W/gs/tool.sh"; chmod 755 "$W/gs/tool.sh"
  C1="$(commit "$W/gs" one)"
  H1="$(indep_hash "$W/gs")"
  seed_toml g.example/gs 1.1.0 > "$W/gs/tomato.toml"
  printf '!getpid() -> int\nexport def hi() -> str:\n    return "hi from git 1.1"\n' > "$W/gs/src/gs.tom"
  C2="$(commit "$W/gs" two)"
  H2="$(indep_hash "$W/gs")"
  bare "$W/gs" "$W/gs.git"
  mkdir -p "$W/app/src"; A="$W/app"
  head='[project]
name = "app"
version = "0.1.0"
tomato = "0.51"
'
  printf 'from loc import local_name\n\n@main\ndef main():\n    print(local_name())\n' > "$A/src/main.tom"
  printf 'from gs import hi\n\n@main\ndef main():\n    print(hi())\n' > "$A/src/usegs.tom"
  gsurl="$W/gs.git"
  # ---- seed add --path: the manifest keeps its comments and order, the new line goes where it belongs
  printf '# my app\n%s\n# what it uses\n[seeds]\n# the first\n"b.example/b" = "1.0.0"   # kept\n\n[build]\nmode = "release"\n' "$head" > "$A/tomato.toml"
  cp "$A/tomato.toml" "$W/manifest.before"
r="$(cd "$A" && tm $t run src/usegs.tom 2>&1 | norm)"
  cmp -s "$W/manifest.before" "$A/tomato.toml" && ok "seed add: a failed add leaves tomato.toml exactly as it was" || bad "seed add: a failed add leaves tomato.toml exactly as it was" "$(diff "$W/manifest.before" "$A/tomato.toml")"
  printf '# my app\n%s\n# what it uses\n[seeds]\n# the first\n"b.example/b" = { path = "../loc" }   # kept\n\n[build]\nmode = "release"\n' "$head" > "$A/tomato.toml"
  printf '[seed]\nname = "b.example/b"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/loc/tomato.toml"; mkdir -p "$W/b/src"; mv "$W/loc/tomato.toml" "$W/b/tomato.toml"; printf 'export def b() -> int:\n    return 1\n' > "$W/b/src/b.tom"
  printf '# my app\n%s\n# what it uses\n[seeds]\n# the first\n"b.example/b" = { path = "../b" }   # kept\n\n[build]\nmode = "release"\n' "$head" > "$A/tomato.toml"
  seed_toml acme.example/loc 0.3.0 > "$W/loc/tomato.toml"
  cp "$A/tomato.toml" "$W/manifest.before"
  r="$(cd "$A" && tm $t seed add --path ../loc 2>&1 | norm)"
  check "seed add: a path seed is listed and locked" "added acme.example/loc 0.3.0 to [seeds] of tomato.toml
b.example/b 1.0.0  $(indep_hash "$W/b")  (path ../b)
acme.example/loc 0.3.0  $(indep_hash "$W/loc")  (path ../loc)
wrote tomato.lock (2 seeds)" "$r"
  check "seed add: only the new line is added, after the last seed of [seeds], with every comment and blank line where it was" '+"acme.example/loc" = { path = "../loc" }' "$(diff "$W/manifest.before" "$A/tomato.toml" | grep '^[<>]' | sed 's/^> */+/')"
  check "seed add: the lock holds the seeds, with the content hash of find, sort and sha256" "$(indep_hash "$W/loc")" "$(sed -n '/name = "acme.example\/loc"/,/^seeds/p' "$A/tomato.lock" | sed -n 's/^hash = "\(.*\)"/\1/p')"
  check "seed add: a program uses the seed" "loc" "$(cd "$A" && tm $t run 2>&1)"
  cp "$A/tomato.toml" "$W/manifest.once"; cp "$A/tomato.lock" "$W/lock.once"
  r="$(cd "$A" && tm $t seed add --path "$W/loc" 2>&1 | norm | sed -n 1p)"
  check "seed add: the same seed again (as an absolute path) replaces its line" 'added acme.example/loc 0.3.0 to [seeds] of tomato.toml' "$r"
  check "seed add: and keeps the order (one line differs, the path as written)" "+\"acme.example/loc\" = { path = \"$W/loc\" }" "$(diff "$W/manifest.once" "$A/tomato.toml" | grep '^>' | sed 's/^> */+/')"
  (cd "$A" && tm $t seed add --path ../loc >/dev/null 2>&1)
  cmp -s "$W/manifest.once" "$A/tomato.toml" && cmp -s "$W/lock.once" "$A/tomato.lock" && ok "seed add: add, add again and add the first form again end where it began" || bad "seed add: add again ends where it began"
  # --test: [test-seeds], created after [seeds]
  mkdir -p "$W/tl/src"; seed_toml acme.example/tl 1.0.0 > "$W/tl/tomato.toml"; printf 'export def t() -> int:\n    return 1\n' > "$W/tl/src/tl.tom"
  (cd "$A" && tm $t seed add --path ../tl --test >/dev/null 2>&1)
  check "seed add: --test writes [test-seeds], right after [seeds]" '"acme.example/loc" = { path = "../loc" }   # kept

[test-seeds]
"acme.example/tl" = { path = "../tl" }

[build]' "$(sed -n '/^"acme.example\/loc"/,/^\[build\]/p' "$A/tomato.toml" | sed 's/^"acme.example\/loc" = { path = "..\/loc" }$/&   # kept/' | sed '1s/   # kept   # kept/   # kept/')"
  check "seed add: the lock marks it test_only" "test_only = true" "$(sed -n '/acme.example\/tl/,$p' "$A/tomato.lock" | grep test_only)"
  # ---- seed remove
  r="$(cd "$A" && tm $t seed remove acme.example/tl 2>&1 | norm)"
  check "seed remove: says what it removed and locked" "removed acme.example/tl from [test-seeds] of tomato.toml
b.example/b 1.0.0  $(indep_hash "$W/b")  (path ../b)
acme.example/loc 0.3.0  $(indep_hash "$W/loc")  (path ../loc)
wrote tomato.lock (2 seeds)" "$r"
  check "seed remove: only its line goes (the now empty [test-seeds] and the comments stay)" '+[test-seeds]
+' "$(diff "$W/manifest.once" "$A/tomato.toml" | grep '^[<>]' | sed 's/^> */+/')"
  check "seed remove: the lock no longer has it" "0" "$(grep -c 'acme.example/tl' "$A/tomato.lock")"
  r="$(cd "$A" && tm $t seed remove acme.example/nothing 2>&1 | norm; echo "rc=$?")"
  check "seed remove: a seed that is not listed is an error" "error[E604]: acme.example/nothing is not in [seeds] or [test-seeds] of tomato.toml (the seeds there: b.example/b, acme.example/loc)
rc=0" "$r"
  r="$(cd "$A" && tm $t seed remove acme.example/loc >/dev/null 2>&1; tm $t seed remove b.example/b 2>&1 | norm)"
  check "seed remove: the last seed leaves a lock with no seeds" "removed b.example/b from [seeds] of tomato.toml
wrote tomato.lock (0 seeds)" "$r"
  check "seed remove: a lock with no seeds is only the version" '# tomato.lock: generated by `tomato seed install`, do not edit
version = 1' "$(cat "$A/tomato.lock")"
  # ---- forms that are not edited, and what is not a project
  printf '%s[seeds]\n"acme.example/loc".path = "../loc"\n' "$head" > "$A/tomato.toml"; cp "$A/tomato.toml" "$W/manifest.before"
  r="$(cd "$A" && tm $t seed remove acme.example/loc 2>&1 | norm | cut -c1-210)"
  check "seed remove: a dotted key is not edited, the manifest stays" 'error[E603]: HERE/app/tomato.toml: tomato.toml has a form this command does not edit (a dotted key, a multi-line value): nothing was changed. Remove the line of "acme.example/loc" yourself' "$r"
  r="$(cd "$A" && tm $t seed add --path ../loc 2>&1 | norm)"
  case "$r" in "error[E603]: HERE/app/tomato.toml: the edit would leave tomato.toml unreadable ("*"); it was put back as it was. Add this line to [seeds] yourself: \"acme.example/loc\" = { path = \"../loc\" }") ok "seed add: a dotted key is not edited either (a second line would be a duplicate): the manifest is put back";; *) bad "seed add: a dotted key is not edited either" "$r";; esac
  cmp -s "$W/manifest.before" "$A/tomato.toml" && ok "seed add: and it is exactly as it was" || bad "seed add: and it is exactly as it was"
  r="$(cd "$W/loc" && tm $t seed add --path ../tl 2>&1 | norm)"
  check "seed add: a seed's manifest is refused (only a project lists seeds that are not registered)" "error[E604]: HERE/loc/tomato.toml: seeds are added to a [project], and this file is a seed (a package can use only registered seeds)" "$r"
  r="$(cd "$A" && printf '%s' "$head" > tomato.toml && tm $t seed add --path ../nothing 2>&1 | norm)"
  check "seed add: a folder that does not exist" "error[E572]: HERE/app/tomato.toml: ../nothing is not a folder" "$r"
  mkdir -p "$W/empty"
  check "seed add: a folder with no tomato.toml" "error[E572]: HERE/app/tomato.toml: ../empty has no tomato.toml: the folder of a seed needs one with a [seed] table" "$(cd "$A" && tm $t seed add --path ../empty 2>&1 | norm)"
  # a failed lock puts the manifest back: two seeds with one module
  mkdir -p "$W/twin/src"; seed_toml twin.example/loc 1.0.0 > "$W/twin/tomato.toml"; printf 'export def x() -> int:\n    return 2\n' > "$W/twin/src/loc.tom"
  (cd "$A" && printf '%s' "$head" > tomato.toml && tm $t seed add --path ../loc >/dev/null 2>&1); cp "$A/tomato.toml" "$W/manifest.before"; cp "$A/tomato.lock" "$W/lock.before"
  r="$(cd "$A" && tm $t seed add --path ../twin 2>&1 | norm)"
  check "seed add: two seeds with one module stop the add" "error[E577]: HERE/app/tomato.toml: the seeds acme.example/loc and twin.example/loc both provide the module 'loc': one program holds one copy of a module" "$r"
  cmp -s "$W/manifest.before" "$A/tomato.toml" && cmp -s "$W/lock.before" "$A/tomato.lock" && ok "seed add: the manifest and the lock are as they were" || bad "seed add: the manifest and the lock are as they were"
  # ---- seed add --git: fetched with git into the store, named by the content hash
  printf '%s' "$head" > "$A/tomato.toml"; rm -f "$A/tomato.lock"
  r="$(cd "$A" && tm $t seed add --git "$gsurl" --rev "$C1" 2>&1 | norm)"
  check "seed add --git: the seed is fetched, listed and locked" "added g.example/gs 1.0.0 to [seeds] of tomato.toml
g.example/gs 1.0.0  $H1  (git HERE/gs.git ${C1%????????????????????????????})
wrote tomato.lock (1 seed)" "$r"
  check "seed add --git: the line has the URL and the commit" "\"g.example/gs\" = { git = \"$gsurl\", rev = \"$C1\" }" "$(sed -n '/^\[seeds\]/,$p' "$A/tomato.toml" | sed -n 2p)"
  check "seed add --git: the lock has source, git, commit and the hash that find, sort and sha256 give for the files at that commit" "source = \"git\"
git = \"$gsurl\"
commit = \"$C1\"
hash = \"$H1\"
modules = [\"gs\"]" "$(sed -n '/^source/,/^modules/p' "$A/tomato.lock")"
  hx="${H1#sha256:}"; store="$th/seeds/store/$(echo "$hx" | cut -c1-2)/$hx"
  [ -f "$store/src/gs.tom" ] && [ -x "$store/tool.sh" ] && [ ! -x "$store/src/gs.tom" ] && ok "seed add --git: the files are in the store under their hash, with the modes git records" || bad "seed add --git: the files are in the store under their hash, with the modes git records" "$(ls -lR "$th/seeds" | head -20)"
  check "seed add --git: nothing is left in the scratch folder" "" "$(ls "$th/seeds/tmp")"
  check "seed add --git: the store folder hashes to the lock's hash" "$H1" "$(tm $t seed hash "$store")"
  check "seed add --git: a program uses the seed from the store" "hi from git" "$(cd "$A" && tm $t run src/usegs.tom 2>&1)"
  # offline: the repository can go away, the store has it
  mv "$W/gs.git" "$W/gs.moved"
  check "seed install --locked --offline: needs neither the repository nor git" "g.example/gs 1.0.0  $H1  (git HERE/gs.git ${C1%????????????????????????????})
tomato.lock is up to date" "$(cd "$A" && tm $t seed install --locked --offline 2>&1 | norm)"
  check "seed install: and so does install with the repository gone" "g.example/gs 1.0.0  $H1  (git HERE/gs.git ${C1%????????????????????????????})
wrote tomato.lock (1 seed)" "$(cd "$A" && tm $t seed install 2>&1 | norm)"
  check "a build never fetches: it runs from the store with the repository gone" "hi from git" "$(cd "$A" && tm $t run src/usegs.tom 2>&1)"
  mv "$store" "$W/store.moved"
  r="$(cd "$A" && tm $t seed install --offline 2>&1 | norm)"
  check "seed install --offline: a seed that is not in the store is an error, git is not run" "error[E605]: HERE/app/tomato.toml: the seed g.example/gs is not in the seed store ($(echo "$store" | norm)) or the vendor folder, and --offline does not run git: run \`tomato seed install\` once with the network" "$r"
  r="$(cd "$A" && tm $t run src/usegs.tom 2>&1 | norm)"
  check "a build says to install when the store has lost the seed" "error[E569]: HERE/app/tomato.toml: the seed g.example/gs is not in the seed store ($(echo "$store" | norm))
  = help: run: tomato seed install" "$r"
  mv "$th/seeds/git" "$W/git.moved"          # the kept clones would serve the commit: with them gone, only the repository could
  r="$(cd "$A" && tm $t seed install 2>&1 | norm | cut -c1-60)"
  case "$r" in "error[E599]: fetching "*" from HERE/gs.git failed:"*"  = git: "*"  = help: check that the repository is there and has that co"*) ok "seed install: git failing (the repository is gone) is an error";; *) bad "seed install: git failing (the repository is gone) is an error" "$r";; esac
  [ ! -e "$store" ] && ok "seed install: the failed fetch stored nothing" || bad "seed install: the failed fetch stored nothing"
  check "seed install: and left no scratch folder" "" "$(ls "$th/seeds/tmp")"
  rm -rf "$th/seeds/git"; mv "$W/git.moved" "$th/seeds/git"
  mv "$W/gs.moved" "$W/gs.git"
  check "seed install: with the repository back it fetches the missing seed" "g.example/gs 1.0.0  $H1  (git HERE/gs.git ${C1%????????????????????????????})
wrote tomato.lock (1 seed)" "$(cd "$A" && tm $t seed install 2>&1 | norm)"
  check "seed install: and the store has it again, as it was" "$H1" "$(tm $t seed hash "$store")"
  # a store folder changed after it was stored is caught by a build and by install
  printf '# changed\n' >> "$store/src/gs.tom"
  r="$(cd "$A" && tm $t run src/usegs.tom 2>&1 | norm)"
  case "$r" in "error[E601]: HERE/app/tomato.toml: the copy of g.example/gs in $(echo "$store" | norm) has the content hash "*"it was changed after it was put there (run \`tomato seed install\` to fetch it again, which replaces the damaged copy)") ok "seed store: a build checks the stored copy against the lock";; *) bad "seed store: a build checks the stored copy against the lock" "$r";; esac
  r="$(cd "$A" && tm $t seed install 2>&1 | norm)"
  case "$r" in "g.example/gs 1.0.0  $H1  (git HERE/gs.git "*) ok "seed store: install fetches a damaged copy again";; *) bad "seed store: install fetches a damaged copy again" "$r";; esac
  check "seed store: and the store copy is as it was" "$H1" "$(tm $t seed hash "$store")"
  printf '# changed\n' >> "$store/src/gs.tom"
  r="$(cd "$A" && tm $t seed install --offline 2>&1 | norm)"
  case "$r" in "error[E601]: "*"it was changed after it was put there"*) ok "seed store: install --offline cannot fetch a damaged copy again";; *) bad "seed store: install --offline cannot fetch a damaged copy again" "$r";; esac
  rm -rf "$store"; (cd "$A" && tm $t seed install >/dev/null 2>&1)
  # a lock that does not match the repository: the hash decides, nothing is stored
  cp "$A/tomato.lock" "$W/lock.good"
  fake="sha256:0000000000000000000000000000000000000000000000000000000000000001"
  sed "s#^hash = .*#hash = \"$fake\"#" "$W/lock.good" > "$A/tomato.lock"
  rm -rf "$th/seeds/store"
  r="$(cd "$A" && tm $t seed install 2>&1 | norm)"
  check "seed install: a fetched seed that does not hash to the lock's hash is refused" "error[E601]: HERE/app/tomato.toml: the seed g.example/gs fetched from HERE/gs.git at $(echo "$C1" | cut -c1-12) has the content hash $H1, but tomato.lock says $fake: the repository does not hold what was locked (nothing was stored)" "$r"
  check "seed install: and nothing is in the store, not even a scratch folder" "" "$(find "$th/seeds/store" -type f 2>/dev/null; ls "$th/seeds/tmp")"
  cp "$W/lock.good" "$A/tomato.lock"
  # the hash of a git seed is the hash of the same files as a path seed
  rm -rf "$W/gs_files"; mkdir "$W/gs_files"; git -C "$W/gs" archive "$C1" | tar -x -C "$W/gs_files"
  check "the same files as a path seed have the same hash" "$H1" "$(tm $t seed hash "$W/gs_files")"
  # ---- the foreign symbols (D94b item 9)
  (cd "$A" && tm $t seed install >/dev/null 2>&1)
  cp "$A/tomato.toml" "$W/manifest.before"; cp "$A/tomato.lock" "$W/lock.before"
  r="$(cd "$A" && tm $t seed add --git "$gsurl" --rev "$C2" 2>&1 < /dev/null | norm)"
  check "foreign symbols: an update that adds one asks again, and with no terminal refuses" "error[E602]: HERE/app/tomato.toml: the seed g.example/gs 1.1.0 declares foreign symbols, !name(...) declarations that link functions of the runtime or of C into your program, with no check of their types by the compiler:
  getpid  (src/gs.tom:1)
  = help: this command cannot ask here (standard input is not a terminal): run it at a terminal, or add --yes to accept them; nothing was changed" "$r"
  cmp -s "$W/manifest.before" "$A/tomato.toml" && cmp -s "$W/lock.before" "$A/tomato.lock" && ok "foreign symbols: the refusal changed neither the manifest nor the lock" || bad "foreign symbols: the refusal changed neither the manifest nor the lock"
  r="$(cd "$A" && tm $t seed add --git "$gsurl" --rev "$C2" --yes 2>&1 | norm)"
  check "foreign symbols: --yes lists them and goes on" "the seed g.example/gs 1.1.0 declares foreign symbols, !name(...) declarations that link functions of the runtime or of C into your program, with no check of their types by the compiler:
  getpid  (src/gs.tom:1)
accepted with --yes; they are recorded in tomato.lock
added g.example/gs 1.1.0 to [seeds] of tomato.toml
g.example/gs 1.1.0  $H2  (git HERE/gs.git ${C2%????????????????????????????})
wrote tomato.lock (1 seed)" "$r"
  check "foreign symbols: the lock records the accepted symbols" 'symbols = ["getpid"]' "$(grep '^symbols' "$A/tomato.lock")"
  check "foreign symbols: the manifest line has the new commit (an update is the same command with another --rev)" "\"g.example/gs\" = { git = \"$gsurl\", rev = \"$C2\" }" "$(sed -n '/^\[seeds\]/,$p' "$A/tomato.toml" | sed -n 2p)"
  check "foreign symbols: install asks nothing once they are in the lock" "g.example/gs 1.1.0  $H2  (git HERE/gs.git ${C2%????????????????????????????})
tomato.lock is up to date" "$(cd "$A" && tm $t seed install --locked < /dev/null 2>&1 | norm)"
  check "foreign symbols: and a program that does not touch them still runs" "hi from git 1.1" "$(cd "$A" && tm $t run src/usegs.tom 2>&1)"
  printf '%s[seeds]\n"g.example/gs" = { git = "%s", rev = "%s" }\n' "$head" "$gsurl" "$C1" > "$A/tomato.toml"
  r="$(cd "$A" && tm $t seed install < /dev/null 2>&1 | norm | sed -n 1p)"
  check "foreign symbols: going back to the version without them needs no answer" "g.example/gs 1.0.0  $H1  (git HERE/gs.git ${C1%????????????????????????????})" "$r"
  check "foreign symbols: and the lock no longer lists any" "0" "$(grep -c '^symbols' "$A/tomato.lock")"
  printf '%s[seeds]\n"g.example/gs" = { git = "%s", rev = "%s" }\n' "$head" "$gsurl" "$C2" > "$A/tomato.toml"
  r="$(cd "$A" && tm $t seed install < /dev/null 2>&1 | norm | sed -n 1p | cut -c1-60)"
  check "foreign symbols: going forward by editing the manifest asks again; install refuses with no terminal" "error[E602]: HERE/app/tomato.toml: the seed g.example/gs 1.1" "$r"
  r="$(cd "$A" && tm $t seed install --locked 2>&1 | norm | tail -n 1)"
  check "foreign symbols: install --locked says the lock is out of date (it has the old commit)" "error[E578]: HERE/app/tomato.toml: tomato.lock does not match this manifest: run \`tomato seed install\` and commit the new lock" "$r"
  (cd "$A" && tm $t seed install --yes >/dev/null 2>&1)
  check "foreign symbols: install --yes accepts them" 'symbols = ["getpid"]' "$(grep '^symbols' "$A/tomato.lock")"
  # a path seed: the same, and the question on a terminal
  printf '!getpid() -> int\nexport def local_name() -> str:\n    return "loc"\n' > "$W/loc/src/loc.tom"
  printf '%s' "$head" > "$A/tomato.toml"; rm -f "$A/tomato.lock"
  if command -v expect >/dev/null 2>&1; then
    check "foreign symbols: the question on a terminal (n and Enter refuse, y accepts)" "ok" "$(cd "$A" && PATH="$(dirname "$t"):$PATH" TOMATO_HOME="$th" expect "$root/tests/seed_prompt_pty.exp" "$A" "$W/loc" 2>&1 | tail -1)"
  else
    [ -n "$CI" ] && bad "seed prompt pty test" "expect is required in CI" || echo "skip: expect is not installed, so the seed prompt pty test did not run"
    (cd "$A" && tm $t seed add --path ../loc --yes >/dev/null 2>&1)
  fi
  # ---- hostile and unusable trees are refused, and nothing is stored
  mkdir -p "$W/bad"; rm -rf "$th/seeds/store"
  badrepo() { # NAME: a repository $W/bad/NAME with a valid seed that the caller then spoils; prints nothing
    git init -q -b main "$W/bad/$1"; mkdir -p "$W/bad/$1/src"; seed_toml bad.example/b 1.0.0 > "$W/bad/$1/tomato.toml"; printf 'export def f() -> int:\n    return 1\n' > "$W/bad/$1/src/b.tom"; }
  tryrepo() { # NAME [COMMIT]: commit the repository (unless it is committed already) and try to add it; prints the first line of the answer
    c="${2:-$(commit "$W/bad/$1" x)}"; bare "$W/bad/$1" "$W/bad/$1.git"
    (cd "$A" && tm $t seed add --git "$W/bad/$1.git" --rev "$c" --yes 2>&1 | norm | sed -n 1p | cut -c1-200); }
  badrepo link; ln -s /etc/passwd "$W/bad/link/src/l.tom"
  r="$(tryrepo link)"; case "$r" in "error[E600]: the seed at HERE/bad/link.git ("*"cannot be used: src/l.tom is a symbolic link, which a seed cannot contain (it could point outside the seed)") ok "seed add --git: a symbolic link in the tree is refused";; *) bad "seed add --git: a symbolic link in the tree is refused" "$r";; esac
  badrepo sub; git -C "$W/bad/sub" add -A >/dev/null; git -C "$W/bad/sub" update-index --add --cacheinfo 160000,1111111111111111111111111111111111111111,vendor/other; git -C "$W/bad/sub" commit -q -m x; csub="$(git -C "$W/bad/sub" rev-parse HEAD)"
  r="$(tryrepo sub "$csub")"; case "$r" in "error[E600]: the seed at HERE/bad/sub.git ("*"cannot be used: vendor/other is a submodule or another special entry, and a seed holds only plain files") ok "seed add --git: a submodule in the tree is refused";; *) bad "seed add --git: a submodule in the tree is refused" "$r";; esac
  # (the second name goes into the index directly: on a case-insensitive file system, macOS's, writing src/B.tom would overwrite src/b.tom)
  badrepo case; blob="$(printf 'export def g() -> int:\n    return 2\n' | git -C "$W/bad/case" hash-object -w --stdin)"; git -C "$W/bad/case" add -A >/dev/null
  git -C "$W/bad/case" -c core.ignorecase=false update-index --add --cacheinfo "100644,$blob,src/B.tom"; git -C "$W/bad/case" commit -q -m x; ccase="$(git -C "$W/bad/case" rev-parse HEAD)"
  r="$(tryrepo case "$ccase")"; case "$r" in *"cannot be used: src/b.tom has the same name as another file when upper and lower case are the same"|*"cannot be used: src/B.tom has the same name as another file when upper and lower case are the same") ok "seed add --git: names that differ only in case are refused";; *) bad "seed add --git: names that differ only in case are refused" "$r";; esac
  badrepo big; head -c 10485761 /dev/zero > "$W/bad/big/data.bin"
  r="$(tryrepo big)"; case "$r" in *"cannot be used: data.bin is 10485761 bytes, over the limit of 10485760 for one file") ok "seed add --git: a file over the size limit is refused";; *) bad "seed add --git: a file over the size limit is refused" "$r";; esac
  badrepo noseed; rm "$W/bad/noseed/tomato.toml"
  r="$(tryrepo noseed)"; case "$r" in "error[E572]: "*"/tomato.toml"*) ok "seed add --git: a tree that has no tomato.toml is not a seed";; *) bad "seed add --git: a tree that has no tomato.toml is not a seed" "$r";; esac
  badrepo nomod; printf 'def (\n' > "$W/bad/nomod/src/b.tom"
  r="$(tryrepo nomod)"; case "$r" in "error[E600]: "*"cannot read the module to look for foreign symbols: "*) ok "seed add --git: a module that does not parse is refused (the symbols cannot be found)";; *) bad "seed add --git: a module that does not parse is refused" "$r";; esac
  check "seed store: nothing from the refused trees reached the store" "" "$(find "$th/seeds/store" -type f 2>/dev/null)"
  [ -z "$(ls "$th/seeds/tmp")" ] && ok "seed store: and no scratch folder is left" || bad "seed store: and no scratch folder is left" "$(ls "$th/seeds/tmp")"
  # a top-level builds/ folder in the tree is not part of the seed (D94b): it is not stored and not hashed
  badrepo builds; mkdir -p "$W/bad/builds/builds"; printf 'junk' > "$W/bad/builds/builds/junk"
  r="$(tryrepo builds)"; bh="$(indep_hash "$W/bad/builds")"; bd="$th/seeds/store/$(echo "${bh#sha256:}" | cut -c1-2)/${bh#sha256:}"
  case "$r" in "added bad.example/b 1.0.0 to [seeds]"*) ok "seed add --git: a tree with a top-level builds/ is a seed";; *) bad "seed add --git: a tree with a top-level builds/ is a seed" "$r";; esac
  [ -f "$bd/src/b.tom" ] && [ ! -e "$bd/builds" ] && ok "seed add --git: its builds/ was not written to the store (the hash is of the other files, as for a path)" || bad "seed add --git: its builds/ was not written to the store" "$(find "$th/seeds/store" | head)"
  # ---- URLs and revisions that are refused before git is started
  urlcheck() { # the words after `seed add`: sets r to the first line of the answer
    r="$(cd "$A" && tm $t seed add "$@" 2>&1 | norm | sed -n 1p | cut -c1-200)"; }
  urlcheck --git 'ext::sh-c-touch' --rev "$C1"; case "$r" in "error[E598]: HERE/app/tomato.toml: the git URL of the seed at ext::sh-c-touch cannot be used: a URL with :: names a helper program of git, which is refused") ok "seed add --git: a URL for a helper program (ext::) is refused";; *) bad "seed add --git: a URL for a helper program (ext::) is refused" "$r";; esac
  urlcheck --git '-oProxyCommand=x' --rev "$C1"; case "$r" in *"a URL cannot start with a hyphen"*) ok "seed add --git: a URL that starts with a hyphen is refused";; *) bad "seed add --git: a URL that starts with a hyphen is refused" "$r";; esac
  urlcheck --git 'http://example.invalid/x.git' --rev "$C1"; case "$r" in *"the scheme http:// is not used for seeds (the schemes are https, ssh and file)"*) ok "seed add --git: http:// is refused";; *) bad "seed add --git: http:// is refused" "$r";; esac
  urlcheck --git '../gs.git' --rev "$C1"; case "$r" in *"a folder on this machine is written as an absolute path or file:///path"*) ok "seed add --git: a relative folder is refused";; *) bad "seed add --git: a relative folder is refused" "$r";; esac
  urlcheck --git "$gsurl" --rev v1.0; case "$r" in *"is not a full commit id (40 lowercase hex digits)"*) ok "seed add --git: a tag as the rev is refused (a tag moves)";; *) bad "seed add --git: a tag as the rev is refused" "$r";; esac
  check "seed add --git: a rev of 40 digits that the repository does not have is a git error, and nothing is stored" "error[E599]:" "$(cd "$A" && tm $t seed add --git "$gsurl" --rev 0123456789012345678901234567890123456789 2>&1 | head -n 1 | cut -c1-12)"
  check "seed add --offline: a git seed that the lock does not know is an error, git is not run" "error[E605]:" "$(cd "$A" && tm $t seed add --git "$gsurl" --rev "$C1" --offline 2>&1 | cut -c1-12)"
  check "seed add: --git needs --rev" "error: a git seed needs one of --rev COMMIT (the full commit id), --tag TAG or --branch BRANCH (usage: tomato seed add NAME[@VERSION] [--registry NAME] [--allow-yanked] [--from-owner | --index-only] | --path DIR | --git URL | gh:USER/REPO (--rev COMMIT | --tag TAG | --branch BRANCH) [--subdir DIR] [--test] [--yes] [--offline])" "$(cd "$A" && tm $t seed add --git "$gsurl" 2>&1)"
  check "seed add: --path takes no --rev" "error: --rev, --tag, --branch and --subdir go with --git, not with --path" "$(cd "$A" && tm $t seed add --path ../loc --rev "$C1" 2>&1)"
  check "seed add: a registry name with no registry set up is E571, and says how to set one up" "error[E571]: there is no registry set up, so a seed cannot be looked up by name
  = help: tomato seed registry add NAME URL [--maintainer KEY] sets one up; or add the seed from where it lives: tomato seed add gh:USER/REPO --rev COMMIT, tomato seed add --git URL --rev COMMIT, or --path DIR" "$(cd "$A" && tm $t seed add acme.example/x --index-only 2>&1 | norm)"
  check "seed add: with no source" "error: tomato seed add takes --path DIR, --git URL or a host shortcut such as gh:USER/REPO, one of them once, with --rev COMMIT, --tag TAG or --branch BRANCH for a git seed (usage: tomato seed add NAME[@VERSION] [--registry NAME] [--allow-yanked] [--from-owner | --index-only] | --path DIR | --git URL | gh:USER/REPO (--rev COMMIT | --tag TAG | --branch BRANCH) [--subdir DIR] [--test] [--yes] [--offline])" "$(cd "$A" && tm $t seed add --test 2>&1)"
  # ---- seed vendor and [seed-store] vendor
  (cd "$A" && printf '%s' "$head" > tomato.toml && rm -f tomato.lock && tm $t seed add --path ../loc --yes >/dev/null 2>&1 && tm $t seed add --git "$gsurl" --rev "$C1" >/dev/null 2>&1)
  r="$(cd "$A" && tm $t seed vendor 2>&1 | norm)"
  check "seed vendor: copies the locked seeds to vendor/OWNER/NAME" "vendored acme.example/loc 0.3.0 into HERE/app/vendor/acme.example/loc
vendored g.example/gs 1.0.0 into HERE/app/vendor/g.example/gs
builds use the vendor folder once tomato.toml says so: add  [seed-store]  vendor = \"vendor\"" "$r"
  check "seed vendor: the folders hash to the lock's hashes (a copy of a path seed and of a git seed)" "$(indep_hash "$W/loc") $H1" "$(indep_hash "$A/vendor/acme.example/loc") $(indep_hash "$A/vendor/g.example/gs")"
  [ -x "$A/vendor/g.example/gs/tool.sh" ] && ok "seed vendor: the executable file is still executable" || bad "seed vendor: the executable file is still executable"
  printf '\n[seed-store]\nvendor = "vendor"\n' >> "$A/tomato.toml"
  mv "$W/gs.git" "$W/gs.moved"; rm -rf "$th/seeds/store"; mv "$W/loc" "$W/loc.moved"
  check "[seed-store] vendor: a build uses the vendor folder, with no store, no repository and no path seed folder" "loc
hi from git" "$(cd "$A" && tm $t run src/main.tom 2>&1; tm $t run src/usegs.tom 2>&1)"
  r="$(cd "$A" && tm $t seed verify 2>&1 | norm)"
  check "seed verify: a store copy that is not there is skipped when a good vendor copy serves the build (fifth audit 21)" "2 verified 2 copies of 2 locked seeds: all match tomato.lock" "$(echo "$r" | grep -c '^skipped  ') $(echo "$r" | tail -n 1)"
  mv "$W/loc.moved" "$W/loc"; mv "$W/gs.moved" "$W/gs.git"
  printf '# edited\n' >> "$A/vendor/g.example/gs/src/gs.tom"
  r="$(cd "$A" && tm $t run src/usegs.tom 2>&1 | norm)"
  case "$r" in "error[E601]: HERE/app/tomato.toml: the copy of g.example/gs in HERE/app/vendor/g.example/gs has the content hash "*) ok "[seed-store] vendor: an edited vendor copy is caught by every build";; *) bad "[seed-store] vendor: an edited vendor copy is caught by every build" "$r";; esac
  case "$(cd "$A" && tm $t run src/usegs.tom 2>&1 | norm)" in *"(run \`tomato seed vendor\` to copy it again)") ok "[seed-store] vendor: and says to vendor it again";; *) bad "[seed-store] vendor: and says to vendor it again";; esac
  (cd "$A" && tm $t seed vendor >/dev/null 2>&1)
  check "seed vendor: vendoring again replaces the edited copy" "hi from git" "$(cd "$A" && tm $t run src/usegs.tom 2>&1)"
  rm -rf "$A/vendor"
  r="$(cd "$A" && tm $t run src/usegs.tom 2>&1 | norm)"
  check "[seed-store] vendor: a build says to vendor when the folder is missing" "error[E569]: HERE/app/tomato.toml: the seed acme.example/loc is not in the vendor folder (HERE/app/vendor/acme.example/loc)
  = help: run: tomato seed vendor" "$r"
  printf '%s[seeds]\n"acme.example/loc" = { path = "../loc" }\n\n[seed-store]\nvendor = "../outside"\n' "$head" > "$A/tomato.toml"
  check "seed vendor: a vendor folder that leaves the project is refused" 'error[E604]: HERE/app/tomato.toml: seed-store.vendor is "../outside", but the vendor folder must be a folder below the one with tomato.toml (no leading / and no ..)' "$(cd "$A" && tm $t seed vendor 2>&1 | norm)"
  printf '%s[seeds]\n"acme.example/loc" = { path = "../loc" }\n' "$head" > "$A/tomato.toml"
  printf 'x\n' >> "$W/loc/src/loc.tom"
  case "$(cd "$A" && tm $t seed vendor 2>&1 | norm)" in "error[E578]: HERE/app/tomato.toml: tomato.lock does not match this manifest: the files of the path seed acme.example/loc (../loc) changed since the lock was written (hash "*"... in tomato.lock, "*"... now): run \`tomato seed install\` and commit the new lock") ok "seed vendor: a lock that is out of date is an error (install first)";; *) bad "seed vendor: a lock that is out of date is an error (install first)" "$(cd "$A" && tm $t seed vendor 2>&1 | norm)";; esac
  cd "$work" || true
}
t_cli_seed_handles() { # host shortcuts and handles of tomato seed add, and the `# seeds:` line of a program (D117a); no network: a `git` shim serves a local repository for the hosts' URLs
  cli_setup
  if ! command -v git >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "seed handles: git is required in CI" || echo "skip: git is not installed, so the seed handle tests did not run"
    return
  fi
  W="$work/sh"; mkdir -p "$W"; cd "$W" || return 1
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t.t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t.t
  th="$W/home"; mkdir -p "$th"; here="$(pwd -P)"
  tm() { TOMATO_HOME="$th" "$@"; }
  norm() { sed "s#$here#HERE#g"; }
  # the seed `dave/gs` (a handle-shaped owner) in a repository with a tag, and a git that sends the four hosts' URLs to it and records them
  git init -q -b main "$W/gs"; mkdir -p "$W/gs/src"
  printf '[seed]\nname = "dave/gs"\nversion = "1.2.0"\ntomato = "0.51"\n' > "$W/gs/tomato.toml"
  printf 'export def hi() -> str:\n    return "hi from gs"\n' > "$W/gs/src/gs.tom"
  git -C "$W/gs" add -A >/dev/null && git -C "$W/gs" commit -q -m one && C1="$(git -C "$W/gs" rev-parse HEAD)" && git -C "$W/gs" tag v1
  git clone -q --bare "$W/gs" "$W/gs.git"
  mkdir -p "$W/shim"; real_git="$(command -v git)"
  cat > "$W/shim/git" <<EOF
#!/bin/sh
n=\$#
while [ \$n -gt 0 ]; do
  a="\$1"; shift
  case "\$a" in
    https://github.com/dave/gs.git|https://gitlab.com/dave/gs.git|https://codeberg.org/dave/gs.git|https://git.sr.ht/~dave/gs) echo "\$a" >> "$W/urls.log"; a="$W/gs.git" ;;
    https://*|ssh://*) echo "\$a" >> "$W/urls.log" ;;
  esac
  set -- "\$@" "\$a"; n=\$((n - 1))
done
GIT_ALLOW_PROTOCOL=https:ssh:file exec "$real_git" "\$@"
EOF
  chmod +x "$W/shim/git"; : > "$W/urls.log"
  PATH="$W/shim:$PATH"; export PATH
  head='[project]
name = "app"
version = "0.1.0"
tomato = "0.51"
'
  fresh() { rm -rf "$W/app"; mkdir -p "$W/app/src"; printf '%s' "$head" > "$W/app/tomato.toml"; }   # an empty project
  err() { (cd "$W/app" && tm $t "$@" 2>&1 | norm); }
  # ---- the four shortcuts: expanded before anything is done, only the URL is written
  for pair in "gh:dave/gs|https://github.com/dave/gs.git" "gitlab:dave/gs|https://gitlab.com/dave/gs.git" "codeberg:dave/gs|https://codeberg.org/dave/gs.git" "srht:~dave/gs|https://git.sr.ht/~dave/gs"; do
    word="${pair%%|*}"; url="${pair#*|}"; fresh
    r="$(err seed add "$word" --rev "$C1")"
    check "seed handles: $word is added from $url" "added dave/gs 1.2.0 to [seeds] of tomato.toml" "$(echo "$r" | sed -n 1p)"
    check "seed handles: $word: tomato.toml and tomato.lock hold the URL and the commit, never the shortcut" "git = \"$url\", rev = \"$C1\"|git = \"$url\"|0" "$(sed -n 's/^"dave\/gs" = { \(.*\) }$/\1/p' "$W/app/tomato.toml" | tr -d '\n')|$(sed -n 's/^\(git = ".*"\)$/\1/p' "$W/app/tomato.lock" | tr -d '\n')|$(cat "$W/app/tomato.toml" "$W/app/tomato.lock" | grep -c "$word")"
  done
  check "seed handles: each shortcut asked git for the URL it stands for" "https://github.com/dave/gs.git
https://gitlab.com/dave/gs.git
https://codeberg.org/dave/gs.git
https://git.sr.ht/~dave/gs" "$(awk '!seen[$0]++' "$W/urls.log")"
  fresh
  r="$(err seed add gitlab:dave/gs --tag v1 --test)"
  check "seed handles: a shortcut takes --tag (looked up once, its commit is the rev) and --test" "added dave/gs 1.2.0 to [test-seeds] of tomato.toml (tag v1 is at $(echo "$C1" | cut -c1-12))" "$(echo "$r" | sed -n 1p)"
  fresh
  r="$(err seed add gh:dave/gs --branch main)"
  check "seed handles: and --branch" "added dave/gs 1.2.0 to [seeds] of tomato.toml (branch main is at $(echo "$C1" | cut -c1-12))" "$(echo "$r" | sed -n 1p)"
  fresh
  # ---- what a shortcut or a name may be
  bads() { # NAME EXPECTED-START ARGS...: the command stops, and the message starts so
    n="$1"; e="$2"; shift 2; r="$(err seed add "$@")"
    case "$r" in "$e"*) ok "seed handles: $n" ;; *) bad "seed handles: $n" "expected: $e
got:      $r" ;; esac
  }
  bads "a shortcut needs --rev, --tag or --branch" 'error[E621]: a git seed needs one of --rev COMMIT (the full commit id), --tag TAG or --branch BRANCH: gh:dave/gs is https://github.com/dave/gs.git' gh:dave/gs
  bads "a shortcut is exactly USER/REPO" 'error[E621]: "gh:dave" is not a host shortcut: write gh:USER/REPO' gh:dave --rev "$C1"
  bads "a deeper path is not a shortcut" 'error[E621]: "gitlab:g/s/r" is not a host shortcut: write gitlab:USER/REPO (exactly one user and one repository; a repository in a deeper folder takes --git URL and --subdir)' gitlab:g/s/r --rev "$C1"
  bads "a Sourcehut user starts with ~" 'error[E621]: "srht:dave/gs" is not a host shortcut: a Sourcehut user starts with ~, so write srht:~USER/REPO' srht:dave/gs --rev "$C1"
  bads "a repository is written without .git" 'error[E621]: "codeberg:dave/gs.git" is not a host shortcut: write the repository without .git' codeberg:dave/gs.git --rev "$C1"
  bads "a user cannot start with a hyphen (it could be an option of git)" 'error[E621]: "gh:-x/gs" is not a host shortcut: a user and a repository have letters, digits, dots, underscores and hyphens only' gh:-x/gs --rev "$C1"
  bads "a word with another colon is no shortcut" 'error[E621]: "sftp:dave/gs" is not a seed: a word with a colon is a host shortcut, and the shortcuts are gh:USER/REPO' sftp:dave/gs --rev "$C1"
  bads "a URL is pointed at --git" 'error[E621]: "https://example.org/x.git" is not a seed:' https://example.org/x.git --rev "$C1"
  bads "a handle is recognised, and with no registry set up it is E571" 'error[E571]: there is no registry set up, so a seed cannot be looked up by name' dave/thing
  bads "a name with a version too" 'error[E571]: there is no registry set up' dave/thing@1.2.0
  bads "a domain owner is a registry seed as well" 'error[E571]: there is no registry set up' acme.example/json5 --index-only
  bads "a reserved handle is not one" 'error[E621]: "local/x" is not a seed name: the owner local has no dot, so it would be a handle, and it is not one (that name is reserved)' local/x
  bads "a std module's name is a reserved handle" 'error[E621]: "json/x" is not a seed name: the owner json has no dot, so it would be a handle, and it is not one (that name is reserved)' json/x
  bads "a key-like owner is not a handle" 'error[E621]: "k-abc/x" is not a seed name: the owner k-abc has no dot, so it would be a handle, and it is not one (a handle does not start with k-, which is for keys)' k-abc/x
  bads "a one-letter handle is too short" 'error[E621]: "d/x" is not a seed name: the owner d has no dot, so it would be a handle, and it is not one (a handle is 2 to 32 characters)' d/x
  bads "a capital letter is no seed name" 'error[E621]: "Dave/x" is not a seed name or a host shortcut: the owner has lowercase letters, digits, dots and hyphens only' Dave/x
  bads "a bad version after @" 'error[E621]: "dave/thing@1.2" has a version that is not one: it needs three numbers, MAJOR.MINOR.PATCH, such as 1.2.0' dave/thing@1.2
  usage_add='usage: tomato seed add NAME[@VERSION] [--registry NAME] [--allow-yanked] [--from-owner | --index-only] | --path DIR | --git URL | gh:USER/REPO (--rev COMMIT | --tag TAG | --branch BRANCH) [--subdir DIR] [--test] [--yes] [--offline]'
  check "seed handles: two words are one too many" "error: tomato seed add takes one seed at a time: 'gh:dave/gs' and 'gh:a/b' ($usage_add)" "$(cd "$W/app" && tm $t seed add gh:dave/gs gh:a/b 2>&1)"
  check "seed handles: a word does not go with --git" "error: a name or a shortcut ('gh:dave/gs') does not go with --path or --git: the name of a seed added from a folder or a git URL is the one in its own tomato.toml ($usage_add)" "$(cd "$W/app" && tm $t seed add gh:dave/gs --git "$W/gs.git" --rev "$C1" 2>&1)"
  check "seed handles: none of the refused words touched tomato.toml" "$(printf '%s' "$head")" "$(cat "$W/app/tomato.toml")"
  # ---- tomato seed check: a handle-shaped owner is accepted, with a note
  r="$(cd "$W/gs" && tm $t seed check 2>&1 | head -n 2)"
  check "seed handles: seed check accepts a handle as the owner, and says the registry grants it" "dave/gs 1.2.0: ok
note: the owner dave is a handle: a registry has to grant it (tomato seed request-handle dave, a reviewed pull request), and until it does, the seed is used from its git URL" "$r"
  # ---- the # seeds: line of a program
  fresh; : > "$W/urls.log"
  (cd "$W/app" && tm $t seed add gh:dave/gs --rev "$C1" >/dev/null 2>&1)
  lines_before="$(wc -l < "$W/urls.log" | tr -d ' ')"
  hdr() { # LINES... : a program whose leading comment block is the lines, then a main that uses the seed
    { printf '%s\n' "$@"; printf 'from gs import hi\n\n@main\ndef main():\n    print(hi())\n'; } > "$W/app/src/main.tom"
  }
  hdr '# seeds: dave/gs>=1.2'
  check "seeds header: a seed the project locks is used; the line is checked, not fetched" "hi from gs" "$(cd "$W/app" && tm $t run 2>&1)"
  check "seeds header: build reads it too" "wrote builds/app" "$(cd "$W/app" && tm $t build 2>&1)"
  hdr '#!/usr/bin/env tomato' '' '# a program' '# seeds: dave/gs' '# seeds: dave/gs>=1.0.1, dave/gs>=1.1' ''
  check "seeds header: after a #! line, comments and blank lines, several lines, a name alone or with a minimum" "hi from gs" "$(cd "$W/app" && tm $t run 2>&1)"
  printf '@main\ndef main():\n    print("no header")\n\n# seeds: dave/nothing\n' > "$W/app/src/main.tom"
  check "seeds header: a line below the first code is an ordinary comment" "no header" "$(cd "$W/app" && tm $t run 2>&1)"
  hdr '# seeds are good' '# seeds : dave/nothing' '#seeds:dave/gs'
  check "seeds header: other comments are comments, and # seeds: needs no space after the #" "hi from gs" "$(cd "$W/app" && tm $t run 2>&1)"
  hdr '# seeds: dave/gs>=1.3'
  check "seeds header: a minimum above the locked version is an error naming both" 'error[E622]: src/main.tom:1: the "# seeds:" line asks for dave/gs>=1.3.0, but tomato.lock has dave/gs 1.2.0: a minimum is met by the same version or a later one of the same compatible line
  = help: use a seed of that version (tomato seed update, or add it at another rev), or change the line' "$(err run)"
  hdr '# seeds: dave/gs>=2.0'
  check "seeds header: another major line does not meet it either" 'error[E622]: src/main.tom:1: the "# seeds:" line asks for dave/gs>=2.0.0, but tomato.lock has dave/gs 1.2.0' "$(err run | head -n 1 | sed 's/\(lock has dave\/gs 1.2.0\): .*/\1/')"
  hdr '# seeds: dave/gs, other.example/x>=1.0'
  check "seeds header: a seed the project does not list is an error with the command to run" 'error[E622]: src/main.tom:1: the "# seeds:" line names the seed other.example/x>=1.0.0, but tomato.toml does not list it in [seeds]
  = help: tomato seed add NAME adds a seed of a registry by its name (owner/name, an alias or a short name; tomato seed registry add sets a registry up), and tomato seed add gh:USER/REPO --rev COMMIT (or --git URL, or --path DIR) one from where it lives' "$(err run)"
  hdrbad() { # NAME EXPECTED LINES...: a line that cannot be read
    n="$1"; e="$2"; shift 2; hdr "$@"; r="$(err run)"
    case "$r" in "$e"*) ok "seeds header: $n" ;; *) bad "seeds header: $n" "expected: $e
got:      $r" ;; esac
  }
  hdrbad "no seed after the colon" 'error[E622]: src/main.tom:1: the "# seeds:" line names no seed: write # seeds: dave/thing>=1.2' '# seeds:'
  hdrbad "an empty entry" 'error[E622]: src/main.tom:1: the "# seeds:" line has an empty entry (a comma with no seed beside it)' '# seeds: dave/gs,'
  hdrbad "only >= is a comparison" 'error[E622]: src/main.tom:1: "dave/gs==1.2" in the "# seeds:" line is not NAME or NAME>=VERSION: a version is written as a minimum, dave/thing>=1.2 (the line has no other comparison)' '# seeds: dave/gs==1.2'
  hdrbad "a space inside a name" 'error[E622]: src/main.tom:1: "dave/gs 1.2" in the "# seeds:" line is not NAME or NAME>=VERSION' '# seeds: dave/gs 1.2'
  hdrbad "a version needs two numbers at least" 'error[E622]: src/main.tom:1: ">=1" in the "# seeds:" line is not a version: it needs MAJOR.MINOR or MAJOR.MINOR.PATCH, such as 1.0 or 1.2.0' '# seeds: dave/gs>=1'
  hdrbad "a name with no owner" 'error[E622]: src/main.tom:1: "gs" in the "# seeds:" line is not a seed name: a seed name is owner/name with exactly one slash' '# seeds: gs'
  hdrbad "the line number is the line of the bad entry" 'error[E622]: src/main.tom:3: "Dave/gs" in the "# seeds:" line is not a seed name:' '# one' '# two' '# seeds: Dave/gs'
  hdrbad "a host shortcut is not a seed name in the line" 'error[E622]: src/main.tom:1: "gh:dave/gs" in the "# seeds:" line is not a seed name' '# seeds: gh:dave/gs'
  # ---- never the network: nothing above ran git again, and a missing copy is the error that says to install
  check "seeds header: run and build never started git (the URL log is as it was after the add)" "$lines_before" "$(wc -l < "$W/urls.log" | tr -d ' ')"
  hdr '# seeds: dave/gs>=1.2'
  rm -rf "$th/seeds/store"
  r="$(err run)"
  case "$r" in "error[E569]: HERE/app/tomato.toml: the seed dave/gs is not in the seed store ("*"
  = help: run: tomato seed install") ok "seeds header: a locked seed that is not in the store is the error to run tomato seed install" ;; *) bad "seeds header: a locked seed that is not in the store is the error to run tomato seed install" "$r" ;; esac
  r="$(err build)"
  case "$r" in "error[E569]: "*"run: tomato seed install"*) ok "seeds header: and build says the same" ;; *) bad "seeds header: and build says the same" "$r" ;; esac
  check "seeds header: the failed run and build did not fetch" "$lines_before" "$(wc -l < "$W/urls.log" | tr -d ' ')"
  check "seeds header: seed install brings it back (the only command that fetches)" "hi from gs" "$(cd "$W/app" && tm $t seed install >/dev/null 2>&1; tm $t run 2>&1)"
  # ---- a program with no project has no lock of the project's: with no registry it cannot be locked (the registry's half is t_cli_registry, step 6)
  mkdir -p "$W/lone"; printf '# seeds: dave/gs>=1.2\n@main\ndef main():\n    print(1)\n' > "$W/lone/x.tom"
  check "seeds header: a program outside every project with a # seeds: line and no lock is an error that says how to lock it" 'error[E622]: x.tom: the "# seeds:" line names dave/gs>=1.2.0, but there is no x.tom.lock beside the program, and a program outside every project has no tomato.toml to say where the seeds come from
  = help: tomato seed install x.tom locks them from your registry (run and build never fetch); or start a project (tomato init)' "$(cd "$W/lone" && tm $t run x.tom 2>&1 | norm)"
  check "seeds header: and so is build" "error[E622]: x.tom: the \"# seeds:\" line names dave/gs>=1.2.0, but there is no x.tom.lock beside the program" "$(cd "$W/lone" && tm $t build x.tom -o xb 2>&1 | norm | head -n 1 | sed 's/ beside the program, and a program.*/ beside the program/')"
  check "seeds header: seed install of that program needs a registry (no git seed can be named in the line)" "error[E571]: there is no registry set up, so a seed cannot be looked up by name" "$(cd "$W/lone" && tm $t seed install x.tom 2>&1 | head -n 1)"
  printf '@main\ndef main():\n    print(1)\n' > "$W/lone/y.tom"
  check "seeds header: a program with no line runs as before" "1" "$(cd "$W/lone" && tm $t run y.tom 2>&1)"
  cd "$root" || return 1
}
t_cli_registry() { # the index client (D133a, stage 4 of docs/package-registry-design.md): registry add/update, aliases, add NAME, signatures, yanks, MVS, the lock, install; against the signed fixture index of tests/registry, from local git repos only (a `git` shim maps the fixture's https URLs), no network
  part="${1:-1}"; cli_setup
  if ! command -v git >/dev/null 2>&1 || ! command -v ssh-keygen >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "registry: git and ssh-keygen are required in CI" || echo "skip: git or ssh-keygen is not installed, so the registry tests did not run"
    return
  fi
  W="$work/rg$part"; mkdir -p "$W"; cd "$W" || return 1
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t.t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t.t
  th="$W/home"; mkdir -p "$th"; here="$(pwd -P)"; RG="$root/tests/registry"
  tm() { TOMATO_HOME="$th" "$@"; }
  norm() { sed "s#$here#HERE#g"; }
  has() { case "$3" in *"$2"*) ok "$1";; *) bad "$1" "expected to contain: $2
got: $3";; esac; }
  sum256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d' ' -f1; else sha256sum | cut -d' ' -f1; fi; }
  indep_hash() { printf 'sha256:%s' "$(cd "$1" && find . -type f ! -path './.git/*' ! -path './builds/*' | sed 's#^\./##' | LC_ALL=C sort | while read -r f; do m=644; [ -x "$f" ] && m=755; printf '%s  %s  %s\n' "$(sum256 < "$f")" "$m" "$f"; done | sum256)"; }
  fp() { awk -v k="$1" '$1 == k { print $2 }' "$RG/fingerprints.txt"; }
  commit_of() { awk -v n="$1" -v v="$2" '$1 == n && $2 == v { print $3 }' "$RG/commits.txt"; }
  # the seeds' repositories (deterministic commits: the ids in the checked-in index are the ones made here), and the index as a git repository
  (cd "$root" && "$t" run --no-warnings tests/registry/gen.tom sources "$W/src") >/dev/null
  cp -R "$RG/index" "$W/idx"; git init -q -b main "$W/idx"; git -C "$W/idx" add -A >/dev/null; git -C "$W/idx" commit -q -m index
  real_git="$(command -v git)"; mkdir -p "$W/shim"
  cat > "$W/shim/git" <<EOS
#!/bin/sh
n=\$#
while [ \$n -gt 0 ]; do
  a="\$1"; shift
  case "\$a" in
    https://git.fixture.example/*) p="\${a#https://git.fixture.example/}"; echo "\$a" >> "$W/urls.log"; a="$W/src/\$p" ;;
  esac
  set -- "\$@" "\$a"; n=\$((n - 1))
done
GIT_ALLOW_PROTOCOL=https:ssh:file exec "$real_git" "\$@"
EOS
  chmod +x "$W/shim/git"; : > "$W/urls.log"; PATH="$W/shim:$PATH"; export PATH
  # a stand-in for curl, which the owner's own server and the live check of a domain use: only https is served (the call must say --proto =https), from the fixture's
  # wellknown folder copied to $W/wk (so a test may change what a domain serves); every request is logged
  cp -R "$RG/wellknown" "$W/wk"
  cat > "$W/shim/curl" <<EOS
#!/bin/sh
proto=""; url=""
while [ \$# -gt 0 ]; do case "\$1" in --proto) proto="\$2"; shift ;; --) shift; url="\$1" ;; esac; shift; done
echo "\$proto \$url" >> "$W/curl.log"
[ "\$proto" = "=https" ] || { echo "curl: protocol not restricted to https" >&2; exit 2; }
p="\${url#https://}"
if [ "\$p" != "\$url" ] && [ -f "$W/wk/\$p" ]; then cat "$W/wk/\$p"; exit 0; fi
echo "curl: (22) The requested URL returned error: 404" >&2; exit 22
EOS
  chmod +x "$W/shim/curl"; : > "$W/curl.log"
  MAINT="$(cat "$RG/keys/maint.pub")"
  head='[project]
name = "app"
version = "0.1.0"
tomato = "0.51"
'
  fresh() { rm -rf "${W:?}/app"; mkdir -p "$W/app/src"; printf '%s' "$head" > "$W/app/tomato.toml"; }
  ap() { (cd "$W/app" && tm $t "$@" 2>&1 | norm); }          # a command in the project, its output with the folder named HERE
  lock_field() { sed -n "\#^name = \"$2\"#,/^seeds/p" "$W/app/tomato.lock" | sed -n "s/^$1 = \"\(.*\)\"/\1/p"; }
  short() { echo "$1" | cut -c1-12; }
  if step 1; then
  # ---- the fixture itself: the commits are deterministic, and index/ is what tests/registry/gen.tom writes
  check "fixture: the commits of the seed repositories are the ones the checked-in index names" "$(cat "$RG/commits.txt")" "$(cat "$W/src/commits.txt")"
  (cd "$root" && "$t" run --no-warnings tests/registry/gen.tom main "$W/regen") >/dev/null 2>&1; diff -r "$W/regen" "$RG/index" >/dev/null 2>&1 && diff -r "$W/regen-wellknown" "$RG/wellknown" >/dev/null 2>&1 && ok "fixture: tests/registry/index and wellknown are exactly what gen.sh writes (signed with the test keys)" || bad "fixture: tests/registry/index and wellknown are exactly what gen.sh writes" "$(diff -r "$W/regen" "$RG/index" | head -5; diff -r "$W/regen-wellknown" "$RG/wellknown" | head -5)"
  # ---- no registry set up, aliases, and a settings file that already has other content
  fresh
  check "registry: with none set up, list says how to set one up" "no registry is set up (tomato seed registry add NAME URL [--maintainer KEY])" "$(tm $t seed registry list 2>&1)"
  check "registry: update with none set up is an error" "error[E679]: there is no registry set up
  = help: tomato seed registry add NAME URL [--maintainer KEY]" "$(tm $t seed registry update 2>&1)"
  check "alias: none set" "no aliases are set (tomato seed alias NAME OWNER/NAME)" "$(tm $t seed alias --list 2>&1)"
  printf '# my settings\n[limits]\nexp_bits = 70000   # kept\n' > "$th/config.toml"
  check "alias: set" "alias j5 = acme.example/json5 in $th/config.toml" "$(tm $t seed alias j5 acme.example/json5 2>&1)"
  check "alias: the file keeps its comments and its [limits] table, and gets the alias" "# my settings
[limits]
exp_bits = 70000   # kept

[aliases]
j5 = \"acme.example/json5\"" "$(cat "$th/config.toml")"
  check "alias: list" "j5 = acme.example/json5" "$(tm $t seed alias 2>&1)"
  check "alias: an alias is a bare name" "error[E679]: \"a/b\" cannot be an alias: a seed name has lowercase letters, digits, underscores and hyphens only" "$(tm $t seed alias a/b acme.example/json5 2>&1)"
  check "alias: it stands for a full name" "error[E679]: \"json5\" is not a seed name: a seed name is owner/name with exactly one slash (an alias stands for a full owner/name)" "$(tm $t seed alias k json5 2>&1)"
  check "alias: with no registry, a bare name that is an alias is E571" "error[E571]: there is no registry set up, so a seed cannot be looked up by name
  = help: tomato seed registry add NAME URL [--maintainer KEY] sets one up; or add the seed from where it lives: tomato seed add gh:USER/REPO --rev COMMIT, tomato seed add --git URL --rev COMMIT, or --path DIR" "$(ap seed add j5 --index-only)"
  check "alias: unalias" "removed the alias j5 from $th/config.toml" "$(tm $t seed unalias j5 2>&1)"
  check "alias: an unknown alias is an error" "error[E679]: there is no alias \"j5\" in $th/config.toml" "$(tm $t seed unalias j5 2>&1)"
  # ---- registry add: the settings are written, the index is fetched and checked, a bad one leaves nothing behind
  r="$(tm $t seed registry add fixture "$W/idx" --maintainer "$MAINT" 2>&1 | norm)"
  C0="$(git -C "$W/idx" rev-parse HEAD)"
  check "registry add: what it says" "added the registry fixture (HERE/idx) to HERE/home/config.toml as the default
registry fixture: fetched the index at $(short "$C0") (5 seeds; policy level 0: structural checks only)" "$r"
  check "registry add: the settings file, after the aliases' table (its comments and [limits] are kept)" "# my settings
[limits]
exp_bits = 70000   # kept

[aliases]

[registry]
default = \"fixture\"

[registries.fixture]
index = \"$W/idx\"
maintainers = [\"$(awk '{print $1 " " $2}' "$RG/keys/maint.pub")\"]" "$(cat "$th/config.toml")"
  check "registry list" "fixture (default)  $W/idx  index at $(short "$C0"); 1 maintainer key; honors maintainer yanks" "$(tm $t seed registry list 2>&1)"
  check "registry update: nothing new" "registry fixture: already at $(short "$C0") (5 seeds)" "$(tm $t seed registry update 2>&1)"
  git -C "$W/idx" commit -q --allow-empty -m again; C1="$(git -C "$W/idx" rev-parse HEAD)"
  check "registry update: a new commit of the index" "registry fixture: updated $(short "$C0") -> $(short "$C1") (5 seeds; policy level 0: structural checks only)" "$(tm $t seed registry update fixture 2>&1)"
  # ---- fifth audit 12: an update that drops a statement says so, and one that goes back in time says so
  sed -i.bak 's/returns wrong numbers for 1e400/returns right numbers for 1e400/' "$W/idx/seeds/acme.example/json5.toml"; rm -f "$W/idx/seeds/acme.example/json5.toml.bak"
  GIT_COMMITTER_DATE="2030-01-01T00:00:00Z" GIT_AUTHOR_DATE="2030-01-01T00:00:00Z" git -C "$W/idx" commit -q -a -m tamper; C2="$(git -C "$W/idx" rev-parse HEAD)"
  check "registry update: a statement that no longer verifies is said, and the new index is taken" "registry fixture: updated $(short "$C1") -> $(short "$C2") (5 seeds; policy level 0: structural checks only)
warning: registry fixture: 1 statement is ignored in this update (a signature that does not verify, or a key that does not hold), and what it says does not count:
  seeds/acme.example/json5.toml: yank statement 1 is ignored: the signature does not verify" "$(tm $t seed registry update 2>&1)"
  has "seed info: lists the ignored statements of the seed" "ignored statements of this seed (they do not count; the index may have been edited):
  seeds/acme.example/json5.toml: version statement 6 is ignored" "$(tm $t seed info acme.example/json5 2>&1)"
  git -C "$W/idx" reset -q --hard "$C1"
  check "registry update: an index that went back in time says so" "registry fixture: updated $(short "$C2") -> $(short "$C1") (5 seeds; policy level 0: structural checks only)
warning: registry fixture: the new commit $(short "$C1") is older than the one before ($(short "$C2")): the index went back in time, so what was added since (a yank among it) is gone; a mirror that serves an old copy does this, and so does a registry that rolls back on purpose" "$(tm $t seed registry update 2>&1)"
  check "registry add: the same name twice is refused" "error[E679]: the registry fixture is already in $th/config.toml: edit it there, or choose another name" "$(tm $t seed registry add fixture "$W/idx" 2>&1)"
  check "registry add: a registry name is lowercase" "error[E679]: \"Fix\" is not a registry name: a registry name starts with a lowercase letter" "$(tm $t seed registry add Fix "$W/idx" 2>&1)"
  check "registry add: a key that is not a key" "error[E679]: \"nope\" is not a maintainer key: a public key is written \`ssh-ed25519 AAAA...\` (what ssh-keygen -t ed25519 puts in the .pub file)" "$(tm $t seed registry add k2 "$W/idx" --maintainer nope 2>&1)"
  check "registry add: an unusable URL" "error[E679]: \"relative/dir\" cannot be the index of a registry: a folder on this machine is written as an absolute path or file:///path (a relative path would depend on where the command runs)" "$(tm $t seed registry add k3 relative/dir 2>&1)"
  cp "$th/config.toml" "$W/config.before"
  has "registry add: a repository that does not exist leaves the settings as they were" "error[E599]: fetching HEAD from /nonexistent/idx failed:" "$(tm $t seed registry add u /nonexistent/idx 2>&1)"
  cmp -s "$th/config.toml" "$W/config.before" && ok "registry add: ... and the settings file is exactly as it was" || bad "registry add: the settings file after a failed add" "$(diff "$W/config.before" "$th/config.toml")"
  rm -rf "${W:?}/nix"; mkdir -p "$W/nix"; echo hi > "$W/nix/x"; git init -q -b main "$W/nix"; git -C "$W/nix" add -A >/dev/null; git -C "$W/nix" commit -q -m n
  check "registry add: a repository that is not an index is refused, and named" "error[E680]: HERE/nix is not an index of seeds: its top folder has no config.toml (is the registry URL right?)" "$(tm $t seed registry add nix "$W/nix" 2>&1 | norm)"
  cmp -s "$th/config.toml" "$W/config.before" && ok "registry add: ... and the settings file is as it was" || bad "registry add: a repository that is not an index changed the settings"
  rm -rf "${W:?}/bad"; mkdir -p "$W/bad"; cp -R "$RG/index/." "$W/bad/"; ln -s /etc/passwd "$W/bad/evil"; git init -q -b main "$W/bad"; git -C "$W/bad" add -A >/dev/null; git -C "$W/bad" commit -q -m bad
  has "registry add: an index with a symbolic link is refused (nothing is checked out, so nothing can point outside)" "evil is a symbolic link, which a seed cannot contain" "$(tm $t seed registry add bad "$W/bad" 2>&1)"
  cmp -s "$th/config.toml" "$W/config.before" && ok "registry add: ... and the settings file is as it was" || bad "registry add: a symlink index changed the settings"
  [ ! -d "$th/seeds/index/bad" ] && [ -d "$th/seeds/index/fixture" ] && ok "registry add: ... and no copy of it was kept" || bad "registry add: copies kept: $(ls "$th/seeds/index")"
  check "registry: an unknown command" "error[E679]: unknown registry command \"frob\" (the commands are add, update and list)" "$(tm $t seed registry frob 2>&1)"
  printf '\n[registries.worse]\nindex = 5\n' >> "$th/config.toml"
  check "registry: a setting of the wrong kind in config.toml is an error that names it" "error[E679]: $th/config.toml: registries.worse.index must be text, not an integer" "$(tm $t seed registry list 2>&1)"
  cp "$W/config.before" "$th/config.toml"; printf '\n[registries.worse]\nindex = "/x"\nflavor = 1\n' >> "$th/config.toml"
  check "registry: an unknown setting is an error" "error[E679]: $th/config.toml: unknown setting registries.worse.flavor (the settings of [registries.worse] are index, maintainers, only_listed, honor_maintainer_yanks)" "$(tm $t seed registry list 2>&1)"
  cp "$W/config.before" "$th/config.toml"
  # ---- add: a short name, a full name, a version, a handle, an alias
  fresh
  r="$(ap seed add json5)"
  check "add: a short name of the registry, with the summary before the change" "short name json5 of the registry fixture: acme.example/json5
acme.example/json5 1.2.0  signed by domain acme.example (key $(fp acme2)), first seen 2026-11-01, 5 versions, similar to: none
imported as: from json5 import ...
status: listed (policy level 0: structural checks only), no endorsements or test results collected by this client
short name: json5 (granted 2026-12-03 by a maintainer of fixture)
note: the owner has changed its key 1 time; this version is signed by the key $(fp acme2)
owner proof: https://acme.example/.well-known/tomato-seeds.toml lists the owner's key $(fp acme2) (checked now)
added acme.example/json5 1.2.0 to [seeds] of HERE/app/tomato.toml
acme.example/json5 1.2.0  $(indep_hash "$RG/seeds-src/acme.example/json5/1.2.0")  (registry fixture, git https://git.fixture.example/acme.example/json5.git $(short "$(commit_of acme.example/json5 1.2.0)"))
other.example/strutil 0.4.1  $(indep_hash "$RG/seeds-src/other.example/strutil/0.4.1")  (registry fixture, git https://git.fixture.example/other.example/strutil.git $(short "$(commit_of other.example/strutil 0.4.1)"))
wrote tomato.lock (2 seeds)" "$r"
  check "add: the manifest holds the full name and the minimum, never the short name" '"acme.example/json5" = "1.2.0"' "$(sed -n '/^\[seeds\]/,$p' "$W/app/tomato.toml" | sed 1d)"
  check "add: the lock names the registry" 'index = "fixture"' "$(grep '^index' "$W/app/tomato.lock")"
  check "add: the lock holds the registry entry: source, git, commit, key, hash, requirements" "registry|https://git.fixture.example/acme.example/json5.git|$(commit_of acme.example/json5 1.2.0)|$(fp acme2)|$(indep_hash "$RG/seeds-src/acme.example/json5/1.2.0")|other.example/strutil 0.4.1" "$(lock_field source acme.example/json5)|$(lock_field git acme.example/json5)|$(lock_field commit acme.example/json5)|$(lock_field key acme.example/json5)|$(lock_field hash acme.example/json5)|$(sed -n '/^name = "acme.example\/json5"/,/^$/p' "$W/app/tomato.lock" | sed -n 's/^seeds = \["\(.*\)"\]/\1/p')"
  check "add: the seed it needs is locked too, with the key of its own owner, and is not test_only" "registry|$(fp other)|0" "$(lock_field source other.example/strutil)|$(lock_field key other.example/strutil)|$(sed -n '/^name = "other.example\/strutil"/,/^$/p' "$W/app/tomato.lock" | grep -c test_only)"
  printf 'from json5 import version\n\n@main\ndef main():\n    print(version())\n' > "$W/app/src/main.tom"
  check "add: a program uses the seed and the seed it needs" "json5 1.2.0 with strutil 0.4.1" "$(ap run)"
  # run and build never read the index: without the local copy they work the same
  rm -rf "${th:?}/seeds/index"
  check "add: run reads no index" "json5 1.2.0 with strutil 0.4.1" "$(ap run)"
  check "add: verify checks the store copies of both" "verified 2 copies of 2 locked seeds: all match tomato.lock" "$(ap seed verify | tail -1)"
  tm $t seed registry update >/dev/null 2>&1
  fresh; r="$(ap seed add dave/thing)"
  has "add: a handle owner is shown as granted by the registry, not as verified by a domain" "dave/thing 1.0.0  signed by handle dave (granted 2026-11-20 by the registry fixture) (key $(fp dave)), first seen 2026-11-20, 1 version, similar to: none" "$r"
  fresh; r="$(ap seed add acme.example/json5@1.0.0)"
  has "add: a version named with @ (an older one, signed by the key the owner has since retired)" "added acme.example/json5 1.0.0 to [seeds]" "$r"
  check "add: that version's lock has no dependency" "1" "$(grep -c '^\[\[seed\]\]' "$W/app/tomato.lock")"
  fresh; tm $t seed alias j5 acme.example/json5 >/dev/null 2>&1; r="$(ap seed add j5@1.2.0 --test)"
  has "add: an alias of the user's own, and --test" "alias j5 of $th/config.toml: acme.example/json5" "$(echo "$r" | sed "s#HERE/home#$th#")"
  has "add: --test writes [test-seeds]" 'added acme.example/json5 1.2.0 to [test-seeds]' "$r"
  check "add: and the lock marks both seeds test_only" "2" "$(grep -c 'test_only = true' "$W/app/tomato.lock")"
  tm $t seed unalias j5 >/dev/null 2>&1
  fresh; ap seed add acme.example/json5@1.2.0 >/dev/null; ap seed add acme.example/json5@1.0.0 >/dev/null
  check "add: a lower version of the same line does not lower the requirement" "1.2.0" "$(sed -n 's/^"acme.example\/json5" = "\(.*\)"/\1/p' "$W/app/tomato.toml")"
  fresh; ap seed add acme.example/json5@1.2.0 >/dev/null; r="$(ap seed add acme.example/json5@1.0.0)"
  has "add: ... and it says that the higher minimum stays (fifth audit 22)" "note: tomato.toml already asks for acme.example/json5 1.2.0, which is newer than 1.0.0: the minimum stays 1.2.0 (add never lowers a requirement), so 1.2.0 is what is locked, not the 1.0.0 the summary above is about" "$r"
  fi
  if step 2; then
  tm $t seed registry add fixture "$W/idx" --maintainer "$MAINT" >/dev/null 2>&1
  # ---- the checks of what the index says
  fresh; r="$(ap seed add acme.example/json5@1.2.1)"
  check "check: a statement signed by a key the owner retired before it was accepted is ignored, and the error says so" "error[E682]: acme.example/json5 has no version 1.2.1 in the registry fixture (its versions: 1.0.0, 1.1.0, 1.2.0, 1.3.0, 2.0.0-rc.1)
  = note: statements of the index that were ignored:
  seeds/acme.example/json5.toml: version statement 6 is ignored: it is signed by $(fp acme1), which was retired before the statement was accepted" "$r"
  r="$(ap seed add other.example/strutil@0.4.0)"
  check "check: a statement changed after it was signed (the commit) is ignored" "error[E682]: other.example/strutil has no version 0.4.0 in the registry fixture (its versions: 0.3.0, 0.4.1, 0.5.0)
  = note: statements of the index that were ignored:
  seeds/other.example/strutil.toml: version statement 2 is ignored: the signature does not verify" "$r"
  r="$(ap seed add rogue.example/evil)"
  has "check: a statement signed by another owner's key is ignored, so the seed has no version" "error[E682]: rogue.example/evil has no version that this registry vouches for" "$r"
  has "check: ... and the error names the statement and the key" "version statement 1 is ignored: it is signed by $(fp acme2), which is not a key of rogue.example" "$r"
  r="$(ap seed add nobody.example/x)"
  has "check: a seed the index does not have is asked of its owner's own server (a domain with none says so)" "error[E687]: https://nobody.example/.well-known/tomato-seeds.toml could not be fetched" "$r"
  has "check: ... and with --index-only the index is all there is" "error[E682]: the registry fixture has no seed nobody.example/x" "$(ap seed add nobody.example/x --index-only)"
  r="$(ap seed add strutil)"
  check "names: a short name that was released is not one: the candidates are listed" "error[E682]: strutil is not an alias or a short name of the registry fixture, and the index has 1 seed of that name:
  other.example/strutil  (3 versions, owner domain)
  = help: add one by its full name (tomato seed add other.example/strutil), or set an alias (tomato seed alias strutil other.example/strutil)" "$r"
  r="$(ap seed add evil)"
  has "names: a short name granted by a key that is not a maintainer's is not one" "error[E682]: evil is not an alias or a short name of the registry fixture, and the index has 1 seed of that name:
  rogue.example/evil  (0 versions, owner domain)" "$r"
  r="$(ap seed add Bad_Name)"
  has "names: a bare word that is not a seed name" 'error[E621]: "Bad_Name" is not a seed name or a host shortcut: a seed name starts with a lowercase letter' "$r"
  r="$(ap seed add json5 --registry nope)"
  check "names: a registry that is not set up" "error[E679]: --registry nope names the registry \"nope\", but $th/config.toml has no [registries.nope] (it has: fixture)
  = help: tomato seed registry add nope URL" "$(echo "$r" | sed "s#HERE/home#$th#")"
  # ---- yanks: listing only
  fresh; r="$(ap seed add acme.example/json5)"
  has "yank: add chooses the newest version that is not yanked or a pre-release (1.3.0 is a maintainer's yank, 1.1.0 the owner's, 2.0.0-rc.1 a pre-release)" "added acme.example/json5 1.2.0 to [seeds]" "$r"
  fresh; r="$(ap seed add acme.example/json5@1.3.0)"
  has "yank: a version a maintainer yanked is still added when it is named, with a warning (it hides it from the listing only)" "warning: acme.example/json5 1.3.0 is yanked by a maintainer of the registry (malware): exfiltrates ~/.ssh: see the advisory" "$r"
  has "yank: ... and it is added" "added acme.example/json5 1.3.0 to [seeds]" "$r"
  fresh; r="$(ap seed add acme.example/json5@1.1.0)"
  has "yank: a version its owner yanked (a bug) is added when named, with a warning" "warning: acme.example/json5 1.1.0 is yanked by its owner (bug): returns wrong numbers for 1e400" "$r"
  fresh; r="$(ap seed add other.example/strutil@0.3.0)"
  check "yank: a version its owner yanked as malware is not added unless --allow-yanked says so" "error[E685]: other.example/strutil 0.3.0 is yanked by its owner (malware): steals tokens: its owner says it is malware, so it is not added (add --allow-yanked to add it anyway)" "$r"
  [ ! -f "$W/app/tomato.lock" ] && ok "yank: ... and nothing was written" || bad "yank: a refused add wrote a lock"
  r="$(ap seed add other.example/strutil@0.3.0 --allow-yanked)"
  has "yank: --allow-yanked adds it, with the warning" "added other.example/strutil 0.3.0 to [seeds]" "$r"
  # a registry that ignores the maintainers' yanks (the user's setting) offers 1.3.0
  cp "$th/config.toml" "$W/config.before"; sed 's/^\[registries.fixture\]$/[registries.fixture]\nhonor_maintainer_yanks = false/' "$W/config.before" > "$th/config.toml"
  fresh; r="$(ap seed add acme.example/json5)"
  has "yank: with honor_maintainer_yanks = false the maintainers' yank is not honored" "added acme.example/json5 1.3.0 to [seeds]" "$r"
  cp "$W/config.before" "$th/config.toml"
  # a registry with no maintainer key: no short name, no handle, no maintainer yank
  tm $t seed registry add plain "$W/idx" >/dev/null 2>&1
  fresh; r="$(ap seed add dave/thing --registry plain)"
  has "maintainers: with no maintainer key a handle is not granted, so its seed is not vouched for" "error[E682]: dave/thing has no version that this registry vouches for: the maintainers of this registry have not granted the handle dave" "$r"
  fresh; r="$(ap seed add json5 --registry plain)"
  has "maintainers: ... and a short name is not one" "error[E682]: json5 is not an alias or a short name of the registry plain" "$r"
  fresh; r="$(ap seed add acme.example/json5 --registry plain)"
  has "maintainers: a plain owner/name still works (use is open), and the maintainers' yank of 1.3.0 is not seen" "added acme.example/json5 1.3.0 to [seeds]" "$r"
  check "registries: the lock keeps the project on the registry it began with" "error[E679]: tomato.lock holds seeds from the registry plain, and --registry fixture would mix registries in one lock" "$(ap seed add dave/thing --registry fixture)"
  # ---- what the owner signed against what is at the commit (a fresh store: the liar's content hash must not be found there)
  rm -rf "${th:?}/seeds/store"
  fresh; r="$(ap seed add dave/liar@1.0.0)"
  has "entry: a content hash that is not the files' is refused" "error[E601]: HERE/app/tomato.toml: the seed dave/liar fetched from https://git.fixture.example/dave/liar.git at" "$r"
  [ -z "$(find "$th/seeds/store" -type f 2>/dev/null | head -1)" ] && ok "entry: ... and nothing of it is in the store" || bad "entry: the store holds files after a hash mismatch"
  r="$(ap seed add dave/liar@1.1.0)"
  has "entry: a tomato.toml that says another version than the signed entry" "error[E684]: HERE/app/tomato.toml: the seed dave/liar 1.1.0" "$r"
  has "entry: ... says which" "says its version is 1.0.5 in its tomato.toml, but its signed entry in the index says 1.1.0" "$r"
  r="$(ap seed add dave/liar@1.2.0)"
  has "entry: a [seeds] table that the signed entry does not have" "needs other.example/strutil 0.4.1 by its tomato.toml, but its signed entry in the index says none" "$r"
  # ---- minimal version selection
  fresh; ap seed add acme.example/json5@1.0.0 >/dev/null; r="$(ap seed add other.example/strutil@0.5.0)"
  has "mvs: two requirements on different lines of one seed name who asked for each" "error[E683]: acme.example/json5 is asked for on two incompatible lines: 1.0.0 by tomato.toml, and 2.0.0-rc.1 by tomato.toml -> other.example/strutil 0.5.0
  = help: one program holds one copy of a seed; move one of the requirers to the other line (a new major version, or a new minor one below 1.0, is another line)" "$r"
  check "mvs: ... and tomato.toml is as it was" "acme.example/json5" "$(sed -n 's/^"\(.*\)" = .*/\1/p' "$W/app/tomato.toml")"
  fresh; r="$(ap seed add other.example/strutil@0.5.0)"
  has "mvs: a pre-release that a requirement names exactly is used (strutil 0.5.0 needs json5 2.0.0-rc.1)" "acme.example/json5 2.0.0-rc.1" "$r"
  fresh; printf '\n[seeds]\n"acme.example/json5" = "1.0.0"\n"other.example/strutil" = "0.4.1"\n' >> "$W/app/tomato.toml"; r="$(ap seed install)"
  has "mvs: the project's own minimums are what is locked when nothing asks for more" "wrote tomato.lock (2 seeds)" "$r"
  check "mvs: json5 stays at the project's 1.0.0 (nothing is raised by itself)" "1.0.0" "$(lock_field version acme.example/json5)"
  fresh; printf '\n[seeds]\n"acme.example/json5" = "1.2.0"\n"other.example/strutil" = "0.4.0"\n' >> "$W/app/tomato.toml"; ap seed install >/dev/null
  check "mvs: json5 1.2.0 asks for strutil 0.4.1, which is higher than the project's 0.4.0 (a version the index does not even hold), so 0.4.1 is locked" "0.4.1" "$(lock_field version other.example/strutil)"
  fresh; printf '\n[seeds]\n"acme.example/json5" = "1.7.0"\n' >> "$W/app/tomato.toml"; r="$(ap seed install)"
  has "mvs: a version the index does not have is an error that lists the ones it has" "the registry fixture has no version 1.7.0 of acme.example/json5 (asked for by tomato.toml); its versions: 1.0.0, 1.1.0, 1.2.0, 1.3.0, 2.0.0-rc.1" "$r"
  fi
  if step 3; then
  tm $t seed registry add fixture "$W/idx" --maintainer "$MAINT" >/dev/null 2>&1
  # ---- install: from the manifest (the index), from the lock alone (no index), offline, locked
  fresh; printf '\n[seeds]\n"acme.example/json5" = "1.2.0"\n' >> "$W/app/tomato.toml"
  r="$(ap seed install)"
  has "install: a manifest that needs the index is resolved from it" "wrote tomato.lock (2 seeds)" "$r"
  cp "$W/app/tomato.lock" "$W/lock.install"; fresh; ap seed add json5 >/dev/null
  cmp -s "$W/app/tomato.lock" "$W/lock.install" && ok "install: the lock is the one add writes" || bad "install: the lock differs from add's" "$(diff "$W/app/tomato.lock" "$W/lock.install")"
  printf 'from json5 import version\n\n@main\ndef main():\n    print(version())\n' > "$W/app/src/main.tom"
  rm -rf "${th:?}/seeds/index"
  has "install: --locked needs no index and no network when the lock covers the manifest" "tomato.lock is up to date" "$(ap seed install --locked --offline)"
  check "install: a program runs from the lock and the store" "json5 1.2.0 with strutil 0.4.1" "$(ap run)"
  rm -rf "${th:?}/seeds/store"
  check "install: a missing store copy is the error of every build, with the command" "error[E569]: HERE/app/tomato.toml: the seed acme.example/json5 is not in the seed store (HERE/home/seeds/store/$(lock_field hash acme.example/json5 | cut -c8-9)/$(lock_field hash acme.example/json5 | cut -c8-))
  = help: run: tomato seed install" "$(ap run)"
  has "install: --offline does not run git" "error[E605]:" "$(ap seed install --offline)"
  r="$(ap seed install)"; has "install: with the network (git) the store is filled again from the lock, with no index" "wrote tomato.lock (2 seeds)" "$r"
  check "install: and the program runs" "json5 1.2.0 with strutil 0.4.1" "$(ap run)"
  sed 's/"1.2.0"/"1.3.0"/' "$W/app/tomato.toml" > "$W/app/tomato.toml.new"; mv "$W/app/tomato.toml.new" "$W/app/tomato.toml"
  check "install: --locked says the lock does not cover a changed manifest" "error[E578]: HERE/app/tomato.toml: tomato.lock does not match this manifest: run \`tomato seed install\` and commit the new lock" "$(ap seed install --locked)"
  has "install: --offline cannot read an index" "error[E605]: HERE/app/tomato.toml: the lock does not cover the registry seeds of tomato.toml, and --offline does not read an index" "$(ap seed install --offline)"
  has "install: a build says to run install" "error[E569]: HERE/app/tomato.toml: tomato.lock has the seed acme.example/json5 1.2.0, which does not meet the 1.3.0 in tomato.toml" "$(ap run)"
  tm $t seed registry update >/dev/null 2>&1
  r="$(ap seed install)"; has "install: with the index, the new minimum is locked (a maintainer's yank warns, and does not stop it)" "warning: acme.example/json5 1.3.0 is yanked by a maintainer of the registry (malware)" "$r"
  r="$(ap seed verify)"; has "verify: registry seeds are verified like git seeds" "verified 1 copy of 1 locked seed: all match tomato.lock" "$r"
  # a lock and an index that disagree about a published version: the lock's commit for json5 1.3.0 is changed, and a new requirement makes the index necessary
  cp "$W/app/tomato.lock" "$W/lock.good"; cp "$W/app/tomato.toml" "$W/manifest.good"
  sed 's/^commit = "8d7b4f.*/commit = "0000000000000000000000000000000000000001"/' "$W/lock.good" > "$W/app/tomato.lock"
  printf '"dave/thing" = "1.0.0"\n' >> "$W/app/tomato.toml"
  r="$(ap seed install)"; has "install: a lock whose commit differs from the registry's entry is refused (a published version never changes)" "error[E684]: HERE/app/tomato.toml: tomato.lock has acme.example/json5 1.3.0 at commit 000000000000" "$r"
  cp "$W/lock.good" "$W/app/tomato.lock"; cp "$W/manifest.good" "$W/app/tomato.toml"
  ap seed vendor >/dev/null
  check "vendor: the locked registry seed is copied into vendor/OWNER/NAME" "json5" "$(ls "$W/app/vendor/acme.example")"
  fi
  if step 4; then
  tm $t seed registry add fixture "$W/idx" --maintainer "$MAINT" >/dev/null 2>&1
  # ---- outdated, tree, why: the lock, and the local copy of the index
  fresh; ap seed add acme.example/json5@1.0.0 >/dev/null
  check "outdated: a newer version on the line of the locked one (a maintainer's yank and a pre-release are not candidates)" "acme.example/json5 1.0.0: 1.2.0 is newer on its line (published 2026-12-02; tomato seed update)
1 of 1 registry seed can be updated" "$(ap seed outdated)"
  check "tree: the project and the locked seed" "app 0.1.0
\`-- acme.example/json5 1.0.0" "$(ap seed tree)"
  check "update: --dry-run raises nothing, and says what it would do (the owner rotated its key: the new key descends from the pinned one)" "acme.example/json5: 1.0.0 -> 1.2.0
  hash    $(indep_hash "$RG/seeds-src/acme.example/json5/1.0.0" | cut -c1-19)... -> $(indep_hash "$RG/seeds-src/acme.example/json5/1.2.0" | cut -c1-19)...
  key     $(fp acme1) -> $(fp acme2) (the owner's key changed)
dry run: tomato.toml and tomato.lock are as they were
the seeds above would move; run without --dry-run to do it" "$(ap seed update --dry-run)"
  check "update: ... and the manifest still says 1.0.0" '"acme.example/json5" = "1.0.0"' "$(sed -n '/^\[seeds\]/,$p' "$W/app/tomato.toml" | sed 1d)"
  cp "$W/app/tomato.toml" "$W/manifest.before"
  r="$(ap seed update)"
  has "update: a registry seed is raised to the newest listed version on its line, and its dependency is locked" "wrote tomato.lock (2 seeds)" "$r"
  check "update: the manifest minimum is the new version, and only that line changed" '+"acme.example/json5" = "1.2.0"' "$(diff "$W/manifest.before" "$W/app/tomato.toml" | grep '^>' | sed 's/^> */+/')"
  check "update: the lock pins the new key" "$(fp acme2)" "$(lock_field key acme.example/json5)"
  check "update: nothing more to do" "acme.example/json5: 1.2.0 is the newest listed version on its line
acme.example/json5 1.2.0: unchanged
tomato.lock is already up to date" "$(ap seed update)"
  check "tree: with the seed it needs" "app 0.1.0
\`-- acme.example/json5 1.2.0
    \`-- other.example/strutil 0.4.1" "$(ap seed tree)"
  check "why: the chain to a seed that is needed by another" "app -> acme.example/json5 1.2.0 -> other.example/strutil 0.4.1" "$(ap seed why strutil)"
  check "why: a seed that the project asks for" "app -> acme.example/json5 1.2.0
acme.example/json5 1.2.0 is asked for by tomato.toml itself" "$(ap seed why acme.example/json5)"
  check "why: a seed that is not locked" "error[E604]: nothing is not in tomato.lock (the seeds there: acme.example/json5, other.example/strutil)" "$(ap seed why nothing)"
  check "outdated: up to date, with the last publish date, and a newer line is said" "acme.example/json5 1.2.0: up to date on its line, last published 2026-12-02
other.example/strutil 0.4.1: up to date on its line, last published 2026-11-08; a newer line: 0.5.0 (published 2026-12-01)
0 of 2 registry seeds can be updated" "$(ap seed outdated)"
  check "update: a name that is not in the manifest" "error[E604]: not-a-seed is not in [seeds] or [test-seeds] of tomato.toml (the seeds there: acme.example/json5)" "$(ap seed update not-a-seed)"
  has "update: --offline does not read an index" "error[E605]: HERE/app/tomato.toml: --offline does not read an index" "$(ap seed update --offline)"
  # the owner's key pin: a lock that pins another key stops an update, and --accept-owner-change for that owner lets it through
  fresh; ap seed add acme.example/json5@1.0.0 >/dev/null
  sed "s#^key = .*#key = \"$(fp rogue)\"#" "$W/app/tomato.lock" > "$W/app/lock.new"; mv "$W/app/lock.new" "$W/app/tomato.lock"
  r="$(ap seed update)"
  has "pin: a new version signed by a key that is not the pinned one or its rotation is refused" "error[E686]: HERE/app/tomato.toml: the owner acme.example signed acme.example/json5 1.2.0 with the key $(fp acme2), which is not the key $(fp rogue) that tomato.lock pins or a rotation of it: the owner's key changed" "$r"
  has "pin: ... and says how to accept it" "= help: if you expect this, run: tomato seed update acme.example/json5 --accept-owner-change acme.example" "$r"
  check "pin: nothing was changed" '"acme.example/json5" = "1.0.0"' "$(sed -n '/^\[seeds\]/,$p' "$W/app/tomato.toml" | sed 1d)"
  r="$(ap seed update --accept-owner-change other.example)"
  has "pin: accepting the change of another owner does not help" "error[E686]" "$r"
  r="$(ap seed update --accept-owner-change acme.example)"
  has "pin: --accept-owner-change OWNER lets it through, and says so" "acme.example/json5: accepting the change of the key of acme.example ($(fp rogue) -> $(fp acme2))" "$r"
  check "pin: the lock has the new key" "$(fp acme2)" "$(lock_field key acme.example/json5)"
  # yank warnings for a seed that is already locked (a lock records no yank: they come from the local copy of the index)
  fresh; ap seed add acme.example/json5@1.3.0 >/dev/null
  has "warnings: tree warns of a locked version that a maintainer yanked" "warning: acme.example/json5 1.3.0 is yanked by a maintainer of the registry (malware): exfiltrates ~/.ssh: see the advisory" "$(ap seed tree)"
  has "warnings: verify warns, and still verifies" "verified 1 copy of 1 locked seed: all match tomato.lock" "$(ap seed verify)"
  has "warnings: verify warns" "warning: acme.example/json5 1.3.0 is yanked by a maintainer" "$(ap seed verify)"
  has "warnings: install --locked warns, and still succeeds" "warning: acme.example/json5 1.3.0 is yanked by a maintainer" "$(ap seed install --locked)"
  has "warnings: outdated says it too" "  warning: 1.3.0 is yanked by a maintainer of the registry (malware)" "$(ap seed outdated)"
  rm -rf "${th:?}/seeds/index"
  check "warnings: with no local copy of the index there is nothing to say, and the build is not stopped" "tomato.lock is up to date" "$(ap seed install --locked | tail -1)"
  has "outdated: needs the local copy of the index" "error[E679]: the registry fixture has no local copy of its index yet" "$(ap seed outdated)"
  tm $t seed registry update >/dev/null 2>&1
  # ---- search and info
  check "search: a text in the name, with the short name and the number of versions" "acme.example/json5  1.2.0  (5 versions)  short name: json5" "$(tm $t seed search json 2>&1)"
  check "search: nothing" 'no seed of the registry fixture has "zzz" in its name' "$(tm $t seed search zzz 2>&1)"
  check "search: a seed with no vouched version says so" "rogue.example/evil  no version this registry vouches for  (0 versions)" "$(tm $t seed search evil 2>&1)"
  check "search: needs a text" "error[E679]: usage: tomato seed search TEXT [--registry NAME]" "$(tm $t seed search 2>&1)"
  check "search: another registry that is not set up" "error[E679]: --registry nope names the registry \"nope\", but $th/config.toml has no [registries.nope] (it has: fixture)
  = help: tomato seed registry add nope URL" "$(tm $t seed search json --registry nope 2>&1)"
  r="$(tm $t seed info json5 2>&1)"
  check "info: a short name: the owner, its keys (the retired one too), the source, the short name and the versions with their yanks" "short name json5 of the registry fixture: acme.example/json5
acme.example/json5
owner: domain acme.example, first seen 2026-11-01
  key $(fp acme1) (root, retired 2026-12-01)
  key $(fp acme2) (rotate, current)
source: https://git.fixture.example/acme.example/json5.git
short name: json5 (granted 2026-12-03)
versions (5, newest first):
  2.0.0-rc.1  published 2026-12-06
  1.3.0  published 2026-12-05  [yanked by a maintainer (malware): exfiltrates ~/.ssh: see the advisory]
  1.2.0  published 2026-12-02
  1.1.0  published 2026-11-10  [yanked by its owner (bug): returns wrong numbers for 1e400]
  1.0.0  published 2026-11-02
ignored statements of this seed (they do not count; the index may have been edited):
  seeds/acme.example/json5.toml: version statement 6 is ignored: it is signed by $(fp acme1), which was retired before the statement was accepted" "$r"
  r="$(tm $t seed info dave/thing@1.0.0 2>&1)"
  has "info: a handle owner, and one version's commit, hash, key and requirements" "owner: handle dave, granted 2026-11-20 by the registry fixture, first seen 2026-11-20" "$r"
  has "info: ... the version" "version 1.0.0:
  commit $(commit_of dave/thing 1.0.0)
  hash $(indep_hash "$RG/seeds-src/dave/thing/1.0.0")
  signed by $(fp dave)
  modules thing
  needs no seeds
  tomato 0.51 or newer" "$r"
  has "info: one version that a maintainer yanked says so, with its kind and reason" "  yanked: 1.3.0 is yanked by a maintainer of the registry (malware): exfiltrates ~/.ssh: see the advisory" "$(tm $t seed info acme.example/json5@1.3.0 2>&1)"
  has "info: one version that its owner yanked says so" "  yanked: 1.1.0 is yanked by its owner (bug): returns wrong numbers for 1e400" "$(tm $t seed info acme.example/json5@1.1.0 2>&1)"
  check "info: a version that is not yanked has no yank line" "0" "$(tm $t seed info acme.example/json5@1.2.0 2>&1 | grep -c '^  yanked:')"
  has "info: a seed with no version the registry vouches for lists the ignored statements" "none: this registry vouches for no version of it" "$(tm $t seed info rogue.example/evil 2>&1)"
  has "info: a version it does not have" "error[E682]: acme.example/json5 has no version 9.9.9 in the registry fixture" "$(tm $t seed info acme.example/json5@9.9.9 2>&1)"
  check "tree: takes no words" "error: tomato seed tree takes no words (usage: tomato seed tree)" "$(ap seed tree extra)"
  fi; if step 6; then
  # ---- handles, the author's half and the maintainers' (D148a): the request is signed into a clone of the index, the grant is signed by a maintainer; nothing is committed or sent
  kd="$W/keys"; mkdir -p "$kd"; cp "$RG"/keys/* "$kd"/; chmod 600 "$kd"/*
  pubof() { awk '{print $1 " " $2}' "$RG/keys/$1.pub"; }
  # the signature of the last statement of FILE checked with ssh-keygen against the text built here by hand (not by the Tomato code)
  verify_stmt() { # file kind subject key fields...: the fields as NAME=VALUE lines
    vf="$1"; vk="$2"; vs="$3"; vkey="$4"; shift 4
    { printf 'tomato-seeds-v1\n%s\n%s\n' "$vk" "$vs"; for f in "$@"; do printf '%s\n' "$f"; done; } > "$W/vmsg"
    sed -n 's/^signature = "\(.*\)"$/\1/p' "$vf" | tail -n 1 | sed 's/\\n/\
/g' > "$W/vsig"
    printf 'tomato namespaces="tomato-seeds-v1" %s\n' "$(pubof "$vkey")" > "$W/vallowed"
    ssh-keygen -Y verify -f "$W/vallowed" -I tomato -n tomato-seeds-v1 -s "$W/vsig" < "$W/vmsg" >/dev/null 2>&1 && echo valid || echo invalid
  }
  tm $t seed registry add fixture "$W/idx" --maintainer "$MAINT" >/dev/null 2>&1
  rm -rf "${W:?}/clone"; git clone -q "$W/idx" "$W/clone"; commits0="$(git -C "$W/clone" rev-list --count HEAD)"
  cl() { tm $t seed "$@" 2>&1 | sed "s#$W/clone#CLONE#g"; }
  r="$(cl request-handle mira --key "$kd/other" --index "$W/clone")"
  check "request-handle: what it wrote and what to do (it commits and sends nothing)" "wrote requests/mira.toml in CLONE: a request for the handle mira, signed by the key $(fp other)
checked here (the maintainers check again): the handle's shape and reserved names, that it is free, at most 1 handle for this key, and that it looks like no other handle or owner
nothing was committed, pushed or sent. To ask for it, from the clone:
  cd CLONE
  git checkout -b request-handle-mira
  git add requests/mira.toml
  git commit -m \"Request the handle mira\"
  git push -u origin request-handle-mira        (to your fork of the index), then open a pull request on the index's host
a maintainer reviews it, lightly, and usually accepts (design section 18.9); the handle is yours when the grant is merged into names.toml, and not before. Then \`tomato seed claim\`/\`publish\` (stage 5, not built yet) put your seeds under it." "$r"
  check "request-handle: only that file is new, and no commit was made" "?? requests/mira.toml|$commits0" "$(git -C "$W/clone" status --short | tr '\n' '|')$(git -C "$W/clone" rev-list --count HEAD)"
  check "request-handle: the file holds the request, in the layout of the index's other statements" "[[request]]
ask = \"handle\"
handle = \"mira\"
key = \"$(pubof other)\"
signed_by = \"$(fp other)\"
signature = \"-----BEGIN SSH SIGNATURE-----\\n" "$(sed -n 1,5p "$W/clone/requests/mira.toml")
$(sed -n 6p "$W/clone/requests/mira.toml" | cut -c1-44)"
  check "request-handle: ssh-keygen (not the Tomato code) verifies the signature over the text the design defines" "valid" "$(verify_stmt "$W/clone/requests/mira.toml" request mira other ask=handle handle=mira "key=$(pubof other)" "signed_by=$(fp other)")"
  check "request-handle: the same request twice is refused" "error[E689]: requests/mira.toml already holds a request of this key for the handle mira: it waits for a maintainer (or was declined: ask in the pull request)" "$(cl request-handle mira --key "$kd/other" --index "$W/clone")"
  check "request-handle: a handle already granted to another key (one owner per handle)" "error[E689]: the handle dave cannot be requested from this index:
  - the handle dave is already granted to another key (one owner per handle). A new key for a granted handle is a recovery (design section 1.10: re-granted by a maintainer with a delay and the old key's veto), which is not built yet" "$(cl request-handle dave --key "$kd/rogue" --index "$W/clone")"
  check "request-handle: ... and to the same key there is nothing to request" "error[E689]: the handle dave cannot be requested from this index:
  - the handle dave is already granted to this key (granted 2026-11-20): there is nothing to request" "$(cl request-handle dave --key "$kd/dave" --index "$W/clone")"
  check "request-handle: a lookalike of a granted handle (one edit)" "error[E689]: the handle daye cannot be requested from this index:
  - \"daye\" looks like the handle dave, which is taken (the lookalike rule of design section 1.8: the same skeleton, or one edit apart)" "$(cl request-handle daye --key "$kd/rogue" --index "$W/clone")"
  check "request-handle: a lookalike by skeleton (rn for m)" "error[E689]: the handle acrne cannot be requested from this index:
  - \"acrne\" looks like the owner acme of this index (the lookalike rule of design section 1.8: the same skeleton, or one edit apart, as the first label of a domain)" "$(cl request-handle acrne --key "$kd/rogue" --index "$W/clone")"
  check "request-handle: the first label of a domain owner is not a handle" "error[E689]: the handle acme cannot be requested from this index:
  - \"acme\" is the name of an owner of this index: the first label of a domain or a handle that is not granted (the lookalike rule of design section 1.8)" "$(cl request-handle acme --key "$kd/rogue" --index "$W/clone")"
  check "request-handle: a reserved name" "error[E688]: \"local\" is not a handle: that name is reserved" "$(cl request-handle local --key "$kd/rogue" --index "$W/clone")"
  check "request-handle: a name that is not a handle's shape" "error[E688]: \"Mira\" is not a handle: a handle starts with a lowercase letter" "$(cl request-handle Mira --key "$kd/rogue" --index "$W/clone")"
  check "request-handle: both --key and --index are needed" "error[E688]: --key and --index are both needed (usage: tomato seed request-handle HANDLE --key KEY --index DIR [--registry NAME] [--max-per-key N])" "$(cl request-handle zeta --key "$kd/rogue")"
  check "request-handle: an option it does not have" "error[E688]: unknown option \"--force\" (usage: tomato seed request-handle HANDLE --key KEY --index DIR [--registry NAME] [--max-per-key N])" "$(cl request-handle zeta --force)"
  check "request-handle: a key file that is not there" "error[E688]: the key file $W/nokey does not exist (--key takes the private key of an ed25519 pair, such as ~/.ssh/id_ed25519)" "$(cl request-handle zeta --key "$W/nokey" --index "$W/clone")"
  check "request-handle: an index that is not a folder" "error[E688]: --index $W/noclone is not a folder: give a clone of the index (git clone URL) or a checkout of the pull request" "$(cl request-handle zeta --key "$kd/rogue" --index "$W/noclone")"
  check "request-handle: never into the local copy that registry update keeps" "error[E688]: --index $th/seeds/index/fixture/tree is the local copy that \`tomato seed registry update\` keeps for reading; make a clone of the index to write to (git clone URL FOLDER)" "$(cl request-handle zeta --key "$kd/rogue" --index "$th/seeds/index/fixture/tree")"
  check "request-handle: a key with no .pub beside it is read with ssh-keygen -y, and still signs" "valid" "$(cp "$kd/rogue" "$W/rogue-only"; chmod 600 "$W/rogue-only"; rm -rf "${W:?}/clone2"; git clone -q "$W/idx" "$W/clone2"; tm $t seed request-handle zeta --key "$W/rogue-only" --index "$W/clone2" >/dev/null 2>&1; verify_stmt "$W/clone2/requests/zeta.toml" request zeta rogue ask=handle handle=zeta "key=$(pubof rogue)" "signed_by=$(fp rogue)")"
  check "request-handle: with no registry set up there are no maintainer keys, so nothing can be checked" "error[E571]: there is no registry set up, so a seed cannot be looked up by name" "$(TOMATO_HOME="$W/nohome" "$t" seed request-handle zeta --key "$kd/rogue" --index "$W/clone2" 2>&1 | head -n 1)"
  # ---- maintain handle
  mkdir -p "$W/nomaint"; printf '[registry]\ndefault = "nm"\n\n[registries.nm]\nindex = "%s"\n' "$W/idx" > "$W/nomaint/config.toml"
  check "a registry with no maintainer key in your settings cannot check a request" "error[E688]: the registry nm has no maintainer key in your settings, so no handle granted in names.toml can be read and no request can be checked
  = help: tomato seed registry add ... --maintainer KEY (the registry's maintainers publish their keys)" "$(TOMATO_HOME="$W/nomaint" "$t" seed request-handle zeta --key "$kd/rogue" --index "$W/clone2" 2>&1)"
  check "maintain: a key that is no maintainer's of this registry is refused" "error[E689]: $kd/other is not a maintainer key of the registry fixture in your settings ($(fp other)): a grant signed with it would be ignored by every client
  = help: the maintainer keys are the ones given to \`tomato seed registry add --maintainer\`" "$(tm $t seed maintain handle mira --key "$kd/other" --index "$W/clone" 2>&1)"
  check "maintain: there must be a request, the owner's own" "error[E689]: requests/nora.toml holds no valid request for the handle nora (the owner's signed ask is what a grant answers; nobody can be given a handle they did not ask for)" "$(cl maintain handle nora --key "$kd/maint" --index "$W/clone")"
  sed 's/mira/nora/' "$W/clone/requests/mira.toml" > "$W/clone/requests/nora.toml"
  check "maintain: a request changed after it was signed is not valid, and the reason is shown" "error[E689]: requests/nora.toml holds no valid request for the handle nora (the owner's signed ask is what a grant answers; nobody can be given a handle they did not ask for)
  - request 1: the signature does not verify" "$(cl maintain handle nora --key "$kd/maint" --index "$W/clone")"
  rm -f "$W/clone/requests/nora.toml"
  check "maintain: a date that is not a date" "error[E688]: --date 12/05 is not a date: a date is written 2026-12-03" "$(cl maintain handle mira --key "$kd/maint" --index "$W/clone" --date 12/05)"
  check "maintain: only handle is built" "error[E688]: usage: tomato seed maintain handle HANDLE --key MAINTAINER_KEY --index DIR (\`handle\` is the only maintainers' command built so far; name, unname and unhandle are not)" "$(cl maintain name json5 --key "$kd/maint" --index "$W/clone")"
  check "maintain: a handle that is a path is refused before any file is read" "error[E688]: \"../x\" is not a handle: a handle starts with a lowercase letter" "$(cl maintain handle ../x --key "$kd/maint" --index "$W/clone")"
  r="$(cl maintain handle mira --key "$kd/maint" --index "$W/clone" --date 2026-12-05)"
  check "maintain handle: the grant, and the steps (it merges nothing)" "granted the handle mira to the key $(fp other) on 2026-12-05: a [[handle]] signed by the maintainer key $(fp maint) was added to names.toml in CLONE
checked: the request is the owner's own (signed by the key it names), and the handle passed the shape, one-owner, at-most-1-per-key and lookalike rules
nothing was committed, pushed or merged. Review it, then commit the change on the pull request's branch and merge:
  cd CLONE
  git diff names.toml
  git add names.toml && git commit -m \"Grant the handle mira\"
(the registry's acceptor adds its \`accepted\` stamp when it takes the change; this tool does not)" "$r"
  check "maintain handle: only names.toml changed (the request stays as the history)" " M names.toml|?? requests/mira.toml|" "$(git -C "$W/clone" status --short | tr '\n' '|')"
  check "maintain handle: ssh-keygen verifies the maintainer's signature over the text the design defines" "valid" "$(verify_stmt "$W/clone/names.toml" handle mira maint handle=mira "key=$(pubof other)" granted=2026-12-05 "signed_by=$(fp maint)")"
  check "maintain handle: earlier statements of names.toml are untouched" "$(git -C "$W/clone" show HEAD:names.toml | cksum)" "$(head -c "$(git -C "$W/clone" show HEAD:names.toml | wc -c)" "$W/clone/names.toml" | cksum)"
  check "request-handle: the client reads the grant: the handle is now this key's" "error[E689]: the handle mira cannot be requested from this index:
  - the handle mira is already granted to this key (granted 2026-12-05): there is nothing to request" "$(cl request-handle mira --key "$kd/other" --index "$W/clone")"
  check "maintain handle: a second grant of the same handle is refused" "error[E689]: the handle mira cannot be granted to the key $(fp other):
  - the handle mira is already granted to this key (granted 2026-12-05): there is nothing to request" "$(cl maintain handle mira --key "$kd/maint" --index "$W/clone")"
  check "the limit for one key (a proposal of 1: the key that holds mira asks for another)" "error[E689]: the handle zeta cannot be requested from this index:
  - this key already holds 1 handle (the most for one key is 1; design section 1.8 \`max_handles_per_key\`, a proposal of 1)" "$(cl request-handle zeta --key "$kd/other" --index "$W/clone")"
  check "... and --max-per-key 2 lets it through (the number is the tool's, not the format's)" "wrote requests/zeta.toml in CLONE: a request for the handle zeta, signed by the key $(fp other)" "$(cl request-handle zeta --key "$kd/other" --index "$W/clone" --max-per-key 2 | head -n 1)"
  check "maintain handle: the limit binds the maintainer too" "error[E689]: the handle zeta cannot be granted to the key $(fp other):
  - this key already holds 1 handle (the most for one key is 1; design section 1.8 \`max_handles_per_key\`, a proposal of 1)" "$(cl maintain handle zeta --key "$kd/maint" --index "$W/clone")"
  check "a lookalike of the handle just granted (mirb is one edit from mira)" "error[E689]: the handle mirb cannot be requested from this index:
  - \"mirb\" looks like the handle mira, which is taken (the lookalike rule of design section 1.8: the same skeleton, or one edit apart)" "$(cl request-handle mirb --key "$kd/rogue" --index "$W/clone")"
  # a request made before mira was granted is refused by the maintainers' check even though request-handle let it through then
  rm -rf "${W:?}/clone3"; git clone -q "$W/idx" "$W/clone3"; tm $t seed request-handle mirb --key "$kd/rogue" --index "$W/clone3" >/dev/null 2>&1; cp "$W/clone/names.toml" "$W/clone3/names.toml"
  check "maintain handle: a lookalike that slipped in earlier is refused when the maintainer reviews it" "error[E689]: the handle mirb cannot be granted to the key $(fp rogue):
  - \"mirb\" looks like the handle mira, which is taken (the lookalike rule of design section 1.8: the same skeleton, or one edit apart)" "$(tm $t seed maintain handle mirb --key "$kd/maint" --index "$W/clone3" 2>&1)"
  check "handles: no git was started by any of it (the URL log has only what registry add fetched)" "0" "$(wc -l < "$W/urls.log" | tr -d ' ')"
  fi; if step 7; then
  # ---- a program outside every project, locked beside the file by `seed install PROGRAM` (D148a); run and build never fetch
  tm $t seed registry add fixture "$W/idx" --maintainer "$MAINT" >/dev/null 2>&1
  rm -rf "${W:?}/lone"; mkdir -p "$W/lone"; lo() { (cd "$W/lone" && tm $t "$@" 2>&1 | norm); }
  printf '# seeds: acme.example/json5>=1.0\nfrom json5 import version\n@main\ndef main():\n    print(version())\n' > "$W/lone/x.tom"
  check "lone: with no lock, run says how to lock it" 'error[E622]: x.tom: the "# seeds:" line names acme.example/json5>=1.0.0, but there is no x.tom.lock beside the program, and a program outside every project has no tomato.toml to say where the seeds come from
  = help: tomato seed install x.tom locks them from your registry (run and build never fetch); or start a project (tomato init)' "$(lo run x.tom)"
  check "lone: install locks the line's seeds from the registry into PROGRAM.lock" "acme.example/json5 1.0.0  $(indep_hash "$RG/seeds-src/acme.example/json5/1.0.0")  (registry fixture, git https://git.fixture.example/acme.example/json5.git $(short "$(commit_of acme.example/json5 1.0.0)"))
wrote x.tom.lock (1 seed)" "$(lo seed install x.tom)"
  check "lone: the lock is beside the program (no manifest was made), and says the registry" "x.tom x.tom.lock|index = \"fixture\" name = \"acme.example/json5\" version = \"1.0.0\" source = \"registry\"" "$(ls "$W/lone" | tr '\n' ' ' | sed 's/ $//')|$(grep -E '^(index|name|version|source) = "' "$W/lone/x.tom.lock" | tr '\n' ' ' | sed 's/ $//')"
  urls1="$(wc -l < "$W/urls.log" | tr -d ' ')"
  check "lone: run uses the seed" "json5 1.0.0" "$(lo run x.tom)"
  check "lone: build does too" "json5 1.0.0" "$(lo build x.tom -o xb >/dev/null; "$W/lone/xb")"
  check "lone: run and build started no git (the URL log did not grow after install)" "$urls1" "$(wc -l < "$W/urls.log" | tr -d ' ')"
  check "lone: install --locked says it is up to date" "x.tom.lock is up to date" "$(lo seed install x.tom --locked | tail -n 1)"
  check "lone: ... and install --offline --locked reads no index" "x.tom.lock is up to date" "$(lo seed install x.tom --offline --locked | tail -n 1)"
  printf '# seeds: acme.example/json5>=1.2\nfrom json5 import version\n@main\ndef main():\n    print(version())\n' > "$W/lone/x.tom"
  check "lone: a line that asks for more than the lock has is E569 and says to install again" "error[E569]: x.tom: x.tom.lock has the seed acme.example/json5 1.0.0, which does not meet the 1.2.0 in the \"# seeds:\" line
  = help: run: tomato seed install x.tom" "$(lo run x.tom)"
  check "lone: install --locked then refuses to change the lock" "error[E578]: x.tom: x.tom.lock does not match this line: run \`tomato seed install x.tom\` and commit the new lock" "$(lo seed install x.tom --locked)"
  lo seed install x.tom >/dev/null
  check "lone: install locks the new minimum (and the seed that json5 1.2.0 needs, from the lock alone)" "json5 1.2.0 with strutil 0.4.1" "$(lo run x.tom)"
  h12="$(indep_hash "$RG/seeds-src/acme.example/json5/1.2.0")"; rm -rf "$th/seeds/store"
  check "lone: a seed gone from the store is E569 (run never fetches it back)" "error[E569]: x.tom: the seed acme.example/json5 is not in the seed store (HERE/home/seeds/store/$(echo "$h12" | cut -c8-9)/$(echo "$h12" | cut -c8-))
  = help: run: tomato seed install x.tom" "$(lo run x.tom)"
  urls2="$(wc -l < "$W/urls.log" | tr -d ' ')"
  lo build x.tom -o xb >/dev/null
  check "lone: ... and neither run nor build started git for it" "$urls2" "$(wc -l < "$W/urls.log" | tr -d ' ')"
  check "lone: install brings it back" "json5 1.2.0 with strutil 0.4.1" "$(lo seed install x.tom >/dev/null; lo run x.tom)"
  printf '# seeds: acme.example/json5\n@main\ndef main():\n    print(1)\n' > "$W/lone/y.tom"
  check "lone: an entry with no minimum is refused: the lock file records what was asked" 'error[E622]: y.tom:1: "acme.example/json5" in the "# seeds:" line has no minimum version: a program outside a project needs one, because its lock file records what the line asked for (write acme.example/json5>=1.2)' "$(lo seed install y.tom)"
  printf '@main\ndef main():\n    print(1)\n' > "$W/lone/z.tom"
  check "lone: a program with no line has nothing to lock" 'error[E622]: z.tom: the program has no "# seeds:" line, so there is nothing to lock (write # seeds: dave/thing>=1.2 at its top, before any code)' "$(lo seed install z.tom)"
  check "lone: a file that is not there" "error[E572]: nope.tom is not a file" "$(lo seed install nope.tom)"
  mkdir -p "$W/lone/proj"; printf '[project]\nname = "p"\nversion = "0.1.0"\ntomato = "0.51"\n' > "$W/lone/proj/tomato.toml"; cp "$W/lone/x.tom" "$W/lone/proj/x.tom"
  has "lone: a program inside a project is the project's: install of it says so" "x.tom is in the project of $W/lone/proj/tomato.toml: a project locks its seeds from its tomato.toml" "$(cd "$W/lone/proj" && tm $t seed install x.tom 2>&1)"
  fi
  if step 5; then
  tm $t seed registry add fixture "$W/idx" --maintainer "$MAINT" >/dev/null 2>&1
  curl_calls() { grep -c "$1" "$W/curl.log"; }
  # ---- the live check of a domain owner on the first add of that owner
  fresh; : > "$W/curl.log"; ap seed add other.example/strutil@0.4.1 >/dev/null
  check "proof: the first seed of a domain owner asks the domain, over https only" "=https https://other.example/.well-known/tomato-seeds.toml" "$(cat "$W/curl.log")"
  ap seed add other.example/strutil@0.4.1 >/dev/null
  check "proof: a second add of a seed of an owner the project already has asks nothing" "1" "$(wc -l < "$W/curl.log" | tr -d ' ')"
  fresh; r="$(ap seed add dave/thing)"
  check "proof: a handle owner has no domain to ask" "1" "$(wc -l < "$W/curl.log" | tr -d ' ')"
  # the domain lists only the owner's retired key: it does not say the index has the right owner
  cp "$W/wk/acme.example/.well-known/tomato-seeds.toml" "$W/wk.acme.good"
  printf '[[key]]\npublic = "%s"\n' "$(awk '{print $1 " " $2}' "$RG/keys/acme1.pub")" > "$W/wk/acme.example/.well-known/tomato-seeds.toml"
  fresh; r="$(ap seed add acme.example/json5)"
  has "proof: a domain that lists no current key of the owner stops the add" "error[E687]: the domain acme.example does not list a key that the index gives its owner (the index: $(fp acme2); the domain lists 1 other key): https://acme.example/.well-known/tomato-seeds.toml" "$r"
  has "proof: ... and says what to do" "= help: the index and the domain disagree about who acme.example is" "$r"
  [ ! -f "$W/app/tomato.lock" ] && [ "$(grep -c json5 "$W/app/tomato.toml")" = 0 ] && ok "proof: ... and nothing was written" || bad "proof: a refused add wrote something"
  rm -f "$W/wk/acme.example/.well-known/tomato-seeds.toml"
  fresh; r="$(ap seed add acme.example/json5)"
  has "proof: a domain with no well-known file stops the add (the fetch failed)" "error[E687]: https://acme.example/.well-known/tomato-seeds.toml could not be fetched: curl: (22) The requested URL returned error: 404" "$r"
  cp "$W/wk.acme.good" "$W/wk/acme.example/.well-known/tomato-seeds.toml"
  r="$(ap seed add acme.example/json5 --offline)"
  has "proof: --offline does not fetch it" "error[E605]: --offline does not fetch https://acme.example/.well-known/tomato-seeds.toml" "$r"
  # ---- the owner's own server: a seed the index does not have
  fresh; r="$(ap seed add other.example/solo)"
  check "owner: a domain owner's seed that the registry has no entry for comes from the owner's own server" "the registry fixture has no entry for other.example/solo: using the owner's own server
other.example/solo 1.0.0  signed by domain other.example (key $(fp other)), from the owner's own server (https://other.example/.well-known/tomato-seeds/solo.toml), not from a registry
note: the signatures and the content hash are checked; the owner's server gives no history, no acceptance stamps, no revocations and no maintainer yanks (design section 1.5): the lock pins the key and the hash
imported as: from solo import ...
added other.example/solo 1.0.0 to [seeds] of HERE/app/tomato.toml
other.example/solo 1.0.0  $(indep_hash "$RG/seeds-src/other.example/solo/1.0.0")  (from its owner, git https://git.fixture.example/other.example/solo.git $(short "$(commit_of other.example/solo 1.0.0)"))
wrote tomato.lock (1 seed)" "$r"
  check "owner: the lock says source owner, pins the key, and names no registry" "owner|$(fp other)|0" "$(lock_field source other.example/solo)|$(lock_field key other.example/solo)|$(grep -c '^index' "$W/app/tomato.lock")"
  printf 'from solo import version\n\n@main\ndef main():\n    print(version())\n' > "$W/app/src/main.tom"
  check "owner: a program uses it" "solo 1.0.0" "$(ap run)"
  has "tree: marks a seed from its owner" "\`-- other.example/solo 1.0.0 (owner)" "$(ap seed tree)"
  has "update: leaves it alone, and says how to raise it" "other.example/solo: comes from its owner's own server, which is not read again by update: raise it with tomato seed add --from-owner other.example/solo@VERSION" "$(ap seed update)"
  has "outdated: says it does not read the owner's server" "come from their owners' own servers, which outdated does not read" "$(ap seed outdated)"
  rm -rf "${th:?}/seeds/index"
  has "install: --locked needs no index and no server" "tomato.lock is up to date" "$(ap seed install --locked --offline)"
  has "verify: it is checked like the others" "verified 1 copy of 1 locked seed: all match tomato.lock" "$(ap seed verify)"
  tm $t seed registry update >/dev/null 2>&1
  fresh; r="$(ap seed add other.example/solo --index-only)"
  has "owner: --index-only never falls back" "error[E682]: the registry fixture has no seed other.example/solo" "$r"
  # --from-owner uses the owner's server even when the index has the seed; its dependency still comes from the index
  fresh; r="$(ap seed add acme.example/json5@1.2.0 --from-owner)"
  has "owner: --from-owner takes the seed from the owner's own server (and, with no registry yanks to see, the newest one is the maintainers' yanked 1.3.0: name the version)" "acme.example/json5 1.2.0  signed by domain acme.example (key $(fp acme2)), from the owner's own server" "$r"
  check "owner: the seed is from the owner and its dependency from the registry" "owner|registry|fixture" "$(lock_field source acme.example/json5)|$(lock_field source other.example/strutil)|$(sed -n 's/^index = "\(.*\)"/\1/p' "$W/app/tomato.lock")"
  fresh; r="$(ap seed add acme.example/json5@1.1.0 --from-owner)"
  has "owner: a version its owner yanked is added with a warning, from the owner's file too" "warning: acme.example/json5 1.1.0 is yanked by its owner (bug)" "$r"
  r="$(ap seed add dave/thing --from-owner)"
  has "owner: a handle has no server of its own" "error[E682]: --from-owner needs the full name of a seed of a domain owner" "$r"
  r="$(ap seed add json5 --from-owner)"
  has "owner: --from-owner needs a full name (or an alias for one)" "error[E682]: --from-owner needs the full name of a seed of a domain owner (acme.example/json5), or an alias for one: \"json5\" is not one" "$r"
  r="$(ap seed add acme.example/json5 --from-owner --index-only)"
  has "owner: the two flags contradict" "error[E679]: --from-owner and --index-only contradict each other" "$r"
  r="$(ap seed add acme.example/nosuch)"
  check "owner: a seed that neither the registry nor the owner's server has says both (fifth audit 22)" "error[E687]: https://acme.example/.well-known/tomato-seeds/nosuch.toml could not be fetched: curl: (22) The requested URL returned error: 404
  = note: the registry fixture has no entry for acme.example/nosuch: using the owner's own server; it answered with the error above" "$r"
  # what the owner's server sends is checked: a changed statement, a key the domain does not list
  cp "$W/wk/acme.example/.well-known/tomato-seeds/json5.toml" "$W/wk.json5.good"
  sed 's/^version = "1.2.0"/version = "1.2.2"/' "$W/wk.json5.good" > "$W/wk/acme.example/.well-known/tomato-seeds/json5.toml"
  fresh; r="$(ap seed add acme.example/json5@1.2.2 --from-owner)"
  has "owner: a statement changed after it was signed is ignored, whatever the server says" "has no version 1.2.2 in the owner's own server" "$r"
  has "owner: ... and the error says the signature does not verify" "version statement 3 is ignored: the signature does not verify" "$r"
  cp "$W/wk.json5.good" "$W/wk/acme.example/.well-known/tomato-seeds/json5.toml"
  r="$(ap seed add other.example/wrongkey --from-owner)"
  has "owner: a statement signed by a key the domain does not list is ignored" "error[E682]: the owner's own server gives no version of other.example/wrongkey that verifies against the keys the domain lists" "$r"
  has "owner: ... and the error says why" "is signed by $(fp rogue), which is not a key of other.example" "$r"
  r="$(ap seed add other.example/nothing --from-owner)"
  has "owner: a seed the owner's server does not have" "error[E687]: https://other.example/.well-known/tomato-seeds/nothing.toml could not be fetched" "$r"
  # no registry at all: a domain owner's seed still works, a name needs a registry
  th2="$W/home2"; mkdir -p "$th2"; tm2() { TOMATO_HOME="$th2" "$@"; }
  fresh; r="$(cd "$W/app" && tm2 $t seed add other.example/solo 2>&1 | norm)"
  has "owner: with no registry set up the owner's own server answers" "no registry is set up: using the owner's own server" "$r"
  has "owner: ... and the seed is added" "added other.example/solo 1.0.0 to [seeds]" "$r"
  fresh; r="$(cd "$W/app" && tm2 $t seed add other.example/solo --index-only 2>&1 | norm)"
  has "owner: --index-only with no registry says there is none" "error[E571]: there is no registry set up" "$r"
  fresh; r="$(cd "$W/app" && tm2 $t seed add solo 2>&1 | norm)"
  has "owner: a bare name needs a registry" "error[E571]: there is no registry set up" "$r"
  # a registry whose index was never fetched
  tm2 $t seed registry add nofetch "$W/idx" >/dev/null 2>&1; rm -rf "${th2:?}/seeds/index"
  fresh; r="$(cd "$W/app" && tm2 $t seed add other.example/solo 2>&1 | norm)"
  has "owner: a registry with no local copy of its index lets the owner's server answer" "the registry nofetch has no local copy of its index: using the owner's own server" "$r"
  fi
}
t_registry_logic() { # the rules of compiler/src/index.tom as @test functions, against the signed fixture index of tests/registry (ssh-keygen -Y verify)
  cli_setup
  if ! command -v ssh-keygen >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "registry logic: ssh-keygen is required in CI" || echo "skip: ssh-keygen is not installed, so the registry logic tests did not run"
    return
  fi
  mkdir -p "$work/rl"; cp compiler/src/index.tom compiler/src/manifest.tom compiler/src/config.tom compiler/src/diag.tom compiler/src/modnames.tom compiler/src/seedstore.tom compiler/src/handles.tom tests/registry_logic.tom "$work/rl/"
  r="$(cd "$work/rl" && TOMATO_TEST_FIXTURE="$root/tests/registry" $t run registry_logic.tom test 2>&1 | tail -n 1)"
  case "$r" in *" passed, 0 failed, 0 skipped") ok "registry: the index reader's rules: $r";; *) bad "registry: the index reader's rules" "$(cd "$work/rl" && TOMATO_TEST_FIXTURE="$root/tests/registry" $t run registry_logic.tom test 2>&1 | grep -v '^ok ' | head -12)";; esac
}
t_cli_seed_update() { # tomato seed verify, seed update (tag and branch, --dry-run, the question about new symbols) and the git seed's path (a folder of a repository); local bare git repos only, no network
  cli_setup
  if ! command -v git >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "seed update: git is required in CI" || echo "skip: git is not installed, so the seed update tests did not run"
    return
  fi
  W="$work/su"; mkdir -p "$W"; cd "$W" || return 1
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t.t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t.t
  th="$W/home"; mkdir -p "$th"; here="$(pwd -P)"
  tm() { TOMATO_HOME="$th" "$@"; }
  sum256() { if command -v shasum >/dev/null 2>&1; then shasum -a 256 | cut -d' ' -f1; else sha256sum | cut -d' ' -f1; fi; }
  indep_hash() { printf 'sha256:%s' "$(cd "$1" && find . -type f ! -path './.git/*' ! -path './builds/*' | sed 's#^\./##' | LC_ALL=C sort | while read -r f; do m=644; [ -x "$f" ] && m=755; printf '%s  %s  %s\n' "$(sum256 < "$f")" "$m" "$f"; done | sum256)"; }
  norm() { sed "s#$here#HERE#g"; }
  commit() { git -C "$1" add -A >/dev/null && git -C "$1" commit -q -m "$2" && git -C "$1" rev-parse HEAD; }
  bare() { rm -rf "$2"; git clone -q --bare "$1" "$2"; }
  seed_toml() { printf '[seed]\nname = "%s"\nversion = "%s"\ntomato = "0.51"\n' "$1" "$2"; }
  c12() { printf '%s' "$1" | cut -c1-12; }
  c19() { printf '%s' "$1" | cut -c1-19; }
  store_of() { printf '%s/seeds/store/%s/%s' "$th" "$(printf '%s' "${1#sha256:}" | cut -c1-2)" "${1#sha256:}"; }
  lockfield() { n="$(printf '%s' "$1" | sed 's#/#\\/#g')"; sed -n "/name = \"$n\"/,/^seeds/p" "$A/tomato.lock" | sed -n "s/^$2 = \"\\(.*\\)\"/\\1/p"; }
  checkn() { check "$1" "$(printf '%s' "$2" | norm)" "$3"; }
  # ---- the repositories: gs (tag v1 on 1.0.0, later moved), br (a branch), pin (no tag, no branch), mono (two seeds in folders of one repository)
  git init -q -b main "$W/gs"; mkdir -p "$W/gs/src"; seed_toml g.example/gs 1.0.0 > "$W/gs/tomato.toml"
  printf 'export def hi() -> str:\n    return "hi 1.0"\n' > "$W/gs/src/gs.tom"
  GC1="$(commit "$W/gs" one)"; git -C "$W/gs" tag v1; GH1="$(indep_hash "$W/gs")"; bare "$W/gs" "$W/gs.git"
  git init -q -b main "$W/br"; mkdir -p "$W/br/src"; seed_toml b.example/br 0.1.0 > "$W/br/tomato.toml"
  printf 'export def f() -> int:\n    return 1\n' > "$W/br/src/br.tom"
  BC1="$(commit "$W/br" one)"; bare "$W/br" "$W/br.git"
  git init -q -b main "$W/pin"; mkdir -p "$W/pin/src"; seed_toml p.example/pin 2.0.0 > "$W/pin/tomato.toml"
  printf 'export def p() -> int:\n    return 7\n' > "$W/pin/src/pin.tom"
  PC1="$(commit "$W/pin" one)"; bare "$W/pin" "$W/pin.git"
  git init -q -b main "$W/mono"; mkdir -p "$W/mono/seeds/a/src" "$W/mono/seeds/b/src" "$W/mono/other"
  seed_toml m.example/a 1.0.0 > "$W/mono/seeds/a/tomato.toml"; printf 'export def a() -> str:\n    return "a from mono"\n' > "$W/mono/seeds/a/src/a.tom"
  seed_toml m.example/b 1.0.0 > "$W/mono/seeds/b/tomato.toml"; printf 'export def b() -> str:\n    return "b from mono"\n' > "$W/mono/seeds/b/src/b.tom"
  printf '#!/bin/sh\necho tool\n' > "$W/mono/seeds/a/tool.sh"; chmod 755 "$W/mono/seeds/a/tool.sh"
  printf 'not a seed\n' > "$W/mono/README"; ln -s ../README "$W/mono/other/link"
  MC1="$(commit "$W/mono" one)"; bare "$W/mono" "$W/mono.git"
  mkdir -p "$W/app/src"; A="$W/app"
  head='[project]
name = "app"
version = "0.1.0"
tomato = "0.51"
'
  printf '%s' "$head" > "$A/tomato.toml"
  printf 'from gs import hi\n\n@main\ndef main():\n    print(hi())\n' > "$A/src/main.tom"
  # ---- seed add --tag: the tag is looked up once; the manifest holds the commit and the tag
  r="$(cd "$A" && tm $t seed add --git "$W/gs.git" --tag v1 2>&1 | norm)"
  checkn "seed add --tag: says which commit the tag is at" "added g.example/gs 1.0.0 to [seeds] of tomato.toml (tag v1 is at $(c12 "$GC1"))
g.example/gs 1.0.0  $GH1  (git HERE/gs.git $(c12 "$GC1"))
wrote tomato.lock (1 seed)" "$r"
  checkn "seed add --tag: tomato.toml holds the commit and the tag" "\"g.example/gs\" = { git = \"$W/gs.git\", rev = \"$GC1\", tag = \"v1\" }" "$(sed -n '/^\[seeds\]/,$p' "$A/tomato.toml" | sed 1d | norm)"
  checkn "seed add --tag: the program uses the seed" "hi 1.0" "$(cd "$A" && tm $t run 2>&1)"
  checkn "seed add --tag: a lock that needs no path is still version 1" "version = 1" "$(sed -n 2p "$A/tomato.lock")"
  # ---- seed verify: a fresh install matches
  r="$(cd "$A" && tm $t seed verify 2>&1 | norm; echo "rc=$?")"
  checkn "seed verify: every copy matches the lock" "ok       g.example/gs 1.0.0  store: $(store_of "$GH1" | norm)
verified 1 copy of 1 locked seed: all match tomato.lock
rc=0" "$r"
  # ---- seed update: nothing to do, then the tag moves (an annotated tag, which has to be followed to its commit)
  r="$(cd "$A" && tm $t seed update 2>&1 | norm)"
  checkn "seed update: a tag that did not move changes nothing" "g.example/gs: tag v1 is still at $(c12 "$GC1")
g.example/gs 1.0.0: unchanged
tomato.lock is already up to date" "$r"
  seed_toml g.example/gs 1.1.0 > "$W/gs/tomato.toml"
  printf 'export def hi() -> str:\n    return "hi 1.1"\n' > "$W/gs/src/gs.tom"
  GC2="$(commit "$W/gs" two)"; git -C "$W/gs" tag -a -f -m "version 1.1" v1 >/dev/null 2>&1; GH2="$(indep_hash "$W/gs")"; bare "$W/gs" "$W/gs.git"
  cp "$A/tomato.toml" "$W/manifest.before"; cp "$A/tomato.lock" "$W/lock.before"
  r="$(cd "$A" && tm $t seed update --dry-run 2>&1 | norm)"
  checkn "seed update --dry-run: shows the new commit, version and hash, and writes nothing" "g.example/gs: tag v1 is now at $(c12 "$GC2") (was $(c12 "$GC1"))
g.example/gs: 1.0.0 -> 1.1.0
  commit  $(c12 "$GC1") -> $(c12 "$GC2")
  hash    $(c19 "$GH1")... -> $(c19 "$GH2")...
dry run: tomato.toml and tomato.lock are as they were
the seeds above would move; run without --dry-run to do it" "$r"
  cmp -s "$W/manifest.before" "$A/tomato.toml" && cmp -s "$W/lock.before" "$A/tomato.lock" && ok "seed update --dry-run: tomato.toml and tomato.lock are exactly as they were" || bad "seed update --dry-run: tomato.toml and tomato.lock are exactly as they were"
  r="$(cd "$A" && tm $t seed update 2>&1 | norm)"
  checkn "seed update: a version bump asks nothing, moves the rev and writes the new hash" "g.example/gs: tag v1 is now at $(c12 "$GC2") (was $(c12 "$GC1"))
g.example/gs: 1.0.0 -> 1.1.0
  commit  $(c12 "$GC1") -> $(c12 "$GC2")
  hash    $(c19 "$GH1")... -> $(c19 "$GH2")...
wrote tomato.lock (1 seed)" "$r"
  checkn "seed update: only the rev of the line changed, the tag stayed" "+\"g.example/gs\" = { git = \"$W/gs.git\", rev = \"$GC2\", tag = \"v1\" }" "$(diff "$W/manifest.before" "$A/tomato.toml" | grep '^>' | sed 's/^> */+/' | norm)"
  checkn "seed update: the lock has the new commit and the hash of find, sort and sha256" "$GC2 $GH2 1.1.0" "$(lockfield g.example/gs commit) $(lockfield g.example/gs hash) $(lockfield g.example/gs version)"
  checkn "seed update: the program uses the new version" "hi 1.1" "$(cd "$A" && tm $t run 2>&1)"
  checkn "seed update: install --locked agrees with the new manifest and lock" "tomato.lock is up to date" "$(cd "$A" && tm $t seed install --locked 2>&1 | tail -n 1)"
  checkn "seed update: a second update has nothing to do" "tomato.lock is already up to date" "$(cd "$A" && tm $t seed update 2>&1 | tail -n 1)"
  # ---- a new foreign symbol asks again: with no terminal and no --yes the update changes nothing, and --yes accepts
  printf '!getpid() -> int\nexport def hi() -> str:\n    return "hi 1.2"\n' > "$W/gs/src/gs.tom"
  seed_toml g.example/gs 1.2.0 > "$W/gs/tomato.toml"
  GC3="$(commit "$W/gs" three)"; git -C "$W/gs" tag -f v1 >/dev/null 2>&1; bare "$W/gs" "$W/gs.git"
  cp "$A/tomato.toml" "$W/manifest.before"; cp "$A/tomato.lock" "$W/lock.before"
  r="$(cd "$A" && tm $t seed update --dry-run 2>&1 | norm | sed -n '4,5p')"
  checkn "seed update --dry-run: says that it would ask about the new symbol" "  hash    $(c19 "$GH2")... -> $(indep_hash "$W/gs" | cut -c1-19)...
  new foreign symbols: getpid (the update would ask you to accept them)" "$r"
  r="$(cd "$A" && tm $t seed update 2>&1 | norm | cut -c1-200)"
  case "$r" in *"error[E602]: HERE/app/tomato.toml: the seed g.example/gs 1.2.0 declares foreign symbols"*"this command cannot ask here"*"nothing was changed") ok "seed update: a new foreign symbol is asked about again (no terminal, no --yes: refused)";; *) bad "seed update: a new foreign symbol is asked about again" "$r";; esac
  cmp -s "$W/manifest.before" "$A/tomato.toml" && cmp -s "$W/lock.before" "$A/tomato.lock" && ok "seed update: a refused question leaves tomato.toml and tomato.lock exactly as they were" || bad "seed update: a refused question leaves tomato.toml and tomato.lock exactly as they were" "$(diff "$W/manifest.before" "$A/tomato.toml")"
  r="$(cd "$A" && tm $t seed update --yes 2>&1 | norm | tail -n 3)"
  checkn "seed update --yes: accepts and records them" "accepted with --yes; they are recorded in tomato.lock
wrote tomato.lock (1 seed)" "$(printf '%s\n' "$r" | tail -n 2)"
  checkn "seed update --yes: the lock has the symbol and the new commit" "getpid $GC3" "$(sed -n 's/^symbols = \["\(.*\)"\]/\1/p' "$A/tomato.lock") $(lockfield g.example/gs commit)"
  # ---- only the named seeds move; one that is pinned is said to be; a branch is followed
  r="$(cd "$A" && tm $t seed add --git "$W/br.git" --branch main 2>&1 | norm | sed -n 1p)"
  checkn "seed add --branch: the branch is looked up and its commit written" "added b.example/br 0.1.0 to [seeds] of tomato.toml (branch main is at $(c12 "$BC1"))" "$r"
  r="$(cd "$A" && tm $t seed add --git "$W/pin.git" --rev "$PC1" 2>&1 | norm | sed -n 1p)"
  checkn "seed add --rev: a pinned seed (no tag, no branch)" "added p.example/pin 2.0.0 to [seeds] of tomato.toml" "$r"
  printf 'export def f() -> int:\n    return 2\n' > "$W/br/src/br.tom"; seed_toml b.example/br 0.2.0 > "$W/br/tomato.toml"; BC2="$(commit "$W/br" two)"; bare "$W/br" "$W/br.git"
  printf 'export def hi() -> str:\n    return "hi 1.3"\n' > "$W/gs/src/gs.tom"; seed_toml g.example/gs 1.3.0 > "$W/gs/tomato.toml"; GC4="$(commit "$W/gs" four)"; git -C "$W/gs" tag -f v1 >/dev/null 2>&1; bare "$W/gs" "$W/gs.git"
  cp "$A/tomato.toml" "$W/manifest.before"; BH1="$(lockfield b.example/br hash)"
  r="$(cd "$A" && tm $t seed update b.example/br p.example/pin 2>&1 | norm)"
  checkn "seed update NAME...: only the named seeds are looked at; a branch moves, a pinned seed is left" "b.example/br: branch main is now at $(c12 "$BC2") (was $(c12 "$BC1"))
p.example/pin: pinned to the commit $(c12 "$PC1"), with no tag or branch to follow (add tag = \"...\" or branch = \"...\" to its line in tomato.toml, or: tomato seed add --git $W/pin.git --rev NEWCOMMIT)
b.example/br: 0.1.0 -> 0.2.0
  commit  $(c12 "$BC1") -> $(c12 "$BC2")
  hash    $(c19 "$BH1")... -> $(indep_hash "$W/br" | cut -c1-19)...
  note: 0.2.0 is not on the compatible line of 0.1.0 (a new major version, or a new minor one below 1.0)
p.example/pin 2.0.0: unchanged
wrote tomato.lock (3 seeds)" "$r"
  checkn "seed update NAME...: g.example/gs was not named, so its rev did not move" "$GC3" "$(lockfield g.example/gs commit)"
  checkn "seed update NAME...: and only the branch seed's line differs" "+\"b.example/br\" = { git = \"$W/br.git\", rev = \"$BC2\", branch = \"main\" }" "$(diff "$W/manifest.before" "$A/tomato.toml" | grep '^>' | sed 's/^> */+/' | norm)"
  r="$(cd "$A" && tm $t seed update --yes 2>&1 | norm | grep -c 'is now at')"
  checkn "seed update: with no name every seed that follows a tag or branch moves" "1" "$r"
  r="$(cd "$A" && tm $t seed update nope.example/x 2>&1 | norm)"
  checkn "seed update: a name that is not in the manifest is an error" "error[E604]: nope.example/x is not in [seeds] or [test-seeds] of tomato.toml (the seeds there: g.example/gs, b.example/br, p.example/pin)" "$r"
  printf '%s[seeds]\n"x.example/y" = "1.0.0"\n' "$head" > "$W/regapp.toml"; mkdir -p "$W/reg"; cp "$W/regapp.toml" "$W/reg/tomato.toml"
  r="$(cd "$W/reg" && tm $t seed update 2>&1 | norm)"
  checkn "seed update: a registry seed with no registry set up says how to set one up" 'error[E571]: there is no registry set up, so a seed cannot be looked up by name
  = help: tomato seed registry add NAME URL [--maintainer KEY] sets one up; or add the seed from where it lives: tomato seed add gh:USER/REPO --rev COMMIT, tomato seed add --git URL --rev COMMIT, or --path DIR' "$r"
  r="$(cd "$W/gs" && tm $t seed update 2>&1 | norm)"
  checkn "seed update: a seed's own manifest is refused" "error[E604]: HERE/gs/tomato.toml: seeds are updated in a [project], and this file is a seed (a package can use only registered seeds)" "$r"
  r="$(cd "$W/empty" 2>/dev/null || { mkdir -p "$W/empty" && cd "$W/empty"; }; printf '%s' "$head" > tomato.toml; tm $t seed update 2>&1; echo "rc=$?")"
  checkn "seed update: a project with no seeds has nothing to update" "the manifest lists no seeds: nothing to update
rc=0" "$r"
  # a refused question changes nothing in any seed (two seeds move, the second declares a symbol)
  printf '!sym_one() -> int\nexport def f() -> int:\n    return 3\n' > "$W/br/src/br.tom"; BC3="$(commit "$W/br" three)"; bare "$W/br" "$W/br.git"
  printf 'export def hi() -> str:\n    return "hi 1.4"\n' > "$W/gs/src/gs.tom"; GC5="$(commit "$W/gs" five)"; git -C "$W/gs" tag -f v1 >/dev/null 2>&1; bare "$W/gs" "$W/gs.git"
  cp "$A/tomato.toml" "$W/manifest.before"; cp "$A/tomato.lock" "$W/lock.before"
  (cd "$A" && tm $t seed update 2>&1 | grep -c 'E602' | sed 's/^/x/') >/dev/null
  cmp -s "$W/manifest.before" "$A/tomato.toml" && cmp -s "$W/lock.before" "$A/tomato.lock" && ok "seed update: when one of two moving seeds is refused, neither moves" || bad "seed update: when one of two moving seeds is refused, neither moves"
  (cd "$A" && tm $t seed update --yes >/dev/null 2>&1)
  checkn "seed update --yes: both moved after the answer" "$GC5 $BC3" "$(lockfield g.example/gs commit) $(lockfield b.example/br commit)"
  # ---- a tag that does not exist, and names that git would read as options
  git -C "$W/gs" tag -d v1 >/dev/null 2>&1; bare "$W/gs" "$W/gs.git"
  r="$(cd "$A" && tm $t seed update g.example/gs 2>&1 | norm | cut -c1-120)"
  case "$r" in "error[E599]: fetching the tag v1 from "*) ok "seed update: a tag that the repository no longer has is an error from git (nothing is changed)";; *) bad "seed update: a missing tag" "$r";; esac
  r="$(cd "$A" && tm $t seed add --git "$W/gs.git" --tag=-x 2>&1 | norm | cut -c1-120)"
  case "$r" in *"unknown option"*) ok "seed add: --tag=x is not a form (the option takes the next word)";; *) bad "seed add: --tag=x is not a form" "$r";; esac
  r="$(cd "$A" && tm $t seed add --git "$W/gs.git" --tag -x 2>&1 | norm)"
  checkn "seed add --tag: a name that starts with a hyphen is refused before git is started" "error[E598]: HERE/app/tomato.toml: the tag \"-x\" of the seed at $W/gs.git cannot be used: a name cannot start with a hyphen (it would be read as an option of git)" "$r"
  r="$(cd "$A" && tm $t seed add --git "$W/gs.git" --tag v1 --rev "$GC1" 2>&1 | norm | cut -c1-140)"
  case "$r" in "error: a git seed needs one of --rev COMMIT"*) ok "seed add: --rev and --tag together are refused";; *) bad "seed add: --rev and --tag together" "$r";; esac
  # ---- the path of a seed in a repository that holds several
  printf '%s' "$head" > "$A/tomato.toml"; rm -f "$A/tomato.lock"
  r="$(cd "$A" && tm $t seed add --git "$W/mono.git" --rev "$MC1" --subdir seeds/a 2>&1 | norm)"
  MAH="$(indep_hash "$W/mono/seeds/a")"
  checkn "seed add --subdir: the seed is the folder of the repository" "added m.example/a 1.0.0 to [seeds] of tomato.toml
m.example/a 1.0.0  $MAH  (git HERE/mono.git $(c12 "$MC1") path seeds/a)
wrote tomato.lock (1 seed)" "$r"
  checkn "seed add --subdir: tomato.toml has path" "\"m.example/a\" = { git = \"$W/mono.git\", rev = \"$MC1\", path = \"seeds/a\" }" "$(sed -n '/^\[seeds\]/,$p' "$A/tomato.toml" | sed 1d | norm)"
  checkn "seed add --subdir: the lock has path and is version 2 (version 1 cannot say it)" "version = 2 seeds/a" "$(sed -n 2p "$A/tomato.lock") $(lockfield m.example/a path)"
  checkn "seed add --subdir: the hash is that of the folder alone (find, sort, sha256), the mode of the tool kept" "$MAH 755" "$(lockfield m.example/a hash) $(stat -c %a "$(store_of "$MAH")/tool.sh" 2>/dev/null || stat -f %Lp "$(store_of "$MAH")/tool.sh")"
  (cd "$A" && tm $t seed add --git "$W/mono.git" --rev "$MC1" --subdir seeds/b >/dev/null 2>&1)
  printf 'from a import a\nfrom b import b\n\n@main\ndef main():\n    print(a())\n    print(b())\n' > "$A/src/main.tom"
  checkn "seed add --subdir: two seeds of one repository, both used" "a from mono
b from mono" "$(cd "$A" && tm $t run 2>&1)"
  checkn "seed add --subdir: install --locked agrees" "tomato.lock is up to date" "$(cd "$A" && tm $t seed install --locked 2>&1 | tail -n 1)"
  checkn "seed update: a seed with a path and no tag is pinned (the path stays)" "m.example/a: pinned to the commit $(c12 "$MC1"), with no tag or branch to follow (add tag = \"...\" or branch = \"...\" to its line in tomato.toml, or: tomato seed add --git $W/mono.git --rev NEWCOMMIT)" "$(cd "$A" && tm $t seed update m.example/a 2>&1 | sed -n 1p | norm)"
  r="$(cd "$A" && tm $t seed verify 2>&1 | norm | tail -n 1)"
  checkn "seed verify: seeds of one repository are two copies" "verified 2 copies of 2 locked seeds: all match tomato.lock" "$r"
  r="$(cd "$A" && tm $t seed add --git "$W/mono.git" --rev "$MC1" --subdir seeds/c 2>&1 | norm)"
  checkn "seed add --subdir: a folder with nothing in it" "error[E600]: the seed at $W/mono.git ($(c12 "$MC1")) cannot be used: it has no files in the folder seeds/c (is that path right?)" "$r"
  r="$(cd "$A" && tm $t seed add --git "$W/mono.git" --rev "$MC1" --subdir other 2>&1 | norm)"
  checkn "seed add --subdir: a symbolic link inside the folder is refused (the one outside it, in another folder, is not looked at)" "error[E600]: the seed at $W/mono.git ($(c12 "$MC1")) cannot be used: link is a symbolic link, which a seed cannot contain (it could point outside the seed)" "$r"
  r="$(cd "$A" && tm $t seed add --git "$W/mono.git" --rev "$MC1" --subdir README 2>&1 | norm)"
  checkn "seed add --subdir: a path that is a file, not a folder" "error[E600]: the seed at $W/mono.git ($(c12 "$MC1")) cannot be used: README is a file (or a link or a submodule), not a folder" "$r"
  for bad_sub in ../x /abs seeds//a seeds/a/ seeds/./a; do
    r="$(cd "$A" && tm $t seed add --git "$W/mono.git" --rev "$MC1" --subdir "$bad_sub" 2>&1 | norm | cut -c1-70)"
    case "$r" in "error[E598]: HERE/app/tomato.toml: the path \"$bad_sub\" of the seed at"*|"error[E598]: the path \"$bad_sub\" of the seed at"*) ok "seed add --subdir: '$bad_sub' is refused before git is started";; *) bad "seed add --subdir: '$bad_sub' is refused" "$r";; esac
  done
  # a path in tomato.toml that is not a git seed's: path with a rev but no git is a missing setting; tag and branch together are refused
  printf '%s[seeds]\n"m.example/a" = { rev = "%s", path = "seeds/a" }\n' "$head" "$MC1" > "$A/tomato.toml.x"
  r="$(cd "$A" && cp tomato.toml tomato.toml.keep && cp tomato.toml.x tomato.toml && tm $t seed install 2>&1 | norm; cp tomato.toml.keep tomato.toml)"
  checkn "tomato.toml: a rev and a path with no git is refused (a mix of the two forms)" "error[E568]: HERE/app/tomato.toml:6: seeds.\"m.example/a\" has path and also rev, tag or branch but no git: a path seed is only { path = \"../folder\" }, and a git seed needs git (its path is the folder of the repository)" "$r"
  printf '%s[seeds]\n"m.example/a" = { git = "%s/mono.git", rev = "%s", tag = "v1", branch = "main" }\n' "$head" "$W" "$MC1" > "$A/tomato.toml"
  checkn "tomato.toml: a tag and a branch together are refused" "error[E568]: HERE/app/tomato.toml:6: seeds.\"m.example/a\" has tag and also branch: a seed follows one or the other" "$(cd "$A" && tm $t seed install 2>&1 | norm)"
  printf '%s[seeds]\n"m.example/a" = { git = "%s/mono.git", rev = "%s", path = "seeds/a" }\n"m.example/b" = { git = "%s/mono.git", rev = "%s", path = "seeds/b", tag = "-x" }\n' "$head" "$W" "$MC1" "$W" "$MC1" > "$A/tomato.toml"
  r="$(cd "$A" && tm $t seed install 2>&1 | norm)"
  checkn "tomato.toml: a tag that git would read as an option is refused" "error[E598]: HERE/app/tomato.toml: the tag \"-x\" of the seed m.example/b cannot be used: a name cannot start with a hyphen (it would be read as an option of git)" "$r"
  # a build checks the path too: the lock says another path than the manifest
  printf '%s[seeds]\n"m.example/a" = { git = "%s/mono.git", rev = "%s", path = "seeds/a" }\n' "$head" "$W" "$MC1" > "$A/tomato.toml"
  (cd "$A" && tm $t seed install >/dev/null 2>&1)
  sed -i.bak 's#path = "seeds/a"#path = "seeds/b"#' "$A/tomato.toml" && rm -f "$A/tomato.toml.bak"
  printf 'from a import a\n\n@main\ndef main():\n    print(a())\n' > "$A/src/main.tom"
  checkn "a build: the lock holds another path than tomato.toml, so run says install" "error[E569]: HERE/app/tomato.toml: tomato.lock has the seed m.example/a from another source than the git URL and rev in tomato.toml
  = help: run: tomato seed install" "$(cd "$A" && tm $t run 2>&1 | norm | head -n 2)"
  sed -i.bak 's#path = "seeds/b"#path = "seeds/a"#' "$A/tomato.toml" && rm -f "$A/tomato.toml.bak"
  # ---- the lock's format version
  cp "$A/tomato.lock" "$W/lock.v2"
  sed -i.bak 's/^version = 2/version = 3/' "$A/tomato.lock" && rm -f "$A/tomato.lock.bak"
  checkn "tomato.lock: a version this Tomato does not know is refused (a newer Tomato wrote it)" "error[E578]: HERE/app/tomato.lock: this lock is not version 1 or 2 (a newer Tomato wrote it?): run \`tomato seed install\` to write it again" "$(cd "$A" && tm $t seed verify 2>&1 | norm | head -n 1)"
  sed -i.bak 's/^version = 3/version = 1/' "$A/tomato.lock" && rm -f "$A/tomato.lock.bak"
  checkn "tomato.lock: a git path in a version 1 lock is a damaged lock" "error[E578]: HERE/app/tomato.lock: a git [[seed]] entry has a path, which only a lock of version 2 has: the lock is damaged, run \`tomato seed install\`" "$(cd "$A" && tm $t seed verify 2>&1 | norm | head -n 1)"
  cp "$W/lock.v2" "$A/tomato.lock"
  checkn "tomato.lock: install --locked on a version 2 lock that is right" "tomato.lock is up to date" "$(cd "$A" && tm $t seed install --locked 2>&1 | tail -n 1)"
  # ---- seed verify finds a changed copy, a missing copy, an edited path seed, and a vendored copy
  mkdir -p "$W/loc/src"; seed_toml acme.example/loc 0.3.0 > "$W/loc/tomato.toml"; printf 'export def local_name() -> str:\n    return "loc"\n' > "$W/loc/src/loc.tom"
  (cd "$A" && tm $t seed add --path ../loc >/dev/null 2>&1)
  MAH="$(lockfield m.example/a hash)"; LH="$(lockfield acme.example/loc hash)"
  r="$(cd "$A" && tm $t seed verify 2>&1 | norm; echo "rc=$?")"
  checkn "seed verify: a git seed in the store and a path seed, one line each" "ok       acme.example/loc 0.3.0  path: HERE/loc
ok       m.example/a 1.0.0  store: $(store_of "$MAH" | norm)
verified 2 copies of 2 locked seeds: all match tomato.lock
rc=0" "$r"
  chmod -R u+w "$(store_of "$MAH")"; printf 'x\n' >> "$(store_of "$MAH")/src/a.tom"
  printf 'x\n' >> "$W/loc/src/loc.tom"
  r="$(cd "$A" && tm $t seed verify > "$W/v.out" 2> "$W/v.err"; echo "rc=$?"; norm < "$W/v.out"; norm < "$W/v.err")"
  checkn "seed verify: a changed store copy and an edited path folder are problems, every copy is listed, exit status 1" "rc=1
CHANGED  acme.example/loc 0.3.0: the path copy $W/loc has the content hash $(indep_hash "$W/loc"), but tomato.lock says $LH; the folder was edited after it was locked: run: tomato seed install
CHANGED  m.example/a 1.0.0: the store copy $(store_of "$MAH") has the content hash $(indep_hash "$(store_of "$MAH")"), but tomato.lock says $MAH; run: tomato seed install (it fetches the seed again and replaces the damaged copy)
error[E606]: HERE/app/tomato.lock: verify found 2 problems in 2 locked seeds (2 copies checked)" "$(printf '%s' "$r" | sed "s#$W#HERE/su#g")"
  rm -rf "$(store_of "$MAH")"
  r="$(cd "$A" && tm $t seed verify 2>/dev/null | grep MISSING | norm)"
  checkn "seed verify: a seed that is not in the store is missing" "MISSING  m.example/a 1.0.0: the store copy $(store_of "$MAH" | norm) is not there (run: tomato seed install)" "$r"
  sed -i.bak '$d' "$W/loc/src/loc.tom"; rm -f "$W/loc/src/loc.tom.bak"
  (cd "$A" && tm $t seed install >/dev/null 2>&1)
  checkn "seed verify: install fetches the missing copy again, and the edit was undone (no change of the lock)" "verified 2 copies of 2 locked seeds: all match tomato.lock" "$(cd "$A" && tm $t seed verify 2>&1 | tail -n 1)"
  # the vendor folder
  printf '[seed-store]\nvendor = "vendor"\n' >> "$A/tomato.toml"
  r="$(cd "$A" && tm $t seed vendor >/dev/null 2>&1; tm $t seed verify 2>&1 | norm)"
  checkn "seed verify: with [seed-store] vendor, the vendor copies are checked too" "ok       acme.example/loc 0.3.0  path: HERE/loc
ok       acme.example/loc 0.3.0  vendor: HERE/app/vendor/acme.example/loc
ok       m.example/a 1.0.0  store: $(store_of "$MAH" | norm)
ok       m.example/a 1.0.0  vendor: HERE/app/vendor/m.example/a
verified 4 copies of 2 locked seeds: all match tomato.lock" "$r"
  printf 'x\n' >> "$A/vendor/m.example/a/src/a.tom"; mv "$A/vendor/acme.example/loc" "$W/loc.moved"; mv "$W/loc" "$W/loc.away"
  r="$(cd "$A" && tm $t seed verify > "$W/v.out" 2>&1; echo "rc=$?"; norm < "$W/v.out" | sed "s#$MAH#MAH#g; s#$(indep_hash "$A/vendor/m.example/a")#NEW#")"
  checkn "seed verify: an edited vendor copy, a missing one, and a path folder that is gone (the vendor copy serves the build: skipped)" "rc=1
skipped  acme.example/loc 0.3.0: the folder HERE/loc is not here, and the build uses the vendor copy
MISSING  acme.example/loc 0.3.0: the vendor copy HERE/app/vendor/acme.example/loc is not there (run: tomato seed vendor)
ok       m.example/a 1.0.0  store: $(store_of "$MAH" | norm | sed "s#$MAH#MAH#")
CHANGED  m.example/a 1.0.0: the vendor copy HERE/app/vendor/m.example/a has the content hash NEW, but tomato.lock says MAH; run: tomato seed vendor
error[E606]: HERE/app/tomato.lock: verify found 2 problems in 2 locked seeds (2 copies checked)" "$(printf '%s' "$r" | sed "s#$W#HERE/su#g")"
  mv "$W/loc.away" "$W/loc"; mv "$W/loc.moved" "$A/vendor/acme.example/loc"
  # verify with no lock, and with a lock that has no seeds
  mkdir -p "$W/nolock"; printf '%s' "$head" > "$W/nolock/tomato.toml"
  checkn "seed verify: no lock and no seeds is nothing to verify" "there is no tomato.lock and the manifest lists no seeds: nothing to verify" "$(cd "$W/nolock" && tm $t seed verify 2>&1)"
  printf '%s[seeds]\n"acme.example/loc" = { path = "../loc" }\n' "$head" > "$W/nolock/tomato.toml"
  mkdir -p "$W/nolock2"; cp "$W/nolock/tomato.toml" "$W/nolock2/tomato.toml"; sed -i.bak 's#\.\./loc#../loc#' "$W/nolock2/tomato.toml"; rm -f "$W/nolock2/tomato.toml.bak"
  checkn "seed verify: seeds in the manifest and no lock is an error that says install" "error[E569]: HERE/nolock/tomato.toml: the manifest lists seeds, but there is no tomato.lock beside it
  = help: run: tomato seed install" "$(cd "$W/nolock" && tm $t seed verify 2>&1 | norm | sed "s#$W#HERE/su#g; s#HERE/HERE/su#HERE/su#")"
  r="$(cd "$A" && tm $t seed verify extra 2>&1)"
  checkn "seed verify: takes no words" "error: tomato seed verify takes no words (usage: tomato seed verify)" "$r"
  # a seed listed in [seeds] and in [test-seeds] moves in both
  git init -q -b main "$W/two"; mkdir -p "$W/two/src"; seed_toml t.example/two 1.0.0 > "$W/two/tomato.toml"; printf 'export def two() -> int:\n    return 1\n' > "$W/two/src/two.tom"
  commit "$W/two" one >/dev/null; git -C "$W/two" tag v1; bare "$W/two" "$W/two.git"
  mkdir -p "$W/app2"; printf '%s' "$head" > "$W/app2/tomato.toml"
  (cd "$W/app2" && tm $t seed add --git "$W/two.git" --tag v1 >/dev/null 2>&1; tm $t seed add --git "$W/two.git" --tag v1 --test >/dev/null 2>&1)
  printf 'export def two() -> int:\n    return 2\n' > "$W/two/src/two.tom"; seed_toml t.example/two 1.0.1 > "$W/two/tomato.toml"
  TC2="$(commit "$W/two" two)"; git -C "$W/two" tag -f v1 >/dev/null 2>&1; bare "$W/two" "$W/two.git"
  (cd "$W/app2" && tm $t seed update >/dev/null 2>&1)
  check "seed update: a seed in [seeds] and [test-seeds] gets the new rev in both lines" "2 $TC2" "$(grep -c "rev = \"$TC2\", tag = \"v1\"" "$W/app2/tomato.toml") $(sed -n 's/^commit = "\(.*\)"/\1/p' "$W/app2/tomato.lock")"
  # the bare-clone cache: a repository is kept as a bare clone under seeds/git, a second fetch adds only new objects, and a commit the clone holds needs no repository

  TCDIR="$th/seeds/git/$(printf '%s' "$W/two.git" | sha256 | cut -c1-40)"
  check "seed fetch: a bare clone is kept for the repository (a folder named by the hash of its URL)" "yes" "$([ -f "$TCDIR/HEAD" ] && echo yes)"
  check "seed fetch: the kept clone holds the commit that was fetched" "yes" "$(git --git-dir="$TCDIR" cat-file -e "$TC2^{commit}" && echo yes)"
  rm -rf "$th/seeds/store"; mv "$W/two.git" "$W/two.gone"
  r="$(cd "$W/app2" && tm $t seed install --locked 2>&1 | norm | tail -n 1)"
  check "seed fetch: a second fetch of a commit already kept works with the repository gone (no network)" "tomato.lock is up to date" "$r"
  check "seed fetch: and the seed is back in the store, with the same hash" "yes" "$(test -d "$(store_of "$(sed -n 's/^hash = "\(.*\)"/\1/p' "$W/app2/tomato.lock" | sed -n 1p)")" && echo yes)"
  mv "$W/two.gone" "$W/two.git"
  rm -rf "$th/seeds/store"; printf 'garbage\n' > "$TCDIR/HEAD"
  r="$(cd "$W/app2" && tm $t seed install --locked 2>&1 | norm | tail -n 1)"
  check "seed fetch: a damaged kept clone is replaced and the fetch still works" "tomato.lock is up to date" "$r"
  cd "$work" || true
}
t_cli_project() { # the project layout and the commands that use it (D94b): init, run, build, the built program, raw inputs, File inputs
  cli_setup
  noconf() { TOMATO_HOME="$work/uh" "$@"; }
  mkdir -p "$work/uh"; B="$work/proj"; mkdir -p "$B/hello"; cd "$B/hello" || return 1
  # ---- tomato init
  r="$(noconf $t init 2>&1)"
  check "init: says what it made" "created tomato.toml, src/main.tom, tests/example.tom and .gitignore
next: tomato run, tomato build, tomato test" "$r"
  check "init: the project's name is the folder's, the version 0.1.0, tomato the compiler's major and minor" '[project]
name = "hello"
version = "0.1.0"
tomato = "'"$(cat "$root/VERSION" | awk -F. '{ print $1 "." $2 }')"'"' "$(sed -n 1,4p tomato.toml)"
  check "init: .gitignore leaves builds/ out" "builds/" "$(cat .gitignore)"
  check "init: the layout" "src/main.tom tests/example.tom" "$(ls src/* tests/* | tr '\n' ' ' | sed 's/ $//')"
  check "init: the manifest passes tomato config" "project: hello 0.1.0 (needs Tomato $(cat "$root/VERSION" | awk -F. '{ print $1 "." $2 }') or newer)" "$(noconf $t config | tail -n 1)"
  r="$(noconf $t init 2>&1)"; rc=$?
  check "init: refuses to overwrite and names the files" "error: tomato init will not overwrite: tomato.toml, src/main.tom, tests/example.tom, .gitignore (nothing was written; move them away, or use another folder); an existing .gitignore needs the line builds/ added by hand
rc=1" "$r
rc=$rc"
  rm -f tests/example.tom
  check "init: one existing file is named, and the others are not written" "error: tomato init will not overwrite: tomato.toml, src/main.tom, .gitignore (nothing was written; move them away, or use another folder); an existing .gitignore needs the line builds/ added by hand $([ ! -e tests/example.tom ] && echo none-written)" "$(noconf $t init 2>&1 | tr '\n' ' ')$([ ! -e tests/example.tom ] && echo none-written)"
  mkdir -p "$B/named" && (cd "$B/named" && noconf $t init 'my "app"' >/dev/null 2>&1; check "init: NAME is the project's name, quoted in the file" 'name = "my \"app\""' "$(sed -n 2p tomato.toml)"; check "init: the example test passes" "" "$(noconf $t run tests/example.tom 2>&1)"; check "init: and the hello world runs" "hello, world" "$(noconf $t run 2>&1)")
  mkdir -p "$B/seedy" && (cd "$B/seedy" && noconf $t init --seed acme.example/thing-x >/dev/null 2>&1
    check "init --seed: a seed manifest, a module named for the seed, a test that imports it" "[seed] acme.example/thing-x src/thing_x.tom tests/example.tom" "$(sed -n 1p tomato.toml) $(sed -n 2p tomato.toml | sed 's/name = \"\(.*\)\"/\1/') $(ls src/* tests/* | tr '\n' ' ' | sed 's/ $//')"
    check "init --seed: the placeholders are there, and the seed passes tomato seed check up to the owner" "1" "$(grep -c 'TODO' tomato.toml | sed 's/^2$/1/')"
    check "init --seed: the example test runs" "" "$(noconf $t run tests/example.tom 2>&1)"
    check "init --seed: the default owner is a placeholder that seed check accepts as a name" "yourdomain.example/seedy" "$(mkdir -p ../seedy2 && cd ../seedy2 && noconf $t init --seed >/dev/null 2>&1; sed -n 2p tomato.toml | sed 's/name = \"\(.*\)\"/\1/' | sed 's/seedy2/seedy/')")
  mkdir -p "$B/bad" && (cd "$B/bad"
    check "init: a bad seed name is refused" "error: 'Bad' is not a seed name: write tomato init --seed owner/name (an owner is lowercase letters, digits, dots and hyphens, a name starts with a letter)" "$(noconf $t init --seed Bad 2>&1)"
    check "init: an unknown option is refused" "error: unknown option '--lib' for 'tomato init' (usage: tomato init [NAME] [--seed])" "$(noconf $t init --lib 2>&1)"
    check "init: two names are refused" "error: tomato init takes one NAME, not 'a' and 'b'" "$(noconf $t init a b 2>&1)"
    [ -z "$(ls -A)" ] && ok "init: a refused init writes nothing" || bad "init: a refused init writes nothing" "$(ls -A)")
  cd "$B/hello" || return 1
  # ---- run
  check "run: no word runs src/main.tom of the project" "hello, world" "$(noconf $t run 2>&1)"
  check "run: from a folder below the project" "hello, world" "$(cd tests && noconf $t run 2>&1)"
  cat > src/main.tom <<'EOF'
from util import twice

@main
def main(who: str = 'world', times: int = 1):
    for i in range(times):
        print('hello,', who)

@prime
def prime(n: int):
    print(n, twice(n))

@greet
def greet():
    print('group greet')

@greet.loud
def loud():
    print('LOUD')

@greet.quiet
def quiet():
    print('quiet')

@all
def all(*args: tuple[str]):
    print(len(args), args)

@lines
def lines(data: File):
    for l in data:
        print('>', l.strip())

@nums
def nums(a: int, b: int = 2):
    print(a + b)
EOF
  printf 'export def twice(n: int) -> int:\n    return n * 2\n' > src/util.tom
  check "run: an entry of src/main.tom and its inputs (a word with no .tom and no / is an entry)" "17 34" "$(noconf $t run prime 17 2>&1)"
  check "run: main's defaults, and main given its inputs" "hello, world
hello, bob
hello, bob" "$(noconf $t run 2>&1; noconf $t run main bob 2 2>&1)"
  check "run: a dotted entry, and the group of a dotted name" "LOUD
group greet
LOUD
quiet" "$(noconf $t run greet.loud 2>&1; noconf $t run greet 2>&1)"
  check "run: FILE ENTRY INPUTS is the full form" "17 34" "$(noconf $t run src/main.tom prime 17 2>&1)"
  check "run: everything after the entry is raw input, options included" "4 ('a', '--mode', 'release', '-o')" "$(noconf $t run all a --mode release -o 2>&1)"
  check "run: -- ends the options, and the next word is still the entry" "2 ('-x', '--mode')" "$(noconf $t run -- all -x --mode 2>&1)"
  check "run: an option before the entry is read, and the entry still runs" "17 34" "$(noconf $t run --mode debug prime 17 2>&1)"
  check "run: an option before the entry is read (--mode release makes the release error text)" "error[E01]: division by zero (line 6)" "$(printf '@main\ndef main():\n    half(0)\n\ndef half(n: int):\n    print(5 // n)\n' > src/zero.tom; noconf $t run --mode release src/zero.tom 2>&1)"
  check "run: an unknown option before the entry is refused" "error: unknown option '-x' for 'tomato run' (options go before the entry: the words after it are its inputs, read as they are; after -- no word is an option)" "$(noconf $t run -x 2>&1)"
  check "run: a second file word is refused with a hint" "error: 'src/util.tom' looks like a file, but the file is already src/main.tom: after it comes an entry name such as main (tomato run FILE [ENTRY [INPUTS...]])" "$(noconf $t run src/main.tom src/util.tom 2>&1)"
  r="$(noconf $t run nosuch 2>&1)"; case "$r" in "error[E"*"]: no function is marked @nosuch"*) ok "run: an entry that does not exist is a compile error";; *) bad "run: an entry that does not exist is a compile error" "$r";; esac
  check "run: an input that is not a number names its position" "1" "$(noconf $t run prime x 2>&1 | grep -c "input 1 (n) must be a whole number, found 'x'")"
  check "run: too few inputs says that an input needs a default to be left out" "1" "$(noconf $t run nums 2>&1 | grep -c "nums takes 1 to 2 inputs (a, b), but got 0")"
  # ---- File inputs
  printf 'one\ntwo\n' > in.txt
  check "File input: a file is opened for reading and closed after the entry" "> one
> two" "$(noconf $t run lines in.txt 2>&1)"
  check "File input: - is standard input" "> x
> y" "$(printf 'x\ny\n' | noconf $t run lines - 2>&1)"
  check "File input: a missing file stops with a message naming the input before the entry runs" "error[E592]: input 1 must be a file that can be read, but 'nofile.txt' cannot be opened: No such file or directory" "$(noconf $t run lines nofile.txt 2>&1 | head -n 1)"
  check "File input: a folder cannot be read either" "1" "$(noconf $t run lines src 2>&1 | grep -c "input 1 must be a file that can be read, but 'src' cannot be opened")"
  check "File input: no word for it is the usage error" "1" "$(noconf $t run lines 2>&1 | grep -c "lines takes 1 input (data), but got 0")"
  printf '@main\ndef main(f: File = None):\n    print(1)\n' > src/dflt.tom
  r="$(noconf $t run src/dflt.tom 2>&1 | head -n 1)"
  case "$r" in "error[E"*"]: a File input cannot have a default"*|"error[E"*"]: "*) ok "File input: a default is refused at compile time";; *) bad "File input: a default is refused at compile time" "$r";; esac
  check "File input: and the message says why" "1" "$(noconf $t run src/dflt.tom 2>&1 | grep -c 'a File input cannot have a default')"
  # ---- build and the built program
  rm -f src/dflt.tom src/zero.tom
  check "build: no word builds src/main.tom into builds/NAME (the project's name)" "wrote builds/hello" "$(noconf $t build 2>&1)"
  check "builds/NAME: no word runs main" "hello, world" "$(builds/hello 2>&1)"
  check "builds/NAME: main with inputs, named" "hello, bob" "$(builds/hello main bob 2>&1)"
  check "builds/NAME: an entry and its inputs" "17 34" "$(builds/hello prime 17 2>&1)"
  check "builds/NAME: a dotted entry and a group" "LOUD
group greet
LOUD
quiet" "$(builds/hello greet.loud 2>&1; builds/hello greet 2>&1)"
  check "builds/NAME: raw inputs, options included" "3 ('a', '-b', '--mode')" "$(builds/hello all a -b --mode 2>&1)"
  check "builds/NAME: a File input from a file and from standard input" "> one
> two
> x" "$(builds/hello lines in.txt 2>&1; printf 'x\n' | builds/hello lines - 2>&1)"
  check "builds/NAME: a missing file stops first" "error[E592]: input 1 must be a file that can be read, but 'no.txt' cannot be opened: No such file or directory" "$(builds/hello lines no.txt 2>&1 | head -n 1)"
  check "builds/NAME: a first word that is no entry is an error that lists the entries" "error[E591]: this program has no entry '5' (its entries are: main, prime, greet, greet.loud, greet.quiet, all, lines, nums); the first word names the entry and its inputs follow it, as in: main INPUT..." "$(builds/hello 5 2>&1 | head -n 1)"
  check "builds/NAME: tests are not entries" "1" "$(printf '\n@test.x\ndef x():\n    assert True\n' >> src/main.tom; noconf $t build >/dev/null 2>&1; builds/hello test 2>&1 | grep -c "has no entry 'test'")"
  check "builds/NAME: sys.argv is the program and the inputs" "2 [x]" "$(printf '\nimport sys\n@argv\ndef argv(*a: tuple[str]):\n    print(len(sys.argv()), a)\n' >> src/main.tom; noconf $t build >/dev/null 2>&1; builds/hello argv x 2>&1 | sed 's/\[.*\]/[x]/' | sed 's/^2 .*/2 [x]/')"
  check "build --entry: a program with the one entry, taking just its inputs" "34" "$(noconf $t build --entry prime -o builds/p1 >/dev/null 2>&1 && builds/p1 17 2>&1 | sed 's/17 //')"
  check "build -o: wins over builds/NAME" "wrote other/prog" "$(mkdir -p other; noconf $t build -o other/prog 2>&1 | sed 's#^wrote .*other/prog#wrote other/prog#')"
  check "build FILE: builds/STEM for another file" "wrote builds/util_main" "$(printf '@main\ndef main():\n    print(7)\n' > src/util_main.tom; noconf $t build src/util_main.tom 2>&1)"
  check "build: ... and it runs" "7" "$(builds/util_main 2>&1)"
  check "build: a word that is no file is refused" "error: 'prime' is not a file: a file ends in .tom or has a / in it (tomato build [FILE]; with no FILE it is the project's src/main.tom)" "$(noconf $t build prime 2>&1)"
  check "build: [build] output of the manifest still applies (D92c)" "wrote out/app" "$(printf '[build]\noutput = "out/app"\n' >> tomato.toml; noconf $t build 2>&1)"
  check "build: ... and builds/ is then left alone" "no" "$(rm -rf builds; noconf $t build >/dev/null 2>&1; [ -e builds ] && echo yes || echo no)"
  sed -i.bak '/^\[build\]/,$d' tomato.toml; rm -f tomato.toml.bak
  check "build: from a folder below the project, builds/ is the project's" "wrote $B/hello/builds/hello" "$(cd tests && noconf $t build 2>&1)"
  # ---- src/ is found from tests/
  printf 'from util import twice\n\n@main\ndef main():\n    assert twice(4) == 8\n    print("ok")\n' > tests/uses_src.tom
  check "src: a test in tests/ imports a module of src/" "ok" "$(noconf $t run tests/uses_src.tom 2>&1)"
  printf 'from util import twice\n\n@main\ndef main():\n    assert twice(4) == 9\n' > tests/fails.tom
  r="$(noconf $t run tests/fails.tom 2>&1)"; rc=$?
  check "src: a failing assert in a test is an error and a status of 1" "1 1" "$(echo "$r" | grep -c 'assert') $rc"
  printf 'import main\n\n@main\ndef main():\n    print(1)\n' > tests/imports_main.tom
  check "src: main cannot be imported, and the message says what to do" "1" "$(noconf $t run tests/imports_main.tom 2>&1 | grep -c "cannot import 'main'")"
  printf 'import nosuch\n\n@main\ndef main():\n    nosuch.f()\n' > tests/importer.tom
  check "src: the module that is not found lists the src folder among the places" "1" "$(noconf $t run tests/importer.tom 2>&1 | grep -c 'next to the program, in the src folder of the project and in the standard library')"
  printf 'from util import twice\n\n@main\ndef main():\n    print(twice("x"))\n' > tests/typo.tom
  check "src: an error in a module of src/ names src/util.tom" "1" "$(noconf $t run tests/typo.tom 2>&1 | grep -c -- '--> src/util.tom\|--> tests/typo.tom')"
  rm -f tests/fails.tom tests/imports_main.tom tests/importer.tom tests/typo.tom
  # the example project of the repository
  cp -R "$root/examples/project" "$work/exproj" && cd "$work/exproj" || return 1
  check "examples/project: tomato run is the usage line" "usage: tomato run count FILE    (a file, or - for standard input)" "$(noconf $t run 2>&1)"
  check "examples/project: an entry with a File input" "9" "$(noconf $t run count words.txt 2>&1)"
  check "examples/project: from standard input" "3" "$(printf 'a b c' | noconf $t run count - 2>&1)"
  check "examples/project: its test (a module of src/ imported from tests/) passes" "" "$(noconf $t run tests/test_words.tom 2>&1)"
  check "examples/project: built and run" "9" "$(noconf $t build >/dev/null 2>&1 && builds/wordcount count words.txt 2>&1)"
  cd "$B/hello" || return 1
  # ---- outside a project
  mkdir -p "$B/loose" && cd "$B/loose" || return 1
  printf '@main\ndef main():\n    print(3)\n' > a.tom
  check "run: no word and no project is an error that says what to do" "error: there is no tomato.toml in this folder or a parent folder, so there is no project's src/main.tom to run: name a file (tomato run FILE.tom), or start a project here with tomato init" "$(noconf $t run 2>&1)"
  check "build: no word and no project is the same error" "error: there is no tomato.toml in this folder or a parent folder, so there is no project's src/main.tom to build: name a file (tomato build FILE.tom), or start a project here with tomato init" "$(noconf $t build 2>&1)"
  check "build: a file outside a project goes to builds/ of the current folder" "wrote builds/a" "$(noconf $t build a.tom 2>&1)"
  check "build: ... and runs" "3" "$(builds/a)"
  mkdir -p "$B/empty/src" && cd "$B/empty" && printf '[project]\nname = "e"\nversion = "0.1.0"\ntomato = "0.51"\n' > tomato.toml
  check "run: a project with no src/main.tom says so" "error: the project in $B/empty has no src/main.tom (the program of a project is src/main.tom; tomato run FILE.tom runs another file)" "$(noconf $t run 2>&1)"
  # ---- a seed's hash leaves builds/ out
  mkdir -p "$B/sd/src" && cd "$B/sd" && printf '[seed]\nname = "acme.example/sd"\nversion = "1.0.0"\ntomato = "0.51"\n' > tomato.toml && printf 'export def f() -> int:\n    return 1\n' > src/sd.tom
  h1="$(noconf $t seed hash .)"; mkdir -p builds && printf 'x' > builds/prog; h2="$(noconf $t seed hash .)"
  check "seed hash: a top-level builds/ is not part of the seed" "$h1" "$h2"
  mkdir -p src/builds && printf 'y' > src/builds/z.tom; h3="$(noconf $t seed hash .)"
  [ "$h1" != "$h3" ] && ok "seed hash: a builds folder deeper down still counts" || bad "seed hash: a builds folder deeper down still counts"
  cd "$root" || return 1
}
t_manedit_logic() { # the text editor of tomato.toml behind `tomato seed add` and `remove` (compiler/src/manedit.tom): what it changes and what it leaves alone
  cli_setup
  mkdir -p "$work/me"; cp compiler/src/manedit.tom tests/manedit_logic.tom "$work/me/"
  r="$(cd "$work/me" && $t run manedit_logic.tom test 2>&1 | tail -n 1)"
  case "$r" in *" passed, 0 failed, 0 skipped") ok "manedit: the editor's rules: $r";; *) bad "manedit: the editor's rules" "$(cd "$work/me" && $t run manedit_logic.tom test 2>&1 | grep -v '^ok ' | head -12)";; esac
}
t_manifest_logic() { # the rules of compiler/src/manifest.tom as @test functions, and its version order against dev/semver.tom's semver_cmp (the release tool's)
  cli_setup
  mkdir -p "$work/ml"; cp compiler/src/manifest.tom compiler/src/config.tom compiler/src/diag.tom compiler/src/modnames.tom tests/manifest_logic.tom "$work/ml/"
  r="$(cd "$work/ml" && $t run manifest_logic.tom test 2>&1 | tail -n 1)"
  case "$r" in *" passed, 0 failed, 0 skipped") ok "manifest: the reader's rules: $r";; *) bad "manifest: the reader's rules" "$(cd "$work/ml" && $t run manifest_logic.tom test 2>&1 | grep -v '^ok ' | head -12)";; esac
  # the order of versions: Tomato's compare_versions and the release tool's semver_cmp (dev/semver.tom) give the same answer for every pair
  cp dev/semver.tom "$work/ml/"
  { printf 'from semver import semver_cmp\n@main\ndef main(*pairs: tuple[str]):\n    out: list[str] = []\n    for p in pairs:\n        w = p.split(":")\n        out.append(str(semver_cmp(w[0], w[1])))\n    print(" ".join(out))\n'; } > "$work/ml/ref.tom"
  list="0.9 0.51 0.51.0 1.0.0-alpha 1.0.0-alpha.1 1.0.0-alpha.beta 1.0.0-beta 1.0.0-beta.2 1.0.0-beta.11 1.0.0-rc.1 1.0.0-rc.2 1.0.0-rc.10 1.0.0 1.0 1.0.1 1.0.10 1.0.9 1.1.0 2.0.0 10.0.0 1.0.0-0 1.0.0-1 1.0.0-x-y"
  pairs=""
  for a in $list; do for b in $list; do pairs="$pairs $a:$b"; done; done
  want="$(cd "$work/ml" && $t run ref.tom main $pairs 2>&1)"
  { printf 'from manifest import compare_versions\n@main\ndef main(*pairs: tuple[str]):\n    out: list[str] = []\n    for p in pairs:\n        w = p.split(":")\n        out.append(str(compare_versions(w[0], w[1])))\n    print(" ".join(out))\n'; } > "$work/ml/order.tom"
  got="$(cd "$work/ml" && $t run order.tom main $pairs 2>&1)"
  check "manifest: compare_versions agrees with dev/semver.tom's semver_cmp on every pair" "$want" "$got"
}
t_cli_repl_1() {
  part="${1:-1}"; cli_setup
  if step 1; then
  check "glob and empty inputs survive" "[*][]" "$(cd "$work" && $t run echo.tom main '*' '')"
  check "-- passes flag-like inputs" "[-o][--entry]" "$($t run "$work/echo.tom" -- main -o --entry)"
  # (a checkout: compiler/ and VERSION beside std/, with the program at its root, as the bootstrap command of compiler/bootstrap/README.md makes it)
  mkdir -p "$work/co/compiler"; cp "$shared/c1/tomato" "$work/co/tomato"; cp VERSION "$work/co/"; cp -R std "$work/co/std"
  r="$("$work/co/tomato" update 2>&1)"; case "$r" in *"is not one (run ./tomato install in a checkout)"*) ok "update refuses to run from a checkout (it would replace its native/ folder)";; *) bad "update refuses to run from a checkout (it would replace its native/ folder)" "$r";; esac
  # an option at the end without its value is a usage error (it once took a word moved to the end as its value: `build f x -o` wrote x)
  check "an option at the end without its value is a usage error" "2 2 2 none" "$(cd "$work" && { $t run echo.tom --color > /dev/null 2>&1; a=$?; $t build echo.tom -o > /dev/null 2>&1; b=$?; $t test --filter > /dev/null 2>&1; c=$?; [ -e x ] && w=made || w=none; echo "$a $b $c $w"; })"
  check "repl: variables, functions, new output only" "7
9
hi" "$(printf 'x = 3\nx + 4\ndef sq(n: int) -> int:\n    return n * n\n\nsq(x)\nprint("hi")\n:quit\n' | $t repl)"
  fi; if step 2; then
  check "repl: std imports resolve (itertools, math)" "True
False" "$(printf 'from math import is_prime\nfrom itertools import progress_bar\nis_prime(97)\nis_prime(91)\n:quit\n' | $t repl 2>&1)"
  check "repl: an import of a missing name says so, with a suggestion and the names there are" "error[E226]: module 'itertools' has no 'progres_bar'
 --> repl:1:6
  |
1 | from itertools import progres_bar
  |      ^^^^^^^^^
  = help: did you mean 'progress_bar'?
  = help: module 'itertools' exports: progress_bar, permutations, combinations, combinations_with_replacement, product, product_repeat, accumulate, chain, pairwise, batched, repeat" "$(printf 'from itertools import progres_bar\n:quit\n' | $t repl 2>&1)"
  check "repl: an import of a missing module suggests one and lists the standard modules" "error[E183]: cannot find the module 'itertoolz'
 --> repl:1:8
  |
1 | import itertoolz
  |        ^^^^^^^^^
  = help: did you mean 'itertools'?
  = help: looked for itertoolz.tom next to the program and in the standard library
  = help: standard modules: $(ls std/*.tom std/builtin/bitarray.tom std/builtin/bytearray.tom | sed 's#.*/##; s#\.tom$##' | sort | paste -sd, - | sed 's/,/, /g')" "$(printf 'import itertoolz\n:quit\n' | $t repl 2>&1)"
  check "repl: an import alone is accepted, and a later line uses it" "ok
2" "$(printf 'import datetime\nfrom itertools import progress_bar\nprint("ok")\nfrom math import isqrt\nisqrt(5)\n:quit\n' | $t repl 2>&1)"
  check "repl: a bare expression is echoed with the built-in print when the session defines print" "42
mine 5
hi" "$(printf 'def print(x: int):\n    _core_print("mine", x)\n\n6 * 7\nprint(5)\n"hi"\n:quit\n' | $t repl 2>&1)"
  check "repl: :load runs a program that has its own @main" "$(cat tests/expected/shapes.main.out)" "$(printf ':load examples/shapes.tom\n:quit\n' | $t repl)"
  check "repl: a block, then a failing line, then a good one" "9
error[E190]: cannot use '+' with int and str
5" "$(printf 'def sq(n: int) -> int:\n    return n * n\n\nsq(3)\nprint(1 + "a")\nsq(2) + 1\n:quit\n' | $t repl 2>&1 | grep -E '^(9|5|error\[)')"
  fi; if step 3; then
  check "repl: a misspelled name says so, with the line and a suggestion" "error[E227]: name 'tets' is not defined
 --> repl:1:1
  |
1 | tets
  | ^^^^
  = help: did you mean 'test'?" "$(printf 'def test(n: int) -> int:\n    return n\n\ntets\n:quit\n' | $t repl 2>&1)"
  check "repl: lists print like Python" "[2, 3, 5]
[3, 4]" "$(printf 'primes = [2, 3, 5]\nprimes\nlist(range(1, 6))[2:4]\n:quit\n' | $t repl 2>&1)"
  check "repl: print(range(100)) shows start, stop and step" "range(0, 100, 1)
range(1, 100, 1)
range(0, 5, 1)" "$(printf 'print(range(100))\nx = range(1, 100)\nx\nrange(5)\n:quit\n' | $t repl 2>&1)"
  fi
}
# D27c: `!tomato_*` (the runtime's private functions) is for std/ only; every other symbol is open
t_foreign_reserved() {
  cli_setup
  mkdir -p "$work/fr/seed/src" "$work/fr/app"
  cd "$work/fr" || return
  printf '!tomato_env_has(name: str) -> int\n\n@main\ndef main():\n    print(!tomato_env_has("HOME"))\n' > decl.tom
  check "foreign: a !tomato_ declaration in the program is rejected" "error[E611]: the function '!tomato_env_has' belongs to the runtime and cannot be used here
  = help: tomato_* functions belong to the runtime and are not part of the language; use the std module that wraps it" "$($t run decl.tom 2>&1 | grep -E 'error|help')"
  printf '@main\ndef main():\n    print(!tomato_getpid())\n' > call.tom
  check "foreign: a !tomato_ call without a declaration is rejected too" "error[E611]: the function '!tomato_getpid' belongs to the runtime and cannot be used here" "$($t run call.tom 2>&1 | head -1)"
  printf '!tomato_str_nbytes(s: str) -> int\nexport def n(s: str) -> int:\n    return !tomato_str_nbytes(s)\n' > utf8.tom
  printf 'import utf8\n\n@main\ndef main():\n    print(utf8.n("a"))\n' > shadow.tom
  check "foreign: a project module named like a std module does not count as std" "error[E611]: the function '!tomato_str_nbytes' belongs to the runtime and cannot be used here" "$($t run shadow.tom 2>&1 | head -1)"
  rm -f utf8.tom
  printf 'import utf8\nimport json\n\n@main\ndef main():\n    print(len(utf8.encode("hé")), json.dumps(json.loads("[1, 2]")))\n' > stdok.tom
  check "foreign: std modules still use !tomato_ (debug)" '3 [1,2]' "$($t run stdok.tom 2>&1)"
  check "foreign: std modules still use !tomato_ (release)" '3 [1,2]' "$($t run --mode release stdok.tom 2>&1)"
  printf '!abs(x: int[length=32]) -> int[length=32]\n!strlen(s: str) -> int\n\n@main\ndef main():\n    print(!abs(-5))\n' > libc.tom
  check "foreign: a libc function is open to programs" "5" "$($t run libc.tom 2>&1)"
  check "foreign: examples/mathlib with its .ll still works" "1.4142135623730951
42
True False
1000000000" "$(cd "$root" && $t run --llvm examples/mathlib.ll examples/mathlib.tom main 2>&1)"
  printf '[seed]\nname = "acme.example/res"\nversion = "0.1.0"\ntomato = "%s"\ndescription = "x"\nlicense = "MIT"\n' "$(cat "$root/VERSION")" > seed/tomato.toml
  printf '!tomato_getpid() -> int\nexport def p() -> int:\n    return 1\n' > seed/src/res.tom
  printf '[project]\nname = "app"\nversion = "0.1.0"\ntomato = "%s"\n\n[seeds]\n"acme.example/res" = { path = "../seed" }\n' "$(cat "$root/VERSION")" > app/tomato.toml
  r="$(cd app && $t seed install --yes 2>&1)"
  case "$r" in *"error[E612]"*"the seed declares !tomato_getpid: tomato_* functions belong to the runtime"*) ok "foreign: a seed declaring !tomato_ is rejected, not offered for consent";; *) bad "foreign: a seed declaring !tomato_ is rejected, not offered for consent" "$r";; esac
}
t_cli_color() {
  part="${1:-1}"; cli_setup
  if step 1; then
  check "tomato run prints a range as range(start, stop, step)" "range(0, 100, 1)
range(1, 100, 1)
range(5, 10, 2)" "$($t run "$work/rangeprint.tom" 2>&1)"
  check "tomato run shows the same error text" "error[E227]: name 'tets' is not defined
 --> $work/typo.tom:3:11" "$($t run "$work/typo.tom" 2>&1 | head -2)"
  check "an uncaught error shows the call trace, innermost first" "error[E01]: division by zero
  at half (line 6)
  at main (line 3)" "$($t run "$work/trace.tom" 2>&1)"
  check "an error the program raises shows where, then the trace" "error: Error: bad (raised on line 3)
  at main (line 3)" "$($t run "$work/raised.tom" 2>&1)"
  fi; if step 2; then
  check "--color=always paints a runtime error and its trace" "^[[1;31merror[E01]:^[[0m ^[[1mdivision by zero^[[0m
^[[2m  at half (line 6)^[[0m
^[[2m  at main (line 3)^[[0m" "$($t run "$work/trace.tom" --color=always 2>&1 | cat -v)"
  check "--color=never keeps the plain words" "error[E01]: division by zero
  at half (line 6)
  at main (line 3)" "$($t run "$work/trace.tom" --color=never 2>&1 | cat -v)"
  check "TOMATO_COLOR=always works like the flag" "^[[1;31merror[E01]:^[[0m ^[[1mdivision by zero^[[0m" "$(TOMATO_COLOR=always $t run "$work/trace.tom" 2>&1 | cat -v | head -1)"
  fi; if step 3; then
  check "without a terminal the color stays off (and NO_COLOR keeps it off)" "error[E01]: division by zero" "$(NO_COLOR=1 $t run "$work/trace.tom" 2>&1 | head -1)"
  check "a bad --color value is refused" "error: --color takes auto, always or never, not 'blue'" "$($t run "$work/trace.tom" --color=blue 2>&1)"
  check "--color=always paints a compile error: label, location, gutter, caret" "^[[1;31merror[E227]:^[[0m ^[[1mname 'tets' is not defined^[[0m
 ^[[1;34m-->^[[0m ^[[36m$work/typo.tom:3:11^[[0m
^[[1;34m  |^[[0m
^[[1;34m3 |^[[0m     print(tets)
^[[1;34m  |^[[0m           ^[[1;31m^^^^^[[0m" "$($t run "$work/typo.tom" --color=always 2>&1 | cat -v)"
  fi
}
t_cli_warnings() {
  part="${1:-1}"; cli_setup
  if step 1; then
  check "a warning is shown, then the program runs" "warning: the variable 'unused' is given a value that is never used
 --> $work/warn.tom:3:5
  |
3 |     unused = 1
  |     ^^^^^^
  = help: remove it, or rename it '_unused' to show that this is intended
2" "$($t run "$work/warn.tom" 2>&1)"
  check "--no-warnings hides warnings" "2" "$($t run "$work/warn.tom" --no-warnings 2>&1)"
  check "a warning is yellow with --color=always" "^[[1;33mwarning:^[[0m ^[[1mthe variable 'unused' is given a value that is never used^[[0m" "$($t run "$work/warn.tom" --color=always 2>&1 | cat -v | head -1)"
  check "compile prints the IR without the warning comments" "0" "$($t compile "$work/warn.tom" 2>/dev/null | grep -c '^;! ')"
  fi; if step 2; then
  check "repl: warnings are not shown" "3" "$(printf 'unused = 1\nprint(3)\n:quit\n' | $t repl 2>&1)"
  check "repl: --color=always paints the label red" "^[[1;31merror[E190]:^[[0m ^[[1mcannot use '+' with int and str^[[0m" "$(printf 'print(1 + "a")\n:quit\n' | $t repl --color=always 2>&1 | cat -v | head -1)"
  check "repl: a runtime error shows no call trace of the generated program" "error[E01]: division by zero" "$(printf 'x = 0\nprint(1 // x)\n:quit\n' | $t repl 2>&1)"
  fi
}
t_cli_repl_2() {
  part="${1:-1}"; cli_setup
  if step 1; then
  check "repl: == is a comparison, = is an assignment" "False
3" "$(printf 'x = 3\nx == 4\nx\n:quit\n' | $t repl)"
  case "$(printf ':help\n:quit\n' | $t repl 2>&1)" in *":reset"*":quit"*) ok "repl: :help lists every command";; *) bad "repl: :help lists every command";; esac
  r="$(printf 'from nosuch_mod import a\n:quit\n' | $t repl 2>&1)"; case "$r" in *"Could not open"*|*"${TMPDIR:-/tmp}/"*|*"/var/folders/"*) bad "repl: a missing module shows no temp path or tool noise" "$r";; *"nosuch_mod"*) ok "repl: a missing module shows no temp path or tool noise";; *) bad "repl: a missing module shows no temp path or tool noise" "$r";; esac
  fi; if step 2; then
  check "repl: += works" "8" "$(printf 'x = 5\nx += 3\nx\n:quit\n' | $t repl)"
  check "repl: input asks once, then the answer is replayed" "Name? Ann
hi Ann
Ann" "$(printf "name = await input('Name? ')\nAnn\nprint('hi', name)\nprint(name)\n:quit\n" | $t repl)"
  check "repl: async functions and start work" "3
6" "$(printf "async def f(x: int) -> int:\n    return x + 1\n\nprint(await f(2))\nt = start f(5)\nprint(await t)\n:quit\n" | $t repl)"
  fi; if step 3; then
  check "repl: input works without the fast path too" "Name? Ann
hi Ann" "$(printf "name = await input('Name? ')\nAnn\nprint('hi', name)\n:quit\n" | TOMATO_JSC=/nonexistent $t repl)"
  check "tomato run reads standard input" "Name? How many? hi Ann 6" "$(printf 'Ann\n3\n' | $t run tests/input/ask_and_status.tom 2>&1 | head -1)"
  check "repl: leave() leaves" "a" "$(printf "print('a')\nleave()\nprint('b')\n" | $t repl)"
  fi
}
t_cli_repl_host() {   # D138a: a repl session is a native program, so it has the real files, environment and processes on every system (on a Mac it was the WebAssembly build: E25, E505, None, E514)
  cli_setup
  hd="$work/replhost"; mkdir -p "$hd"
  check "repl: a file is written and read, and the folder lists it" "hello
True
['x.txt']" "$(printf "f = open('$hd/x.txt', 'w')\nf.write('hello')\nf.close()\nimport os\nprint(os.read_text('$hd/x.txt'))\nprint(os.getenv('HOME') is not None)\nprint(os.listdir('$hd'))\n:quit\n" | HOME="${HOME:-/nonexistent}" $t repl 2>&1)"
  check "repl: the environment is the real one" "from-the-test True" "$(printf "import os\nprint(os.getenv('TOMATO_REPL_HOST_TEST'), os.getpid() > 1)\n:quit\n" | TOMATO_REPL_HOST_TEST=from-the-test $t repl 2>&1)"
  check "repl: sys.run starts a process" "x 0" "$(printf "import sys\nr = sys.run(['echo', 'x'])\nprint(r.stdout.strip(), r.status)\n:quit\n" | $t repl 2>&1)"
  check "repl: the platform is the real one, not the browser's" "True" "$(printf "import sys\nprint(sys.platform() != 'wasi')\n:quit\n" | $t repl 2>&1)"
  # without a usable compiler (a clang that fails) the repl falls back to the WebAssembly build through jsc, and says so once; jsc is macOS's, else
  # a stand-in that runs node (native/jsc-on-node.js), so the fallback is covered where there is no Mac
  fbjsc=/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc
  mkdir -p "$work/noclang"
  if [ ! -x "$fbjsc" ] && command -v node >/dev/null 2>&1; then
    fbjsc="$work/noclang/jsc"; printf '#!/bin/sh\nexec node "%s/native/jsc-on-node.js" "$@"\n' "$root" > "$fbjsc"; chmod +x "$fbjsc"
  fi
  if [ -x "$fbjsc" ]; then
    printf '#!/bin/sh\n[ "$1" = --version ] && { echo "clang version 0 (test)"; exit 0; }\nexit 1\n' > "$work/noclang/clang"; chmod +x "$work/noclang/clang"
    r="$(printf "print(1 + 2)\nimport os\nprint(os.getenv('HOME'))\n:quit\n" | PATH="$work/noclang:$PATH" TOMATO_CACHE_DIR="$work/noclang/cache" TOMATO_JSC="$fbjsc" $t repl 2>&1)"
    case "$r" in "note: no C compiler could be used, so this session runs in the WebAssembly build"*) ok "repl: without a compiler it falls back to WebAssembly and says so";; *) bad "repl: without a compiler it falls back to WebAssembly and says so" "$r";; esac
    case "$r" in *"3"*"None"*) ok "repl: the WebAssembly fallback runs the session";; *) bad "repl: the WebAssembly fallback runs the session" "$r";; esac
  else
    [ -n "$CI" ] && bad "repl: the WebAssembly fallback" "jsc (macOS) or node is required in CI" || echo "skip: neither jsc nor node is available, so the repl's WebAssembly fallback was not tested"
  fi
}
t_cli_repl_redef() {   # a function, class or interface defined again replaces the earlier one (it was E120 "defined twice")
  cli_setup
  P1='class P:\n    x: int\n    @init\n    def make(self, x: int):\n        self.x = x\n\n'
  P2='class P:\n    x: int\n    y: int\n    @init\n    def make(self, x: int, y: int):\n        self.x = x\n        self.y = y\n\n'
  P3='class P:\n    x: int\n    @init\n    def make(self, x: int):\n        self.x = x * 2\n    def get(self) -> int:\n        return self.x\n\n'
  check "repl: a function defined again replaces the earlier one, and shows no output of its own" "1
2
3" "$(printf 'def f() -> int:\n    return 1\n\nprint(f())\ndef f() -> int:\n    return 2\n\nprint(f())\nf() + 1\n:quit\n' | $t repl 2>&1)"
  check "repl: a class defined again: the object an earlier line made is built by the new class, and the old output is not shown again" "5
10" "$(printf "${P1}p = P(5)\nprint(p.x)\n${P3}p.get()\n:quit\n" | $t repl 2>&1)"
  check "repl: a definition that calls a redefined function uses the new one" "4" "$(printf 'def one() -> int:\n    return 1\n\ndef two() -> int:\n    return one()\n\ndef one() -> int:\n    return 4\n\ntwo()\n:quit\n' | $t repl 2>&1)"
  check "repl: a redefinition an earlier line does not fit is refused at that line, with a hint, and the old one stays" "error[E128]: 'P' takes 2 arguments, but 1 given
 --> session:1:5
  |
1 | p = P(5)
  |     ^
hint: the earlier lines of the session run again with the new P, and one of them does not work with it; the earlier definition is kept
5" "$(printf "${P1}p = P(5)\n${P2}p.x\n:quit\n" | $t repl 2>&1)"
  check "repl: a refused redeclaration of a variable keeps the old variable and its value" "error[E324]: the value has type str, but int is expected
 --> repl:1:10
  |
1 | x: int = \"a\"
  |          ^^^
2
@main
def tomato_repl_main():
    x: int = 1
    print(x + 1)" "$(printf 'x: int = 1\nx: int = "a"\nx + 1\n:program\n:quit\n' | $t repl 2>&1)"
  check "repl: a redeclared variable takes the place of the old one, so an earlier line that used it runs with the new value" "1
2
@main
def tomato_repl_main():
    x: int = 2
    print(x)
    print(x)" "$(printf 'x: int = 1\nprint(x)\nx: int = 2\nprint(x)\n:program\n:quit\n' | $t repl 2>&1)"
  check "repl: a variable redeclared with another type, with every earlier line fitting it" "1
2.5
@main
def tomato_repl_main():
    x: float = 2.5
    print(x)
    print(x)" "$(printf 'x: int = 1\nprint(x)\nx: float = 2.5\nx\n:program\n:quit\n' | $t repl 2>&1)"
  check "repl: a redeclaration an earlier line does not fit is refused at that line, with a hint, and the old variable and its value stay" "error[E190]: cannot use '+' with str and int
 --> session:2:7
  |
2 | y = x + 1
  |       ^
hint: the earlier lines of the session run again with the new declaration of x, and one of them does not work with it; the earlier declaration is kept
2" "$(printf 'x: int = 1\ny = x + 1\nx: str = "a"\ny\n:quit\n' | $t repl 2>&1)"
  printf 'x: int = 3\nprint(x + 1)\n' > "$work/v2.tom"
  check "repl: a variable redeclared from one declared after it is put at the end of the session instead" "20" "$(printf 'x: int = 1\ny: int = 2\nx: int = y * 10\nx\n:quit\n' | $t repl 2>&1)"
  check "repl: a piece that redeclares a variable and has statements shows only the output of the statements after it" "1
4" "$(printf 'x: int = 1\nprint(x)\n:load %s\n:quit\n' "$work/v2.tom" | $t repl 2>&1)"
  check "repl: after a refused redefinition :program still has the old definition" "1
def f(n: int) -> int:
    return n
@main
def tomato_repl_main():
    print(f(1))" "$(printf 'def f(n: int) -> int:\n    return n\n\nprint(f(1))\ndef f(n: int, m: int) -> int:\n    return n\n\n:program\n:quit\n' | $t repl 2>/dev/null | sed '/^$/d')"
  check "repl: a function that now fails at run time is refused too" "2
error[E01]: division by zero
hint: the earlier lines of the session run again with the new f, and one of them does not work with it; the earlier definition is kept" "$(printf 'def f(n: int) -> int:\n    return 10 // n\n\nprint(f(5))\ndef f(n: int) -> int:\n    return 10 // (n - 5)\n\n:quit\n' | $t repl 2>&1)"
  printf 'def f() -> int:\n    return 1\n\ndef f() -> int:\n    return 2\n' > "$work/twice.tom"
  check "repl: a name defined twice in one piece is still an error" "error[E120]: 'f' is defined twice in module 'main'" "$(printf ':load %s\n:quit\n' "$work/twice.tom" | $t repl 2>&1 | head -1)"
  printf 'def f() -> int:\n    return 2\n\nprint(f())\n' > "$work/mixed.tom"
  check "repl: a piece with a redefinition and statements shows only its statements" "1
2" "$(printf 'def f() -> int:\n    return 1\n\nprint(f())\n:load %s\n:quit\n' "$work/mixed.tom" | $t repl 2>&1)"
  check "repl: :program holds one definition of a redefined name, and my_f is not f" "def my_f() -> int:
    return 5

def f() -> int:
    return 2" "$(printf 'def my_f() -> int:\n    return 5\n\ndef f() -> int:\n    return 1\n\ndef f() -> int:\n    return 2\n\n:program\n:quit\n' | $t repl 2>&1 | sed -n '1,5p')"
  printf 'def g() -> int:\n    return 1\n' > "$work/g1.tom"; printf 'def g() -> int:\n    return 9\n' > "$work/g2.tom"
  check "repl: :load of a changed file replaces its definitions" "1
9" "$(printf ':load %s\nprint(g())\n:load %s\nprint(g())\n:quit\n' "$work/g1.tom" "$work/g2.tom" | $t repl 2>&1)"
}
t_cli_repl_polish() {   # fourth audit P23 to P26: brackets in piped input, a defined print, :save, an untyped first assignment
  cli_setup
  check "repl: an open bracket goes on to the next line of piped input" "[1, 2, 3]" "$(printf 'a = [1, 2,\n3]\na\n:quit\n' | $t repl 2>&1)"
  check "repl: a bracket inside a text or a comment does not continue the piece" "(
2" "$(printf 'print("(")
print(1 + 1)   # (
:quit
' | $t repl 2>&1)"
  check "repl: defining print shows no earlier output again, and the echo still uses the built-in" "3
hi
7" "$(printf '1 + 2\nprint("hi")\ndef print(s: str):\n    pass\n\n7\n:quit\n' | $t repl 2>&1)"
  check "repl: a refused redefinition shows the echo as it was typed" "1
error[E324]: argument 1 of 'g' (the parameter 's') has type int, but str is expected
 --> session:1:7
  |
1 | print(g(1))
  |       ^
hint: the earlier lines of the session run again with the new g, and one of them does not work with it; the earlier definition is kept" "$(printf 'def g(x: int) -> int:\n    return x\n\ng(1)\ndef g(s: str) -> str:\n    return s\n\n:quit\n' | $t repl 2>&1)"
  check "repl: :program shows the echo of a bare expression as print" "@main
def tomato_repl_main():
    print(1 + 2)" "$(printf '1 + 2\n:program\n:quit\n' | $t repl 2>&1 | sed -n '/^@main/,$p')"
  check "repl: :save into a folder that is not there is a clean error" "error: cannot write $work/nope/x.tom: No such file or directory" "$(printf ':save %s/nope/x.tom\n:quit\n' "$work" | $t repl 2>&1)"
  check "repl: an annotated redeclaration replaces a first assignment made without an annotation" "now str" "$(printf 'x = 4\nx: str = "now str"\nx\n:quit\n' | $t repl 2>&1)"
  check "repl: a use of a class whose definition was refused says why it was refused (fourth audit P22), and a good definition clears that" "error[E324]: the default of field v has type str, but int is expected
 --> repl:1:1
  |
1 | class A:
  | ^^^^^^^^
error[E340]: the function 'A' is not defined
 --> repl:1:1
  |
1 | A(v)
  | ^
hint: the class 'A' was not defined: its definition was refused with error[E324]: the default of field v has type str, but int is expected
error[E128]: 'A' takes 0 arguments, but 1 given
 --> repl:1:1
  |
1 | A(2)
  | ^" "$(printf 'class A:\n    v: int = "x"\n\nv = 3\nA(v)\nclass A:\n    v: int = 1\n\nA(2)\n:quit\n' | $t repl 2>&1)"
}

t_cli_repl_history() {   # the pty session is slow (it compiles after each line): it is its own job, so it does not hold up the others
  cli_setup
  if ! command -v expect >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "repl pty test" "expect is required in CI" || echo "skip: expect is not installed, so the repl pty test did not run"
    return
  fi
  check "repl: the line editor on a pty (recall and edit a block, Ctrl-C, paste, UTF-8, resize, the history file, the fallbacks)" "ok" \
    "$(PATH="$(dirname "$t"):$PATH" expect tests/repl_history.exp 2>&1 | tail -1)"
}
t_progress_streams() { # progress_bar never opens /dev/stderr: plain lines on a pipe, nothing breaks with stderr closed, stdout stays clean
  cli_setup
  cat > "$work/pb.tom" <<'EOT'
from itertools import progress_bar  # allow: unstable
@main
def main():
    for i in progress_bar(range(1, 21), 'p', 10):
        if i % 10 == 0:
            print(i)
EOT
  $t build "$work/pb.tom" -o "$work/pb" > "$work/e" 2>&1 || { bad "progress_bar streams: build" "$(head -5 "$work/e")"; return; }
  check "progress_bar: stdout holds only the program's output (stderr to a file)" "10
20" "$("$work/pb" 2> "$work/err")"
  check "progress_bar: stderr to a pipe gets plain lines, no carriage returns" "p:   5%|#| 1/20
p:  10%|#| 2/20
p:  20%|#| 4/20" "$("$work/pb" 2>&1 > /dev/null | head -3 | sed 's/|[#-]*|/|#|/')"
  check "progress_bar: no carriage return on a pipe" "0" "$("$work/pb" 2>&1 > /dev/null | grep -c "$(printf '\r')")"
  check "progress_bar: the last line is the finished bar" "p: 100%|##########| 20/20" "$(cat "$work/err" | tail -1)"
  "$work/pb" 2>&- > "$work/o"; rc=$?
  check "progress_bar: stderr closed does not fail the program" "0 10 20" "$rc $(tr '\n' ' ' < "$work/o" | sed 's/ $//')"
  if [ -c /dev/full ]; then "$work/pb" 2>/dev/full > "$work/o"; rc=$?   # (macOS has no /dev/full: a descriptor open for reading only fails every write too)
  else exec 3< /dev/null; "$work/pb" 2>&3 > "$work/o"; rc=$?; exec 3<&-; fi
  check "progress_bar: stderr that cannot be written does not fail the program" "0" "$rc"
}
t_progress_break() { # a break (or return) out of `for x in progress_bar(...)` on a terminal ends the bar's line: the next print is on a line of its own
  cli_setup
  if ! command -v expect >/dev/null 2>&1; then ok "progress_bar break on a terminal (skipped: no expect)"; return; fi
  cat > "$work/pbb.tom" <<'EOT'
from itertools import progress_bar  # allow: unstable
def first_big(xs: list[int]) -> int:
    for x in progress_bar(xs, 'r', 10):
        if x > 1:
            return x
    return 0
@main
def main():
    for x in progress_bar([1, 2, 3], 'b', 10):
        if x == 2:
            break
    print('after break')
    print(first_big([1, 2, 3]))
    print('after return')
EOT
  $t build "$work/pbb.tom" -o "$work/pbb" > "$work/e" 2>&1 || { bad "progress_bar break: build" "$(head -5 "$work/e")"; return; }
  lines="$(expect -c 'log_user 0; spawn '"$work/pbb"'; expect eof; puts -nonewline $expect_out(buffer)' 2>&1 | tr -d '\r')"
  check "progress_bar: a break out of the bar ends its line" "after break" "$(printf '%s\n' "$lines" | grep -x 'after break')"
  check "progress_bar: a return out of the bar ends its line" "after return" "$(printf '%s\n' "$lines" | grep -x 'after return')"
}
t_repl_progress() { # tomato repl on a pseudo-terminal shows the bar on the terminal
  cli_setup
  if ! command -v expect >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "repl progress test" "expect is required in CI" || echo "skip: expect is not installed, so the repl progress test did not run"
    return
  fi
  check "repl: a progress bar draws on the terminal and the loop output follows" "ok" "$(PATH="$(dirname "$t"):$PATH" expect tests/repl_progress.exp 2>&1 | tail -1)"
}
spawn_cli t_progress_streams
spawn_cli t_progress_break
t_repl_echo() { # the echo of a bare expression is immune to a session's own print
  cli_setup
  if ! command -v expect >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "repl echo test" "expect is required in CI" || echo "skip: expect is not installed, so the repl echo test did not run"
    return
  fi
  check "repl: a bare expression is echoed with the built-in print on a terminal even when the session defines print" "ok" "$(PATH="$(dirname "$t"):$PATH" expect tests/repl_echo.exp 2>&1 | tail -1)"
}
spawn_cli t_repl_echo
spawn_cli t_repl_progress
t_repl_interrupt() { # Ctrl-C stops the piece that is running, not the session (fourth audit 25)
  cli_setup
  if ! command -v expect >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "repl interrupt test" "expect is required in CI" || echo "skip: expect is not installed, so the repl interrupt test did not run"
    return
  fi
  check "repl: Ctrl-C stops the running piece and the session goes on" "ok" "$(PATH="$(dirname "$t"):$PATH" expect tests/repl_interrupt.exp 2>&1 | tail -1)"
}
spawn_cli t_repl_interrupt
t_repl_signals() { # TERM and HUP end the repl in every state and leave nothing behind; the terminal closing while a piece runs does too (fifth audit 4)
  cli_setup
  if ! command -v expect >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "repl signals test" "expect is required in CI" || echo "skip: expect is not installed, so the repl signals test did not run"
    return
  fi
  check "repl: TERM and HUP end the session at the prompt and while a piece runs, a closed terminal does too, and nothing is left" "ok" "$(PATH="$(dirname "$t"):$PATH" expect tests/repl_signals.exp 2>&1 | tail -1)"
}
spawn_cli t_repl_signals
t_lineedit_logic() { # std/lineedit.tom without a terminal (Buffer, History, layout, frames, whole sessions on a FakeTerminal), debug and release
  cli_setup
  for mode in debug release; do
    r="$($t run --mode $mode tests/lineedit_logic.tom test 2>&1 | tail -1)"
    case "$r" in *" passed, 0 failed, 0 skipped") ok "lineedit: the @test functions pass ($mode mode): $r";; *) bad "lineedit: the @test functions pass ($mode mode)" "$($t run --mode $mode tests/lineedit_logic.tom test 2>&1 | grep -v '^ok ' | head -12)";; esac
  done
}
t_todo_shell_logic() { # the worked example examples/todo_shell.tom: its commands, its Completer and whole shell sessions on a FakeTerminal, debug and release (the files are copied together: the test imports the example from beside it)
  cli_setup
  cp examples/todo_shell.tom tests/todo_shell_logic.tom "$work/"
  for mode in debug release; do
    r="$($t run --mode $mode "$work/todo_shell_logic.tom" test 2>&1 | tail -1)"
    case "$r" in *" passed, 0 failed, 0 skipped") ok "todo_shell example: the @test functions pass ($mode mode): $r";; *) bad "todo_shell example: the @test functions pass ($mode mode)" "$($t run --mode $mode "$work/todo_shell_logic.tom" test 2>&1 | grep -v '^ok ' | head -12)";; esac
  done
  check "todo_shell example: piped input runs the commands" "todo shell: add, done, undo, rm, list, clear, help, quit
added 1: milk
  1 [ ] milk
1 is done: milk
bye" "$(printf 'add milk\nlist\ndone 1\nquit\nadd never\n' | $t run examples/todo_shell.tom 2>&1)"
}
t_todo_shell_pty() { # the worked example run with `tomato run` on a pty: Tab, the list of candidates, history, paste, Ctrl-D, and the terminal's settings the same afterwards
  cli_setup
  if ! command -v expect >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "todo_shell pty test" "expect is required in CI" || echo "skip: expect is not installed, so the todo_shell pty test did not run"
    return
  fi
  check "todo_shell example: completion, history and paste on a pty" "ok" "$(PATH="$(dirname "$t"):$PATH" expect tests/todo_shell_pty.exp 2>&1 | tail -1)"
}
t_std_sheets() { # every name that std/terminal.tom and std/lineedit.tom export is in its API sheet (docs/terminal-api.md, docs/lineedit-api.md)
  for m in terminal lineedit; do
    missing=""
    for n in $(grep -E '^export (def|class|interface|const) ' "std/$m.tom" | sed -E 's/^export (def|class|interface|const) ([A-Za-z_0-9]+).*/\2/'); do
      grep -qw -- "$n" "docs/$m-api.md" || missing="$missing $n"
    done
    [ -z "$missing" ] && ok "docs/$m-api.md names everything std/$m.tom exports" || bad "docs/$m-api.md names everything std/$m.tom exports" "missing from the sheet:$missing"
  done
}
t_lexer_spans() { # lex_spans in compiler/src/lexer.tom: never raises, covers the text, agrees with lex over every .tom file and every prefix of some lines (the files are copied together, the repository is the current folder)
  cli_setup
  cp compiler/src/lexer.tom tests/lexer_spans.tom "$work/"
  r="$($t run "$work/lexer_spans.tom" test 2>&1 | tail -1)"
  case "$r" in *" passed, 0 failed, 0 skipped") ok "lexer: lex_spans is tolerant and agrees with lex: $r";; *) bad "lexer: lex_spans is tolerant and agrees with lex" "$($t run "$work/lexer_spans.tom" test 2>&1 | grep -v '^ok ' | head -12)";; esac
}
t_repledit_logic() { # the repl's rules in compiler/src/repledit.tom (it imports the lexer beside it, so the files are copied together, as the installer does)
  cli_setup
  cp compiler/src/repledit.tom compiler/src/lexer.tom compiler/src/hltomato.tom tests/repledit_logic.tom "$work/"
  r="$($t run "$work/repledit_logic.tom" test 2>&1 | tail -1)"
  case "$r" in *" passed, 0 failed, 0 skipped") ok "repl editor: the validator, the indenter and the history rules: $r";; *) bad "repl editor: the validator, the indenter and the history rules" "$($t run "$work/repledit_logic.tom" test 2>&1 | grep -v '^ok ' | head -12)";; esac
  cp tests/hltomato_logic.tom "$work/"
  r="$($t run "$work/hltomato_logic.tom" test 2>&1 | tail -1)"
  case "$r" in *" passed, 0 failed, 0 skipped") ok "repl editor: the highlighter and the palette: $r";; *) bad "repl editor: the highlighter and the palette" "$($t run "$work/hltomato_logic.tom" test 2>&1 | grep -v '^ok ' | head -12)";; esac
  # standard input that is not a terminal never uses the editor, even when one is named (this one would fail)
  printf '#!/bin/sh\necho used >&2; exit 1\n' > "$work/bad-edit"; chmod +x "$work/bad-edit"
  check "repl: piped input does not use the line editor" "3" "$(printf 'print(3)\n:quit\n' | TOMATO_REPL_EDIT="$work/bad-edit" $t repl 2>&1)"
}
# tomato update: a fake release, checksum failures and non-official URLs. It changes the installed command, so it has one of its own.
t_cli_update() {
  # The installed command this test starts from is the program and a VERSION, laid out as tomato install lays them out (a link in bin/
  # to native/bin/tomato): `tomato update` needs nothing else of the install it replaces. The release archive holds the program built
  # above as prebuilt/OS-ARCH/tomato, which the update installs as it is (what is made of the IR instead: t_update_swap).
  await_c1
  home="$work/home"; export TOMATO_HOME="$home" TOMATO_BIN="$home/bin"; t="$home/bin/tomato"
  mkdir -p "$home/native/bin" "$home/bin"; cp "$shared/c1/tomato" "$home/native/bin/tomato"
  cp VERSION "$home/native/VERSION"; ln -s "$home/native/bin/tomato" "$t"
  fake="$work/fake"; mkdir -p "$fake"; cp VERSION "$fake/VERSION.old"
  tool_bin build || { bad "update installs a verified release" "dev/build.tom did not build: $(tail -3 "$shared/tools/build.log")"; return 1; }
  TOMATO_RELEASE_PREBUILT="$(plat)=$shared/c1/tomato" TOMATO_RELEASE_OUT="$fake/out" "$shared/tools/build" "file://$fake/t.tar.gz" > /dev/null && cp "$fake"/out/tomato-*.tar.gz "$fake/t.tar.gz"
  want="$(sha256 "$fake/t.tar.gz" | cut -d' ' -f1)"
  # the archive ships the bootstrap IR (a machine with no program for it builds one from it with one clang command) and nothing else of the
  # bootstrap folder: the split build is `tomato build --jobs` now (no awk, no script)
  mkdir -p "$fake/unpacked" && tar -xzf "$fake/t.tar.gz" -C "$fake/unpacked" && b="$(echo "$fake"/unpacked/tomato-*/compiler/bootstrap)" \
    && cmp -s "$b/tomato.ll" compiler/bootstrap/tomato.ll && [ "$(ls "$b")" = tomato.ll ] \
    && ok "the release archive ships the bootstrap IR" || bad "the release archive ships the bootstrap IR"
  # the file that a 0.51 shell command's update runs from the archive (install-native.sh, written by dev/build.tom) starts the archive's program with `install`
  hop="$(echo "$fake"/unpacked/tomato-*)"
  r="$(TOMATO_HOME="$work/hop" TOMATO_BIN="$work/hop/bin" sh "$hop/install-native.sh" 2>&1)"; rc=$?
  check "the archive's install-native.sh (for a 0.51 shell update) installs the program of the archive" "0 Tomato v$(cat VERSION) (compiler written in Tomato)" "$rc $("$work/hop/bin/tomato" version 2>&1)"
  echo 0.0 > "$home/native/VERSION"
  printf '{"version":"%s","url":"file://%s/t.tar.gz","sha256":"%s"}' "$(cat VERSION)" "$fake" "$want" > "$fake/ok.json"
  printf '{"version":"%s","url":"file://%s/t.tar.gz"}' "$(cat VERSION)" "$fake" > "$fake/nosum.json"
  printf '{"version":"%s","url":"file://%s/t.tar.gz","sha256":"%s"}' "$(cat VERSION)" "$fake" "0000000000000000000000000000000000000000000000000000000000000000" > "$fake/badsum.json"
  r="$(TOMATO_UPDATE_URL=file://$fake/nosum.json TOMATO_UPDATE_ALLOW_ANY_URL=1 $t update 2>&1)"; case "$r" in *"no valid sha256"*) ok "update refuses a manifest without a checksum";; *) bad "update refuses a manifest without a checksum" "$r";; esac
  r="$(TOMATO_UPDATE_URL=file://$fake/badsum.json TOMATO_UPDATE_ALLOW_ANY_URL=1 $t update 2>&1)"; case "$r" in *"does not match its checksum"*) ok "update refuses a wrong checksum";; *) bad "update refuses a wrong checksum" "$r";; esac
  r="$(TOMATO_UPDATE_URL=file://$fake/ok.json TOMATO_UPDATE_ALLOW_FILE=1 $t update 2>&1)"; case "$r" in *"not an official release URL"*) ok "update refuses a non-official URL";; *) bad "update refuses a non-official URL" "$r";; esac
  TOMATO_UPDATE_URL=file://$fake/ok.json TOMATO_UPDATE_ALLOW_ANY_URL=1 $t update > /dev/null 2>&1
  r="$(TOMATO_UPDATE_URL=file:///nonexistent.json TOMATO_UPDATE_FALLBACK=file://$fake/ok.json TOMATO_UPDATE_ALLOW_ANY_URL=1 $t update 2>&1)"; case "$r" in *"is the latest"*|*"installed"*|*"updating"*) ok "update falls back to the release manifest";; *) bad "update falls back to the release manifest" "$r";; esac
  r="$(TOMATO_UPDATE_URL=file://$fake/ok.json TOMATO_UPDATE_FALLBACK=file://$fake/ok.json $t update 2>&1)"; case "$r" in *"cannot read"*) ok "update refuses non-https sources";; *) bad "update refuses non-https sources" "$r";; esac
  check "update installs a verified release" "Tomato v$(cat VERSION) (compiler written in Tomato)" "$($t version)"
  printf '{"version":"0.0.1","url":"file://%s/t.tar.gz","sha256":"%s"}' "$fake" "$want" > "$fake/old.json"
  r="$(TOMATO_UPDATE_URL=file://$fake/old.json TOMATO_UPDATE_ALLOW_ANY_URL=1 $t update 2>&1)"; case "$r" in *"is the latest"*) ok "update never downgrades";; *) bad "update never downgrades" "$r";; esac
  manifest_sum="$(sed -n 's/.*"sha256" *: *"\([^"]*\)".*/\1/p' "$fake/out/latest.json")"
  check "release manifest names its own archive's checksum" "$(sha256 "$fake/out/tomato-$(cat VERSION).tar.gz" | cut -d' ' -f1)" "$manifest_sum"
}
t_cli_update_versions() { # tomato update: SemVer order (old 0.NN numbers too), the pre-release channel and the gate for a new minor version
  await_c1; h="$work/h"; mkdir -p "$h/bin"; cp "$shared/c1/tomato" "$h/bin/tomato"
  upd() { # HAVE STABLE PRE [FLAGS]: what update does: same, minor (stops at the gate) or the version it starts to install
    echo "$1" > "$h/VERSION"; sum="$(printf '%064d' 0)"
    printf '{"version":"%s","url":"file:///nonexistent_dir_for_tomato/t.tar.gz","sha256":"%s"}' "$2" "$sum" > "$work/m.json"
    if [ -n "$3" ]; then printf '{"version":"%s","url":"file:///nonexistent_dir_for_tomato/p.tar.gz","sha256":"%s"}' "$3" "$sum" > "$work/p.json"; else rm -f "$work/p.json"; fi
    have="$1"; shift 3
    r="$(TOMATO_UPDATE_URL="file://$work/m.json" TOMATO_UPDATE_PRE_URL="file://$work/p.json" TOMATO_UPDATE_ALLOW_ANY_URL=1 "$h/bin/tomato" update "$@" 2>&1)"
    case "$r" in *"is the latest"*) echo same ;; *"update --minor"*) echo minor ;; *"updating v$have -> v"*) echo "$r" | sed -n 's/.*-> v//p' | head -1 ;; *) echo "? $r" ;; esac
  }
  got=""; for pair in 0.51:1.0.0 0.9:0.51 1.0.9:1.0.10 1.0.0:1.0.0 1.0.0:0.52 1.0.10:1.0.9 2.0.0:1.99.99 1.0.0:1.0 1.0.0-rc.1:1.0.0 1.0.0:1.0.0-rc.1; do
    got="$got $(upd "${pair%%:*}" "${pair#*:}" "")"; done
  check "update orders versions by number, part by part, a pre-release below its release" " 1.0.0 0.51 1.0.10 same same same same same 1.0.0 same" "$got"
  check "update: a new minor or major version needs --minor; patches install at once" "minor minor 1.1.0 2.0.0 1.0.3" "$(upd 1.0.2 1.1.0 "") $(upd 1.4.0 2.0.0 "") $(upd 1.0.2 1.1.0 "" --minor) $(upd 1.9.0 2.0.0 "" --minor) $(upd 1.0.2 1.0.3 "")"
  check "update: a stable install gets a pre-release only with --pre" "1.0.1 1.0.1-rc.1 1.0.1" "$(upd 1.0.0 1.0.1 1.0.2-rc.1) $(upd 1.0.0 1.0.0 1.0.1-rc.1 --pre) $(upd 1.0.0 1.0.1 1.0.1-rc.1 --pre)"
  r="$(upd 1.0.0 1.0.0 1.1.0-rc.1 --pre) $(TOMATO_UPDATE_URL="file://$work/m.json" TOMATO_UPDATE_PRE_URL="file://$work/p.json" TOMATO_UPDATE_ALLOW_ANY_URL=1 "$h/bin/tomato" update --pre 2>&1 | grep -c 'tomato update --minor --pre$') $(upd 1.0.0 1.0.0 1.1.0-rc.1 --pre --minor)"
  check "update: the gate's hint for a new minor pre-release keeps --pre, and that command installs it" "minor 1 1.1.0-rc.1" "$r"
  check "update: a pre-release install gets a later pre-release or the release" "1.0.0-rc.10 1.0.0 same 1.0.0-beta" "$(upd 1.0.0-rc.2 0.51 1.0.0-rc.10) $(upd 1.0.0-rc.10 1.0.0 1.0.0-rc.10) $(upd 1.0.0-rc.1 0.51 1.0.0-beta.9) $(upd 1.0.0-alpha.1 0.51 1.0.0-beta)"
}
# The install is replaced as a whole and nothing is left behind when a command is stopped. These tests run the real `tomato install` and
# `tomato update` and `tomato run`, with stand-ins on the PATH for clang (and, for the download, a local server that never answers, and for
# the release's program, a script that stops): a stand-in hangs at the phase a test names, the test sends it Ctrl-C (SIGINT to the whole
# session, as a terminal does, to a command that was not started in the background), SIGTERM or SIGHUP, and checks the old install and the
# folders afterwards. The test options of the install itself (TOMATO_INSTALL_TEST) make the swap use two renames, as a file system that
# cannot exchange needs, and make the second of them fail.
atomic_setup() { # sets $th (a TOMATO_HOME with an old install), $shim and $tmpd
  th="$work/h"; shim="$work/shim"; tmpd="$work/tmp"; rm -rf "$th" "$tmpd"; mkdir -p "$th/native/bin" "$th/native/std" "$work/b" "$tmpd" "$shim"
  echo OLD > "$th/native/VERSION"; echo old > "$th/native/std/old.tom"; echo old > "$th/native/bin/tomatoc"
  [ -f "$shim/clang" ] && return 0
  cat > "$shim/clang" <<'SH'
#!/bin/sh
# stand-in clang: writes an empty object or a small program to the -o file; stops (after saving its pid) when an argument list matches $FAKE_HANG
out=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && out="$a"; prev="$a"; done
[ -n "$out" ] || exit 0
case "$*" in *${FAKE_HANG:-@no-such-phase@}*) echo "$$" > "$FAKE_MARK"; exec sleep 60 ;; esac
case "$*" in *" -c "*) echo object > "$out" ;; *) printf '%s\n' "#!/bin/sh" "${FAKE_PROGRAM:-echo program}" > "$out"; chmod +x "$out" ;; esac
SH
  chmod +x "$shim/clang"
}
sig_run() { # SIGNAL COMMAND...: runs it in a session of its own, sends the signal once it has stopped at the stand-in, sets $sig_rc and $sig_pid
  s="$1"; shift; rm -f "$work/mark"
  perl -e 'use POSIX; setsid(); $SIG{INT} = "DEFAULT"; $SIG{HUP} = "DEFAULT"; exec @ARGV' -- "$@" > "$work/sig.out" 2>&1 & sp=$!
  i=0; until [ -s "$work/mark" ]; do nap; i=$((i + 1)); [ "$i" -gt 400 ] && break; done
  kill -s "$s" -- "-$sp" 2>/dev/null
  wait "$sp"; sig_rc=$?; sig_pid="$(cat "$work/mark" 2>/dev/null)"
  i=0; while [ -n "$sig_pid" ] && kill -0 "$sig_pid" 2>/dev/null && [ "$i" -lt 100 ]; do nap; i=$((i + 1)); done
  if [ -n "$sig_pid" ] && kill -0 "$sig_pid" 2>/dev/null; then sig_gone=no; kill "$sig_pid" 2>/dev/null; else sig_gone=yes; fi
}
t_atomic_install() {
  command -v perl >/dev/null 2>&1 || { ok "atomic install: skipped (no perl)"; return 0; }
  real_path="$PATH"; atomic_setup; await_c1; pkg="$work/pkg"; package_of "$pkg"
  export FAKE_REAL_PATH="$real_path" PATH="$shim:$real_path" FAKE_MARK="$work/mark" TOMATO_HOME="$th" TOMATO_BIN="$work/b" TMPDIR="$tmpd" TOMATO_CACHE_DIR="$work/cache" FAKE_PROGRAM='echo "hello from the new tomato"'
  # stopped while the new program's doctor compiles a C file, and while the new program links a program (its smoke test): the old install is untouched,
  # nothing is left, nothing runs on
  for phase in "-o plain" "-Wno-override-module"; do
    for sg in INT TERM HUP; do
      atomic_setup; FAKE_HANG="$phase"; export FAKE_HANG; sig_run "$sg" "$pkg/tomato" install; unset FAKE_HANG
      case "$sg" in INT) want=130 ;; TERM) want=143 ;; HUP) want=129 ;; esac
      left="$(ls -A "$th" | tr '\n' ' ')"
      check "install stopped by $sg at [$phase]: status $want, the old install intact, nothing left behind, the compile stopped" "$want OLD old native  yes $(ls -A "$tmpd" | wc -l | tr -d ' ')" \
        "$sig_rc $(cat "$th/native/VERSION") $(cat "$th/native/std/old.tom") $left $sig_gone $(ls -A "$tmpd" | wc -l | tr -d ' ')"
    done
  done
  # an install that completes replaces everything (no file of the old one stays), keeps the old one as previous and leaves no folder of its
  # own, with a one-step exchange and with the two renames of a file system that has none
  for variant in exchange rename; do
    atomic_setup; [ $variant = rename ] && export TOMATO_INSTALL_TEST=no-exchange
    "$pkg/tomato" install > "$work/inst.out" 2>&1; rc=$?; unset TOMATO_INSTALL_TEST
    check "install replaces the old one as a whole ($variant swap)" "0 $(cat VERSION) no 2 OLD" "$rc $(cat "$th/native/VERSION") $([ -e "$th/native/std/old.tom" ] && echo yes || echo no) $(ls -A "$th" | wc -l | tr -d ' ') $(cat "$th/previous/VERSION")"
    check "install: the new compiler and scripts are in place ($variant swap)" "yes yes" "$([ -x "$th/native/bin/tomatoc" ] && [ "$(cat "$th/native/bin/tomatoc" | head -c 4)" != "old" ] && echo yes) $([ -x "$th/native/bin/tomato" ] && [ ! -e "$th/native/std" ] && [ ! -e "$th/native/runtime" ] && echo yes)"
  done
  # the second rename of the fallback swap fails: the old install is put back, and the failure is reported
  atomic_setup; TOMATO_INSTALL_TEST=no-exchange,fail-rename "$pkg/tomato" install > "$work/inst.out" 2>&1; rc=$?
  check "install: a failed swap puts the old install back" "1 OLD native yes" "$rc $(cat "$th/native/VERSION") $(ls -A "$th" | tr '\n' ' ' | sed 's/ $//') $(grep -q 'old one is kept' "$work/inst.out" && echo yes)"
  # leftovers of a dead installer (SIGKILL): removed by the next install, and an old install moved aside but never replaced comes back first
  atomic_setup; mkdir "$th/.native.new.99999991"; mv "$th/native" "$th/.native.old.99999992"
  "$pkg/tomato" install > "$work/inst.out" 2>&1; rc=$?
  check "install clears the leftovers of an installer that was killed" "0 $(cat VERSION) native previous" "$rc $(cat "$th/native/VERSION") $(ls -A "$th" | tr '\n' ' ' | sed 's/ $//')"
  # a first install (nothing to swap, so nothing to keep)
  rm -rf "$th"; "$pkg/tomato" install > "$work/inst.out" 2>&1; rc=$?
  check "install: a first install works" "0 $(cat VERSION) native" "$rc $(cat "$th/native/VERSION") $(ls -A "$th" | tr '\n' ' ' | sed 's/ $//')"
  # a full disk: writes that fail (a file size limit with the signal for it ignored: the write gets the error) leave the old install alone
  atomic_setup
  ( trap '' XFSZ; ulimit -f 2048; "$pkg/tomato" install > "$work/inst.out" 2>&1 ); rc=$?
  check "install: a full disk leaves the old install as it was and says so" "1 OLD native yes" "$rc $(cat "$th/native/VERSION") $(ls -A "$th" | tr '\n' ' ' | sed 's/ $//') $(grep -q 'cannot write the new install' "$work/inst.out" && echo yes)"
  # a folder that cannot be written: the install is replaced as a whole, so it says that it needs to be
  if [ "$(id -u)" != 0 ]; then
    atomic_setup; chmod 555 "$th"; "$pkg/tomato" install > "$work/inst.out" 2>&1; rc=$?; chmod 755 "$th"
    check "install: a folder that cannot be written is refused, the old install is as it was" "1 OLD yes" "$rc $(cat "$th/native/VERSION") $(grep -q 'the folder needs to be writable' "$work/inst.out" && echo yes)"
    # the link folder is read-only (a package install keeps /usr/local/bin root-owned) and the link already goes to this install: nothing to write there
    atomic_setup; "$pkg/tomato" install > /dev/null 2>&1; chmod 555 "$work/b"; "$pkg/tomato" install > "$work/inst.out" 2>&1; rc=$?; chmod 755 "$work/b"
    check "install: a reinstall works with a read-only link folder when the link is right" "0" "$rc"
  fi
  # a `tomato` that is not ours is kept as tomato.old, and the link takes its place
  atomic_setup; rm -f "$work/b/tomato" "$work/b/tomato.old"; echo foreign > "$work/b/tomato"
  "$pkg/tomato" install > "$work/inst.out" 2>&1; rc=$?
  check "install: an existing tomato that is not a link is kept as tomato.old" "0 foreign yes" "$rc $(cat "$work/b/tomato.old") $([ -L "$work/b/tomato" ] && echo yes)"
}
t_atomic_update() { # tomato update and tomato run, stopped at each phase: their temporary folders go, and what they started stops
  command -v perl >/dev/null 2>&1 || { ok "atomic update: skipped (no perl)"; return 0; }
  real_path="$PATH"; atomic_setup; uh="$work/u"; rh="$work/r"; arc="$work/arc"; pl="$(plat)"
  export FAKE_REAL_PATH="$real_path" PATH="$shim:$real_path" FAKE_MARK="$work/mark" TMPDIR="$tmpd" TOMATO_CACHE_DIR="$work/cache"
  # an installed command (the link in bin/ goes to native/bin/tomato) and a release archive whose program stops at once
  await_c1; mkdir -p "$uh/native/bin" "$uh/bin" "$arc/tomato-1.0.1/prebuilt/$pl" "$arc/tomato-1.0.1/std" "$arc/tomato-1.0.1/compiler"; cp "$shared/c1/tomato" "$uh/native/bin/tomato"
  echo 1.0.0 > "$uh/native/VERSION"; ln -s "$uh/native/bin/tomato" "$uh/bin/tomato"; echo 1.0.1 > "$arc/tomato-1.0.1/VERSION"
  printf '#!/bin/sh\necho "$$" > "$FAKE_MARK"\nexec sleep 60\n' > "$arc/tomato-1.0.1/prebuilt/$pl/tomato"; chmod +x "$arc/tomato-1.0.1/prebuilt/$pl/tomato"
  tar -czf "$arc/t.tar.gz" -C "$arc" tomato-1.0.1
  sum="$(sha256 "$arc/t.tar.gz" | cut -d' ' -f1)"
  printf '{"version":"1.0.1","url":"file://%s/t.tar.gz","sha256":"%s"}' "$arc" "$sum" > "$arc/m.json"
  export TOMATO_UPDATE_URL="file://$arc/m.json" TOMATO_UPDATE_ALLOW_ANY_URL=1 TOMATO_HOME="$uh" TOMATO_BIN="$uh/bin"
  for phase in download installer; do
    for sg in INT TERM HUP; do
      rm -rf "$tmpd"; mkdir "$tmpd"; srv=""
      if [ $phase = download ]; then
        # a server that takes the connection and never answers: the download hangs there
        rm -f "$work/port"
        perl -e 'use IO::Socket::INET; $s = IO::Socket::INET->new(Listen => 5, LocalAddr => "127.0.0.1", LocalPort => 0) or exit 1; open P, ">", $ARGV[0]; print P $s->sockport, "\n"; close P; $c = $s->accept; open M, ">", $ARGV[1]; print M "$$\n"; close M; sleep 60' "$work/port" "$work/mark" & srv=$!
        i=0; until [ -s "$work/port" ]; do nap; i=$((i + 1)); [ "$i" -gt 400 ] && break; done
        printf '{"version":"1.0.1","url":"http://127.0.0.1:%s/t.tar.gz","sha256":"%s"}' "$(cat "$work/port")" "$sum" > "$arc/m_dl.json"
        TOMATO_UPDATE_URL="file://$arc/m_dl.json" sig_run "$sg" "$uh/bin/tomato" update
        kill "$srv" 2>/dev/null; wait "$srv" 2>/dev/null; sig_gone=yes     # (the server is the test's; what must stop is the update)
      else
        sig_run "$sg" "$uh/bin/tomato" update
      fi
      case "$sg" in INT) want=130 ;; TERM) want=143 ;; HUP) want=129 ;; esac
      check "update stopped by $sg during the $phase: status $want, no temporary folder left, the download or installer stopped, the install untouched" "$want  yes 1.0.0 native" "$sig_rc $(ls -A "$tmpd" | tr '\n' ' ') $sig_gone $(cat "$uh/native/VERSION") $(ls -A "$uh" | grep -v '^bin$' | tr '\n' ' ' | sed 's/ $//')"
    done
  done
  # tomato run: the link stopped, and the program stopped (^C reaches it too: its own exit status, 7 here, is the answer). The program
  # compiles in the command's own process, so what is stopped is the stand-in clang's link (the only call with -Wno-override-module)
  mkdir -p "$rh/bin" "$rh/runtime"; cp "$shared/c1/tomato" "$rh/bin/tomato"; cp -R std "$rh/std"; echo 1.0.0 > "$rh/VERSION"; echo "// runtime" > "$rh/runtime/tomato_rt.c"
  printf '@main\ndef main():\n    pass\n' > "$work/p.tom"
  for sg in INT TERM HUP; do
    rm -rf "$tmpd"; mkdir "$tmpd"; FAKE_HANG="-Wno-override-module"; export FAKE_HANG
    sig_run "$sg" "$rh/bin/tomato" run "$work/p.tom"; unset FAKE_HANG
    case "$sg" in INT) want=130 ;; TERM) want=143 ;; HUP) want=129 ;; esac
    check "run stopped by $sg during the link: status $want, no temporary folder left, the linker stopped" "$want  yes" "$sig_rc $(ls -A "$tmpd" | tr '\n' ' ') $sig_gone"
  done
  FAKE_PROGRAM='trap "exit 7" INT; echo "$$" > "$FAKE_MARK"; sleep 60 & p=$!; trap "kill $p; exit 7" INT; wait'; export FAKE_PROGRAM
  for sg in INT TERM; do
    rm -rf "$tmpd"; mkdir "$tmpd"; sig_run "$sg" "$rh/bin/tomato" run "$work/p.tom"
    case "$sg" in INT) want=7 ;; TERM) want=143 ;; esac
    check "run: $sg while the program runs: status $want, the program stopped, no temporary folder left" "$want  yes" "$sig_rc $(ls -A "$tmpd" | tr '\n' ' ') $sig_gone"
  done
}
# The update with the real compiler, clang and archive: an install is replaced while a program that `tomato run` started is still going and
# while other runs start and finish; the install it replaced is kept as previous and `update --rollback` goes back to it (and forward again),
# the documented mv does the same from a program that no longer starts, and a new program that does not start is never installed.
t_update_swap() {
  await_c1
  home="$work/home"; export TOMATO_HOME="$home" TOMATO_BIN="$home/bin"; t="$home/bin/tomato"
  mkdir -p "$home/native/bin" "$home/bin"; cp "$shared/c1/tomato" "$home/native/bin/tomato"
  echo 0.0 > "$home/native/VERSION"; ln -s "$home/native/bin/tomato" "$t"
  fake="$work/fake"; mkdir -p "$fake"
  tool_bin build || { bad "update swaps the install" "dev/build.tom did not build: $(tail -3 "$shared/tools/build.log")"; return 1; }
  TOMATO_RELEASE_PREBUILT="$(plat)=$shared/c1/tomato" TOMATO_RELEASE_OUT="$fake/out" "$shared/tools/build" "file://$fake/t.tar.gz" > /dev/null && cp "$fake"/out/tomato-*.tar.gz "$fake/t.tar.gz"
  want="$(sha256 "$fake/t.tar.gz" | cut -d' ' -f1)"
  printf '{"version":"%s","url":"file://%s/t.tar.gz","sha256":"%s"}' "$(cat VERSION)" "$fake" "$want" > "$fake/ok.json"
  export TOMATO_UPDATE_URL="file://$fake/ok.json" TOMATO_UPDATE_ALLOW_ANY_URL=1
  printf 'import sys\n\n@main\nasync def main():\n    print("started")\n    sys.flush()\n    await sleep(4)\n    print("finished")\n' > "$work/long.tom"
  printf '@main\ndef main():\n    print("hello")\n' > "$work/hello.tom"
  # a run in flight, and runs that start and end meanwhile
  ( $t run "$work/long.tom" > "$work/long.out" 2>&1; echo $? > "$work/long.rc" ) &
  i=0; until grep -q started "$work/long.out" 2>/dev/null; do nap; i=$((i + 1)); [ "$i" -gt 1200 ] && break; done
  ( n=0; while [ ! -f "$work/stop" ]; do n=$((n + 1)); r="$($t run "$work/hello.tom" 2>&1)"; [ "$r" = hello ] || echo "run $n: $r" >> "$work/loop.bad"; echo x >> "$work/loop.n"; done ) &
  loop=$!
  $t update > "$work/upd.out" 2>&1; urc=$?
  : > "$work/stop"; wait "$loop"
  i=0; until [ -f "$work/long.rc" ]; do nap; i=$((i + 1)); [ "$i" -gt 1200 ] && break; done
  check "update while a run is in flight and others start: the update works" "0 $(cat VERSION) 0.0" "$urc $(cat "$home/native/VERSION") $(cat "$home/previous/VERSION")"
  check "update: the program that was running goes on and ends well" "0 started finished" "$(cat "$work/long.rc") $(tr '\n' ' ' < "$work/long.out" | sed 's/ $//')"
  check "update: no run that started meanwhile failed (a run sees the whole old install or the whole new one)" "no" "$([ -s "$work/loop.bad" ] && cat "$work/loop.bad" | head -3 || echo no)"
  [ -s "$work/loop.n" ] && ok "update: runs went on while it ran ($(wc -l < "$work/loop.n" | tr -d ' ') of them)" || bad "update: runs went on while it ran" "none finished"
  check "update: no leftover folder, the old install is previous" "bin native previous" "$(ls -A "$home" | tr '\n' ' ' | sed 's/ $//')"
  # back to the install that was replaced, and forward again
  r="$($t update --rollback 2>&1)"; rc=$?
  check "update --rollback goes back to the previous install" "0 0.0 $(cat VERSION)" "$rc $(cat "$home/native/VERSION") $(cat "$home/previous/VERSION")"
  case "$r" in "rolled back to v0.0 (from v$(cat VERSION))"*) ok "update --rollback says what it did" ;; *) bad "update --rollback says what it did" "$r" ;; esac
  $t update --rollback > /dev/null 2>&1; check "a second --rollback goes forward again" "$(cat VERSION) 0.0" "$(cat "$home/native/VERSION") $(cat "$home/previous/VERSION")"
  # from a program that no longer starts: the documented line (the broken install is moved away, previous takes its place)
  printf 'not a program\n' > "$home/native/bin/tomato"; chmod +x "$home/native/bin/tomato"
  "$t" version > /dev/null 2>&1; broken=$?
  mv "$home/native" "$home/native.broken" && mv "$home/previous" "$home/native"
  check "a program that does not start: the documented mv brings the previous install back" "yes 0.0 Tomato v0.0 (compiler written in Tomato)" "$([ "$broken" != 0 ] && echo yes) $(cat "$home/native/VERSION") $("$t" version)"
  rm -rf "$home/native.broken"
  # a new program that does not pass its smoke test is refused (it said another version), and nothing changes
  bad="$work/bad"; mkdir -p "$bad"; tar -xzf "$fake/t.tar.gz" -C "$bad"; b="$(echo "$bad"/tomato-*)"
  printf '#!/bin/sh\necho "Tomato v9.9 (compiler written in Tomato)"\n' > "$b/prebuilt/$(plat)/tomato"; chmod +x "$b/prebuilt/$(plat)/tomato"
  tar -czf "$bad/t.tar.gz" -C "$bad" "$(basename "$b")"
  printf '{"version":"%s","url":"file://%s/t.tar.gz","sha256":"%s"}' "$(cat VERSION)" "$bad" "$(sha256 "$bad/t.tar.gz" | cut -d' ' -f1)" > "$bad/m.json"
  TOMATO_UPDATE_URL="file://$bad/m.json" $t update > "$work/refuse.out" 2>&1; rc=$?
  check "update: a new program that fails its smoke test is refused, the old install is as it was" "1 0.0 yes native" "$rc $(cat "$home/native/VERSION") $(grep -q 'leaving the old install alone' "$work/refuse.out" && echo yes) $(ls -A "$home" | grep -v '^bin$' | tr '\n' ' ' | sed 's/ $//')"
  # a release with no program for this machine (an archive made without TOMATO_RELEASE_PREBUILT): built from the IR with one clang command (a minute: not in the fast tier)
  if [ -z "$fast" ]; then
    ir="$work/ir"; mkdir -p "$ir"; TOMATO_RELEASE_OUT="$ir/out" "$shared/tools/build" "file://$ir/t.tar.gz" > /dev/null && cp "$ir"/out/tomato-*.tar.gz "$ir/t.tar.gz"
    printf '{"version":"%s","url":"file://%s/t.tar.gz","sha256":"%s"}' "$(cat VERSION)" "$ir" "$(sha256 "$ir/t.tar.gz" | cut -d' ' -f1)" > "$ir/m.json"
    TOMATO_UPDATE_URL="file://$ir/m.json" $t update > "$work/ir.out" 2>&1; rc=$?
    check "update: a release with no prebuilt program for this machine is built from the IR, and installed" "0 Tomato v$(cat VERSION) (compiler written in Tomato) yes" "$rc $($t version 2>&1) $(grep -q 'building tomato from compiler/bootstrap/tomato.ll' "$work/ir.out" && echo yes)"
  fi
}
t_release_versions() { # the version dev/release.tom picks (--next-version: no clone, no tag or GitHub checks), and the ones it refuses
  need_install
  nv() { cur="$1"; shift; r="$(PATH="$home/bin:$PATH" "$t" run dev/release.tom main "$@" --next-version "$cur" 2>&1)" && echo "$r" || echo refused; }
  check "release.tom picks MAJOR.MINOR.PATCH and SemVer pre-releases" "refused 1.0.0 1.0.0-rc.1 1.0.0 1.0.1 1.1.0 2.0.0 refused 1.0.0 1.0.0-rc.2 1.0.0-rc.10" \
    "$(nv 0.51) $(nv 0.51 --version 1.0.0) $(nv 0.51 --version 1.0.0-rc.1) $(nv 0.51 --bump major) $(nv 1.0.0) $(nv 1.0.0 --bump minor) $(nv 1.4.2 --bump major) $(nv 1.0.0-rc.1) $(nv 1.0.0-rc.1 --version 1.0.0) $(nv 1.0.0-rc.1 --version 1.0.0-rc.2) $(nv 1.0.0-rc.9 --version 1.0.0-rc.10)"
  check "release.tom refuses older, malformed and build-tagged versions" "refused refused refused refused refused refused refused" \
    "$(nv 1.0.0-rc.2 --version 1.0.0-rc.1) $(nv 1.0.0 --version 1.0.0-rc.1) $(nv 1.0.0 --version 0.99.0) $(nv 1.0.0 --version 1.0.1+b) $(nv 1.0.0 --version 1.0.1-rc.01) $(nv 1.0.0 --version 1.0) $(nv 1.0.0-rc.1 --bump patch)"
}
t_release_resume() { # dev/release.tom after a failure (--resume, --from, --restart), in the sandbox of dev/release_resume.tom: fakebin.tom has the fake Mac tools, gh, curl and the release tools of the repository, and "origin" is a local bare repository, so nothing is signed, published or pushed anywhere
  need_install
  PATH="$home/bin:$PATH" TOMATO="$t" "$t" run dev/release_resume.tom main "$work/rrt" > "$work/rrt.out" 2>&1; rc=$?
  while IFS= read -r l; do case "$l" in "ok   "*) echo x >> "$shared/passed" ;; "FAIL "*) echo x >> "$shared/failed" ;; esac; done < "$work/rrt.out"
  cat "$work/rrt.out"
  [ "$rc" = 0 ] || [ -n "$(grep '^FAIL' "$work/rrt.out")" ] || bad "release resume sandbox tests ran (status $rc)"
}
t_release_build() { # dev/build.tom (the release archive and latest.json): the archive holds what install-native.sh needs, is the same every time, and unpacks with the system tar
  tool_bin build || { bad "release build" "dev/build.tom did not build: $(tail -3 "$shared/tools/build.log")"; return; }
  fa="$work/ba"; fb="$work/bb"; u="file://$work/t.tar.gz"
  TOMATO_RELEASE_OUT="$fa" "$shared/tools/build" "$u" > /dev/null 2>&1; rc=$?
  TOMATO_RELEASE_OUT="$fb" "$shared/tools/build" "$u" > /dev/null 2>&1
  [ "$rc" = 0 ] || { bad "release build" "dev/build.tom failed"; return; }
  v="$(cat VERSION)"; a="$fa/tomato-$v.tar.gz"
  check "build: latest.json names the version, the url and the archive's sha256" "$(printf '{\n  "version": "%s",\n  "url": "%s",\n  "sha256": "%s"\n}' "$v" "$u" "$(sha256 "$a" | cut -d' ' -f1)")" "$(cat "$fa/latest.json")"
  check "build: the same tree gives the same archive, byte for byte" "$(sha256 "$a" | cut -d' ' -f1)" "$(sha256 "$fb"/tomato-*.tar.gz | cut -d' ' -f1)"
  mkdir -p "$fa/x"; tar -xzf "$a" -C "$fa/x" || { bad "build: the archive unpacks with the system tar"; return; }
  ok "build: the archive unpacks with the system tar"
  x="$fa/x/tomato-$v"
  check "build: std, runtime, examples and the bootstrap IR are the tree's" "" "$(for d in std runtime examples; do diff -r "$d" "$x/$d" 2>&1 | grep -v '^Only in '"$d"': ' | head -2; done; cmp compiler/bootstrap/tomato.ll "$x/compiler/bootstrap/tomato.ll" 2>&1)"
  check "build: the install-native.sh of the archive (the hop of a 0.51 shell update) is executable" "yes" "$([ -x "$x/install-native.sh" ] && echo yes)"
}
t_pkg_scripts() { # the package's installer steps (dev/pkg_scripts.tom, built and installed as preinstall and postinstall): keep a foreign tomato, leave our own link, never fail
  need_install
  PATH="$home/bin:$PATH" "$t" build dev/pkg_scripts.tom -o "$work/preinstall" --entry main > "$work/ps.log" 2>&1 || { bad "pkg scripts build" "$(tail -3 "$work/ps.log")"; return; }
  cp "$work/preinstall" "$work/postinstall"
  tg="$work/target"; mkdir -p "$tg/usr/local/bin" "$tg/usr/local/lib/tomato"; echo foreign > "$tg/usr/local/bin/tomato"
  "$work/preinstall" pkg / "$tg" /; rc=$?
  check "preinstall keeps a tomato that is not ours as tomato.old, and ends with status 0" "0 tomato.old foreign" "$rc $(ls "$tg/usr/local/bin" | tr '\n' ' ' | sed 's/ $//') $(cat "$tg/usr/local/bin/tomato.old")"
  ln -s ../lib/tomato/native/bin/tomato "$tg/usr/local/bin/tomato"
  "$work/preinstall" pkg / "$tg" /; rc=$?
  check "preinstall leaves a link (our own install) alone" "0 tomato tomato.old" "$rc $(ls "$tg/usr/local/bin" | tr '\n' ' ' | sed 's/ $//')"
  "$work/postinstall" pkg / "$tg" /; rc=$?; "$work/preinstall"; rc2=$?
  check "postinstall and a call with no arguments end with status 0" "0 0" "$rc $rc2"
}
# The case, width and letter/digit tables of runtime/tomato_rt.c (written by dev/tables.tom from the Unicode 16.0.0 files, and tools/gen_ctype_table.c for the last) are
# checked by `dev/tables.tom check-all` against the files in $TOMATO_UCD_DIR; without them it prints a skip (a failure in CI, where $CI is set).
t_generated_tables() {
  need_install
  PATH="$home/bin:$PATH" "$t" run dev/tables.tom main check-all runtime/tomato_rt.c > "$work/tables.out" 2>&1
  while IFS= read -r l; do case "$l" in "ok   "*) echo x >> "$shared/passed"; echo "$l" ;; "FAIL "*) echo x >> "$shared/failed"; echo "$l" ;; *) echo "$l" ;; esac; done < "$work/tables.out"
}

t_cli_test() { # tomato test (D81a, D97a): each file in tests/ is one test, in a process of its own; the forms FILE and FILE ENTRY INPUTS..., the summary line, the status, --filter, --timeout, -v
  part="${1:-1}"; cli_setup
  # the lines of the report that do not depend on the traces in the output of a failed file: one line for each file and the summary
  lines() { grep -E '^(ok|FAIL|skip) |^tomato test: |^warning|^error'; }
  mkdir -p "$work/proj/tests"; cd "$work/proj"
  printf 'from testing import assert_equal\n\n@main\ndef main():\n    assert_equal(1 + 1, 2)\n    print("a ran")\n' > tests/a_pass.tom
  printf 'from testing import assert_equal\n\n@main\ndef main():\n    print("before")\n    assert_equal([1, 2], [1, 3])\n' > tests/b_fail.tom
  printf 'from testing import skip\n\n@main\ndef main():\n    skip("no network")\n' > tests/c_skip.tom
  printf 'import sys\n\n@main\ndef main():\n    sys.exit(3)\n' > tests/d_exit.tom
  printf 'from testing import assert_equal, skip\n\n@test.adds\ndef adds():\n    assert_equal(1 + 1, 2)\n\n@test.lookup\ndef lookup():\n    skip("later")\n\n@test.subs\ndef subs():\n    assert_equal(3 - 1, 2)\n' > tests/e_group.tom
  printf 'def helper() -> int:\n    return 1\n' > tests/_helper.tom
  if step 1; then
  r="$($t test 2>&1)"; rc=$?
  check "tomato test: every tests/*.tom, one line each (a helper module that starts with _ is left out), then the summary" "ok   tests/a_pass.tom
FAIL tests/b_fail.tom  (exit status 1)
skip tests/c_skip.tom  (no network)
FAIL tests/d_exit.tom  (exit status 3)
ok   tests/e_group.tom  (2 passed, 1 skipped)
tomato test: 5 files, 2 passed, 2 failed, 1 skipped: FAILED" "$(printf '%s\n' "$r" | lines)"
  check "tomato test: the status is 1 when a file failed" "1" "$rc"
  case "$r" in *"    before
    error"*"AssertionError: lists differ at [1]: expected 3, got 2"*"      expected: [1, 3]
      actual:   [1, 2]"*) ok "tomato test: a failed file shows its output under its line, with the diff";; *) bad "tomato test: a failed file shows its output under its line, with the diff" "$r";; esac
  case "$r" in *"a ran"*) bad "tomato test: a passing file's output is not shown" "$r";; *) ok "tomato test: a passing file's output is not shown";; esac
  r="$($t test -v tests/a_pass.tom tests/e_group.tom 2>&1)"; rc=$?
  check "tomato test -v shows the output of the files that pass, a file with @test functions shows its functions" "ok   tests/a_pass.tom
    a ran
ok   tests/e_group.tom  (2 passed, 1 skipped)
    ok   adds
    skip lookup  (later)
    ok   subs
    2 passed, 0 failed, 1 skipped
tomato test: 2 files, 2 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  r="$($t test --mode release tests/a_pass.tom 2>&1)"; rc=$?
  check "tomato test --mode release runs the file in release mode" "ok   tests/a_pass.tom
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  r="$($t test --filter pass tests 2>&1)"; rc=$?
  check "tomato test --filter keeps the files whose name contains the text; a folder stands for its test files" "ok   tests/a_pass.tom
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  r="$($t test --filter zzz tests/a_pass.tom 2>&1)"; rc=$?
  check "tomato test --filter that keeps no file is an error (a typo in CI must not pass)" "error: no test file name contains 'zzz'
1" "$r
$rc"
  r="$($t test tests/a_pass.tom tests/c_skip.tom 2>&1)"; rc=$?
  check "tomato test FILE FILE: the files in the order given, a skipped file does not fail the run" "ok   tests/a_pass.tom
skip tests/c_skip.tom  (no network)
tomato test: 2 files, 1 passed, 0 failed, 1 skipped: ok
0" "$(printf '%s\n' "$r" | lines)
$rc"
  r="$($t test --mode release tests/c_skip.tom 2>&1)"
  check "tomato test: a skipped file in release mode" "skip tests/c_skip.tom  (no network)
tomato test: 1 file, 0 passed, 0 failed, 1 skipped: ok" "$(printf '%s\n' "$r" | lines)"
  fi; if step 2; then
  # errors in the command line, a file that does not compile or has nothing to run
  printf 'from testing import assert_equal\n\n@main\ndef main():\n    assert_equal(undefined_name, 1)\n' > "$work/tbad.tom"
  printf 'def nothing() -> int:\n    return 1\n' > "$work/tnone.tom"
  r="$($t test "$work/tbad.tom" "$work/tnone.tom" tests/a_pass.tom 2>&1)"; rc=$?
  check "tomato test: a file that does not compile or has no @main fails, with the compiler's message, and the next file still runs" "FAIL $work/tbad.tom  (did not compile)
    error[E227]: name 'undefined_name' is not defined
FAIL $work/tnone.tom  (did not compile)
    error[E228]: no function is marked @main
ok   tests/a_pass.tom
tomato test: 3 files, 1 passed, 2 failed, 0 skipped: FAILED
1" "$(printf '%s\n' "$r" | grep -E '^(ok|FAIL|skip) |^tomato test: |^    error\[')
$rc"
  r="$($t test x 2>&1)"; rc=$?
  check "tomato test x (a bare word) is an error that suggests x.tom" "error: 'x' is not a file: write tomato test x.tom (or tests/x.tom); a word that is not a file is only accepted right after a file, as the entry to run in it (tomato test x.tom x)
1" "$r
$rc"
  r="$($t test tests/a_pass.tom x tests/b_fail.tom 2>&1 | head -3)"
  case "$r" in *"error[E352]"*|*"FAIL tests/a_pass.tom"*) ok "tomato test FILE x: the word after a file is its entry";; *) bad "tomato test FILE x: the word after a file is its entry" "$r";; esac
  r="$($t test "$work/nothing.tom" 2>&1)"; rc=$?
  check "tomato test: a file that does not exist" "error: cannot read $work/nothing.tom
1" "$r
$rc"
  mkdir -p "$work/none"; cd "$work/none"
  r="$($t test 2>&1)"; rc=$?
  check "tomato test with no file and no tests folder says what to do" "error: no tests folder here: run tomato test FILE..., or put test files in tests/ (each tests/NAME.tom is one test)
1" "$r
$rc"
  mkdir -p "$work/none/tests"; printf 'def helper() -> int:\n    return 1\n' > "$work/none/tests/_h.tom"
  r="$($t test 2>&1)"; rc=$?
  check "tomato test: a tests folder with only helper modules has no test" "error: no test file in tests (each tests/NAME.tom is one test; a name that starts with _ is a helper module, not a test)
1" "$r
$rc"
  cd "$work/proj"
  r="$($t test --bogus 2>&1)"; rc=$?
  check "tomato test: an unknown option is an error" "error: unknown option '--bogus' for 'tomato test' (options go before the files: the words after a file or its entry are not options; run 'tomato help')
2" "$r
$rc"
  r="$($t test --timeout x tests/a_pass.tom 2>&1)"; rc=$?
  check "tomato test: --timeout takes whole seconds" "error: --timeout takes a whole number of seconds above 0, not 'x'
1" "$r
$rc"
  case "$($t help)" in *"tomato test [--filter TEXT] [--timeout SECONDS] [--mode MODE] [-v] [FILE]... | FILE ENTRY [INPUTS...]"*) ok "tomato help lists the test command";; *) bad "tomato help lists the test command" "$($t help | grep 'tomato test')";; esac
  # the inputs of main have defaults: a bare tomato test can always run it
  printf 'from testing import assert_equal\n\n@main\ndef main(n: int = 3, word: str = "w"):\n    print("n =", n, "word =", word)\n    assert_equal(n, 3)\n' > tests/f_defaults.tom
  printf '@main\ndef main(n: int):\n    print(n)\n' > "$work/tneeds.tom"
  r="$($t test -v tests/f_defaults.tom 2>&1)"
  check "tomato test: a main whose inputs have defaults runs with none" "ok   tests/f_defaults.tom
    n = 3 word = w
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok" "$r"
  r="$($t test "$work/tneeds.tom" 2>&1)"; rc=$?
  check "tomato test: a main with an input that has no default fails, says the rule and shows the runtime's message" "FAIL $work/tneeds.tom  (exit status 1: a function run with no inputs must give every input a default (or be run with inputs: tomato test FILE ENTRY INPUTS...))
    error[E352]: main takes 1 input (n), but got 0
    usage: main N
tomato test: 1 file, 0 passed, 1 failed, 0 skipped: FAILED
1" "$r
$rc"
  fi; if step 3; then
  # FILE ENTRY INPUTS...: as tomato run FILE ENTRY INPUTS...
  printf 'from testing import assert_equal\n\n@main\ndef main():\n    print("main ran")\n\n@check\ndef check(n: int, word: str = "w"):\n    print("check", n, word)\n    assert_equal(n, 4)\n' > "$work/tentries.tom"
  r="$($t test -v "$work/tentries.tom" check 4 hi 2>&1)"; rc=$?
  check "tomato test FILE ENTRY INPUTS: the entry runs with the inputs" "ok   $work/tentries.tom
    check 4 hi
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  printf '@main\ndef main(n: int = 3):\n    assert n < 0\n' > "$work/tneg.tom"
  r="$($t test "$work/tneg.tom" main -5 2>&1)"; rc=$?
  check "tomato test FILE ENTRY -5: a word that starts with - after a file is an input, as for tomato run" "ok   $work/tneg.tom
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  # options are read only before the files: after a file or its entry every word is raw input, even --filter
  printf '@main\ndef main(a: str = "", b: str = "", c: str = ""):\n    print(f"inputs {a} {b} {c}".strip())\n' > "$work/tinp.tom"
  r="$($t test -v "$work/tinp.tom" main --filter -v --mode 2>&1)"; rc=$?
  check "tomato test FILE ENTRY --filter -v --mode: the words after the entry are inputs, no option is read there" "ok   $work/tinp.tom
    inputs --filter -v --mode
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  r="$($t test -v "$work/tinp.tom" main -- --filter 2>&1)"
  check "tomato test FILE ENTRY -- --filter: a -- after the entry is an input too" "ok   $work/tinp.tom
    inputs -- --filter
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok" "$r"
  r="$($t test --filter tinp -v --mode release "$work/tinp.tom" main --timeout 5 2>&1)"; rc=$?
  check "tomato test: options before the file still work, and --timeout after the entry is an input" "ok   $work/tinp.tom
    inputs --timeout 5
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  r="$($t test -v -- "$work/tinp.tom" main --filter x 2>&1)"
  check "tomato test -- FILE: the separator ends the options, the next word is the file" "ok   $work/tinp.tom
    inputs --filter x
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok" "$r"
  r="$($t test -v -- --filter 2>&1)"; rc=$?
  check "tomato test -- --filter: after the separator an option-like word is no option (it is not a file either)" "error: '--filter' is not a file: write tomato test --filter.tom (or tests/--filter.tom); a word that is not a file is only accepted right after a file, as the entry to run in it (tomato test x.tom --filter)
1" "$r
$rc"
  r="$($t test "$work/tinp.tom" --filter x 2>&1)"; rc=$?
  check "tomato test FILE --filter: an option after the file is refused, not read" "error: '--filter' comes after a file, so it is not an option (options go before the files: tomato test --filter $work/tinp.tom); it can only be an input of an entry (tomato test $work/tinp.tom ENTRY --filter)
1" "$r
$rc"
  r="$($t test "$work/tinp.tom" main --color never -v 2>&1)"; rc=$?
  check "tomato test FILE ENTRY: --color and -v after the entry are inputs" "ok   $work/tinp.tom
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  r="$($t test "$work/tentries.tom" check 5 2>&1)"; rc=$?
  check "tomato test FILE ENTRY INPUTS: an assertion in the entry fails the file" "FAIL $work/tentries.tom  (exit status 1)
tomato test: 1 file, 0 passed, 1 failed, 0 skipped: FAILED
1" "$(printf '%s\n' "$r" | grep -E '^(ok|FAIL|skip) |^tomato test: ')
$rc"
  r="$($t test -v "$work/tentries.tom" main 2>&1)"
  check "tomato test FILE ENTRY: the entry main" "ok   $work/tentries.tom
    main ran
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok" "$r"
  r="$($t test "$work/tentries.tom" check 2>&1)"
  check "tomato test FILE ENTRY with the inputs missing fails, says the rule and shows the runtime's message" "FAIL $work/tentries.tom  (exit status 1: a function run with no inputs must give every input a default (or be run with inputs: tomato test FILE ENTRY INPUTS...))
    error[E352]: check takes 1 to 2 inputs (n, word), but got 0
    usage: check N [WORD]
tomato test: 1 file, 0 passed, 1 failed, 0 skipped: FAILED" "$r"
  r="$($t test "$work/tentries.tom" nosuch 2>&1)"
  check "tomato test FILE ENTRY: an entry that is not in the file fails with the compiler's message" "FAIL $work/tentries.tom  (did not compile)
    error[E228]: no function is marked @nosuch" "$(printf '%s\n' "$r" | sed -n 1,2p)"
  r="$($t test tests/e_group.tom test 2>&1)"
  check "tomato test FILE test: the entry test runs the file's @test functions, as when there is no @main" "ok   tests/e_group.tom  (2 passed, 1 skipped)
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok" "$r"
  r="$($t test tests/e_group.tom test 1 2>&1)"
  check "tomato test FILE test INPUTS: the entry test takes no inputs" "FAIL tests/e_group.tom  (the entry test (the functions marked @test) takes no inputs)
tomato test: 1 file, 0 passed, 1 failed, 0 skipped: FAILED" "$r"
  r="$($t test tests/a_pass.tom tests/e_group.tom 2>&1 | lines)"
  check "tomato test FILE FILE: a second file is a file, not an entry" "ok   tests/a_pass.tom
ok   tests/e_group.tom  (2 passed, 1 skipped)
tomato test: 2 files, 2 passed, 0 failed, 0 skipped: ok" "$r"
  fi; if step 4; then
  # one process for each file: a file that ends the program, overflows the stack or hangs fails alone, and the next file still runs
  printf 'import sys\n\n@test.first\ndef first():\n    assert 1 == 1\n\n@test.quits\ndef quits():\n    sys.exit(0)\n\n@test.never\ndef never():\n    assert 1 == 1\n' > "$work/exits.tom"
  printf 'def down(n: int) -> int:\n    return down(n + 1) + 1\n\n@main\ndef main():\n    print(down(0))\n' > "$work/deep.tom"
  printf '@main\ndef main():\n    x = 0\n    while True:\n        x += 1\n' > "$work/hang.tom"
  printf 'import sys\n\n@main\ndef main():\n    sys.exit(0)\n' > "$work/ends.tom"
  r="$($t test "$work/exits.tom" "$work/deep.tom" "$work/ends.tom" tests/a_pass.tom 2>/dev/null)"; rc=$?
  check "tomato test: sys.exit(0) in a test function, a stack overflow, sys.exit(0) in a main: each file alone; the later files still run" "FAIL $work/exits.tom  (the program ended in quits with status 0 (a test must not call sys.exit))
ok   $work/ends.tom
ok   tests/a_pass.tom
tomato test: 4 files, 2 passed, 2 failed, 0 skipped: FAILED
1" "$(printf '%s\n' "$r" | grep -E '^(ok|FAIL|skip) |^tomato test: ' | grep -v "deep.tom")
$rc"
  case "$r" in *"FAIL $work/deep.tom  (exit status 1)"*"stack overflow"*) ok "tomato test: a stack overflow fails its file with the runtime's message";; *) bad "tomato test: a stack overflow fails its file with the runtime's message" "$r";; esac
  printf 'import sys\n\n@main\ndef main():\n    sys.exit(130)\n' > "$work/e130.tom"
  r="$($t test "$work/e130.tom" 2>&1)"
  check "tomato test: an exit status above 128 is not called a signal for sure" "FAIL $work/e130.tom  (exit status 130 (killed by signal 2, or sys.exit(130)))
tomato test: 1 file, 0 passed, 1 failed, 0 skipped: FAILED" "$r"
  r="$($t test --timeout 2 "$work/hang.tom" tests/a_pass.tom 2>&1)"; rc=$?
  check "tomato test --timeout: a file that runs too long is stopped and named, the next file runs" "FAIL $work/hang.tom  (timed out after 2 seconds)
ok   tests/a_pass.tom
tomato test: 2 files, 1 passed, 1 failed, 0 skipped: FAILED
1" "$r
$rc"
  r="$($t test --timeout 30 tests/a_pass.tom 2>&1)"; rc=$?
  check "tomato test --timeout: a file that finishes in time is unaffected" "ok   tests/a_pass.tom
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  fi; if step 5; then
  # dotted entry markers (D96a): every marker marks one function; the entry `x` runs @x and every @x.*, `x.y` runs that one
  cat > "$work/tg.tom" <<'TG'
@greet
def hello():
    print('hello')

@greet.loud
def loud():
    print('HELLO')

@greet.quiet
def quiet():
    print('hello...')

@greetx
def other():
    print('other')

@bench_sort
def bench_sort():
    print('bench_sort')

@calc.add
def add(n: int = 2):
    print(n + 1)

@main
def main():
    print('main')
TG
  check "entry greet runs @greet and every @greet.*, in the order written" "hello
HELLO
hello..." "$($t run "$work/tg.tom" greet 2>&1)"
  check "entry greet.loud runs only that function" "HELLO" "$($t run "$work/tg.tom" greet.loud 2>&1)"
  check "an entry that only starts with a reserved name is an ordinary entry" "bench_sort" "$($t run "$work/tg.tom" bench_sort 2>&1)"
  check "entry greet does not run @greetx (a dot, not a prefix)" "other" "$($t run "$work/tg.tom" greetx 2>&1)"
  check "entry calc selects one function, which takes its inputs" "6" "$($t run "$work/tg.tom" calc 5 2>&1)"
  check "entry calc.add runs it with the default input" "3" "$($t run "$work/tg.tom" calc.add 2>&1)"
  check "the default entry is still @main" "main" "$($t run "$work/tg.tom" 2>&1)"
  check "a group runs in release mode too" "hello
HELLO
hello..." "$($t run --mode release "$work/tg.tom" greet 2>&1)"
  check "tomato build --entry greet.quiet writes a program that runs only that function" "hello..." "$($t build "$work/tg.tom" --entry greet.quiet -o "$work/tg_quiet" >/dev/null 2>&1 && "$work/tg_quiet" 2>&1)"
  cat > "$work/tdot.tom" <<'TD'
from testing import assert_equal

@test
def bare():
    assert_equal(1, 1)

@test.a.x
def a_x():
    assert_equal(2, 2)

@test.a.y
def a_y():
    assert_equal(3, 3)

@test.ab
def ab():
    assert_equal(4, 4)

@test.fails
def fails():
    assert_equal(1, 2)
TD
  r="$($t run "$work/tdot.tom" test 2>&1)"; rc=$?
  check "the entry test runs @test and every @test.*, in the order written" "ok   bare
ok   a_x
ok   a_y
ok   ab
FAIL fails
     expected 2, got 1  (raised on line 21)
4 passed, 1 failed, 0 skipped" "$r"
  check "that failing run exits 1" "1" "$rc"
  r="$($t run "$work/tdot.tom" test.a 2>&1)"; rc=$?
  check "the entry test.a runs @test.a.x and @test.a.y, not @test.ab" "ok   a_x
ok   a_y
2 passed, 0 failed, 0 skipped" "$r"
  check "a selected run that passes exits 0" "0" "$rc"
  r="$($t run --mode release "$work/tdot.tom" test.fails 2>&1)"; rc=$?
  check "the entry test.fails runs that test alone, and exits 1" "FAIL fails
     expected 2, got 1
0 passed, 1 failed, 0 skipped 1" "$r $rc"
  r="$($t run "$work/tdot.tom" test.a --filter y 2>&1)"
  check "--filter works inside a selected entry" "ok   a_y
1 passed, 0 failed, 0 skipped" "$r"
  r="$($t run "$work/tdot.tom" test.ab 2>&1)"
  check "tomato run FILE test.ab is the same selection" "ok   ab
1 passed, 0 failed, 0 skipped" "$r"
  # tomato test FILE ENTRY with a dotted entry: one function (or a group) of a file, as a test
  r="$($t test "$work/tdot.tom" test.a 2>&1)"; rc=$?
  check "tomato test FILE test.a: the entry is a group of the file's @test functions" "ok   $work/tdot.tom  (2 passed)
tomato test: 1 file, 1 passed, 0 failed, 0 skipped: ok
0" "$r
$rc"
  r="$($t test "$work/tdot.tom" test.fails 2>&1)"; rc=$?
  check "tomato test FILE test.fails: a failing function fails the file" "FAIL $work/tdot.tom  (1 of 1 tests failed)
tomato test: 1 file, 0 passed, 1 failed, 0 skipped: FAILED
1" "$(printf '%s\n' "$r" | grep -E '^(ok|FAIL|skip) |^tomato test: ')
$rc"
  r="$($t test "$work/tdot.tom" test.zzz 2>&1)"; rc=$?
  case "$r" in *"error[E228]: no function is marked @test.zzz"*) [ "$rc" = 1 ] && ok "tomato test FILE test.zzz: a marker nothing has" || bad "tomato test FILE test.zzz: a marker nothing has" "status $rc";; *) bad "tomato test FILE test.zzz: a marker nothing has" "$r";; esac
  fi
}
t_cli_embedded() { # std/ and runtime/ are in the program (stage 3c): with neither folder beside it, every command works, and gives what the folders give
  cli_setup
  e="$work/e"; mkdir -p "$e/bin"; cp "$shared/c1/tomato" "$e/bin/tomato"; cp VERSION "$e/VERSION"; ln -s tomato "$e/bin/tomatoc"
  printf '@main\ndef main():\n    print("hello")\n' > "$work/hello.tom"
  ec() { env TOMATO_CACHE_DIR="$work/cache" "$e/bin/tomato" "$@"; }
  check "embedded: run with no std/ or runtime/ folder" "hello" "$(ec run "$work/hello.tom" 2>&1)"
  check "embedded: run in release mode" "hello" "$(ec run "$work/hello.tom" --mode release 2>&1)"
  check "embedded: the runtime source is written to the cache once, by its hash" "1" "$(ls "$work/cache" | grep -c '^src-')"
  check "embedded: explain reads the error table of the program" "error[E04]: IndexError: index out of range" "$(ec explain E04 2>&1 | head -1)"
  r="$(TOMATO_CACHE=off TOMATO_CACHE_DIR="$work/nocache" "$e/bin/tomato" run "$work/hello.tom" 2>&1)"
  check "embedded: with the cache off the runtime goes to the command's own folder" "hello no" "$r $([ -e "$work/nocache" ] && echo yes || echo no)"
  same=""
  for ex in compiled shapes objects features; do
    ec compile "examples/$ex.tom" > "$work/emb.ll" 2>&1; "$c1" "examples/$ex.tom" main std/ > "$work/dir.ll" 2>&1
    cmp -s "$work/emb.ll" "$work/dir.ll" || same="$same $ex"
  done
  check "embedded: the IR is the one a std folder gives (compiled, shapes, objects, features)" "" "$same"
  # the sweep of the cache ages a folder by its own time: one in use is touched, so a run whose compiled runtime is gone does not lose its sources
  touch -d '40 days ago' "$work/cache"/src-* 2>/dev/null || touch -t 202001010000 "$work/cache"/src-*
  rm -f "$work/cache"/rt-*
  r="$(ec run "$work/hello.tom" 2>&1)"
  check "embedded: a runtime source folder that is in use survives the cache sweep" "hello 1" "$r $(ls "$work/cache" | grep -c '^src-')"
  # a folder beside the program wins (a checkout: a change of std is seen at once)
  mkdir -p "$e/std"; cp -R std/. "$e/std/"; echo "Error: edited for the test" >> "$e/std/errors.txt"
  check "embedded: a std/ folder beside the program is read instead" "yes" "$(ec compile "$work/hello.tom" > /dev/null 2>&1 && echo yes)"
}
t_cli_compile() { cli_setup; check "compile writes IR" "yes" "$($t compile examples/shapes.tom | grep -q 'define i32 @main' && echo yes)"; }
t_cli_toolchain_logic() { # the fix lines of compiler/src/cli_toolchain.tom for macOS and each named distribution (it imports cli_sys and cli_term from beside it)
  cli_setup
  mkdir -p "$work/tl"; cp compiler/src/cli_toolchain.tom compiler/src/cli_sys.tom compiler/src/cli_term.tom tests/toolchain_logic.tom "$work/tl/"
  r="$(cd "$work/tl" && $t run toolchain_logic.tom test 2>&1 | tail -n 1)"
  case "$r" in *" passed, 0 failed, 0 skipped") ok "toolchain: the lines that install clang, its link files and its LTO support: $r";; *) bad "toolchain: the fix lines" "$(cd "$work/tl" && $t run toolchain_logic.tom test 2>&1 | grep -v '^ok ' | head -12)";; esac
}
t_cli_doctor() { # tomato doctor, and the first run when there is no clang, a clang that cannot link, or one whose linker has no LTO: what is said and the line that fixes it
  cli_setup
  printf '@main\ndef main():\n    print(1)\n' > "$work/one.tom"
  real="$(command -v clang)"; mkdir -p "$work/nopath" "$work/nolink" "$work/nolto"
  r="$($t doctor 2>&1)"; rc=$?
  check "doctor: a working toolchain is ready, status 0" "0 yes" "$rc $(printf '%s\n' "$r" | tail -1 | grep -q '^tomato doctor: ready' && echo yes)"
  PATH="$work/nopath" "$t" doctor > "$work/o" 2>&1; rc=$?
  check "doctor: no clang on PATH is an error with the line that installs it, status 1" "1 yes yes" "$rc $(grep -q 'the C compiler: there is no clang on PATH' "$work/o" && echo yes) $(grep -q 'help: install' "$work/o" && echo yes)"
  # a clang that compiles but cannot link
  printf '#!/bin/sh\ncase "$*" in *--version*|*" -c "*) exec "%s" "$@" ;; esac\necho "ld: cannot find -lc" >&2; exit 1\n' "$real" > "$work/nolink/clang"; chmod +x "$work/nolink/clang"
  PATH="$work/nolink:$PATH" $t doctor > "$work/o" 2>&1; rc=$?
  check "doctor: a clang that cannot link is an error with what clang said and the line that fixes it, status 1" "1 yes yes yes" "$rc $(grep -q 'this clang cannot build a program of two C files' "$work/o" && echo yes) $(grep -q 'clang said: ld: cannot find -lc' "$work/o" && echo yes) $(grep -q 'help: install what clang links with' "$work/o" && echo yes)"
  PATH="$work/nolink:$PATH" $t run "$work/one.tom" > "$work/o" 2> "$work/e"; rc=$?
  check "run: when even a one-line program does not link, it says what to install, status 1" "1 yes yes" "$rc $(grep -q 'this C compiler cannot link a one-line program' "$work/e" && echo yes) $(grep -q 'help: install what clang links with' "$work/e" && echo yes)"
  # a clang whose linker has no LLVM plugin (-flto fails when linking)
  printf '#!/bin/sh\ncase " $* " in *" -flto "*) case " $* " in *" -c "*) ;; *) exit 1 ;; esac ;; esac\nexec "%s" "$@"\n' "$real" > "$work/nolto/clang"; chmod +x "$work/nolto/clang"
  PATH="$work/nolto:$PATH" $t doctor > "$work/o" 2>&1; rc=$?
  check "doctor: a clang whose linker has no LTO is a warning with the line that fixes it, status 0" "0 yes yes yes" "$rc $(grep -q "warning link-time optimization: this clang's linker cannot do it" "$work/o" && echo yes) $(grep -q 'help: install the LLVM linker' "$work/o" && echo yes) $(tail -1 "$work/o" | grep -q 'ready, with 1 warning' && echo yes)"
  check "doctor takes no arguments" "2" "$($t doctor now > /dev/null 2>&1; echo $?)"
}
section "== command line =="
register t early t_cli_update      # it needs no installed command: it makes its own install, which takes long (the compiler is built)
spawn_cli t_cli_modes 1
spawn_cli t_cli_modes 2
spawn_cli t_cli_modes 3
spawn_cli t_cli_modes 4
spawn_cli t_cli_modes 5
spawn_cli t_cli_modes 6
for name in int_boundary big_numbers bitwise floor_divide_power containers cycle list_ops compound_ops fixed_width numbers_rules; do
  case "$name" in int_boundary|containers|cycle) ;; *) [ -n "$fast" ] && { skip "release mode runs $name like debug"; continue; } ;; esac   # (the fast tier: three of the ten)
  spawn_cli t_cli_release_like_debug "$name"
done
spawn_cli t_cli_release_no_leak
spawn_cli t_cli_build_keeps_source
spawn_free t_cli_update_versions
spawn_free t_atomic_install
spawn_free t_atomic_update
spawn_free t_update_swap
spawn_cli t_cli_doctor
spawn_cli t_cli_embedded
spawn_cli t_cli_toolchain_logic
spawn_free t_release_versions
spawn_free t_release_resume
spawn_free t_release_build
spawn_free t_pkg_scripts
spawn_cli t_cli_no_lto
spawn_cli t_cli_require_lto
spawn_cli t_cli_debug_link
for name in int_fast_paths int_boundary bitwise floor_divide_power big_numbers numbers_rules small_int_loops fast_paths compound_ops fixed_width; do
  case "$name" in int_fast_paths|int_boundary|bitwise) ;; *) [ -n "$fast" ] && { skip "debug link runs $name like the plain link"; continue; } ;; esac   # (the fast tier: three of the ten)
  spawn_cli t_cli_inline_paths "$name"
done
spawn_first t_cli_runtime_cache 1   # (not the installed command: it only needs the compiler)
spawn_first t_cli_runtime_cache 2
spawn_first t_cli_runtime_cache 3
spawn_first t_cli_runtime_cache 4
spawn_cli t_cli_explain
spawn_cli t_cli_config
spawn_cli t_cli_manifest
spawn_cli t_cli_build_tables
spawn_cli t_cli_seeds
spawn_cli t_cli_seed_store
spawn_cli t_cli_seed_update
spawn_cli t_cli_seed_handles
spawn_cli t_cli_registry 1
spawn_cli t_cli_registry 2
spawn_cli t_cli_registry 3
spawn_cli t_cli_registry 4
spawn_cli t_cli_registry 5
spawn_cli t_cli_registry 6
spawn_cli t_cli_registry 7
spawn_cli t_cli_project
spawn_cli t_manifest_logic
spawn_cli t_manedit_logic
spawn_cli t_registry_logic
spawn_cli t_cli_repl_1 1
spawn_cli t_cli_repl_1 2
spawn_cli t_cli_repl_1 3
spawn_cli t_foreign_reserved
spawn_cli t_cli_color 1
spawn_cli t_cli_color 2
spawn_cli t_cli_color 3
spawn_cli t_cli_warnings 1
spawn_cli t_cli_warnings 2
spawn_cli t_cli_repl_2 1
spawn_cli t_cli_repl_2 2
spawn_cli t_cli_repl_2 3
spawn_cli t_cli_repl_host
spawn_cli t_cli_repl_redef
spawn_cli t_cli_repl_polish
spawn_cli t_cli_repl_history
spawn_cli t_cli_compile
spawn_cli t_cli_test 1
spawn_cli t_cli_test 2
spawn_cli t_cli_test 3
spawn_cli t_cli_test 4
spawn_cli t_cli_test 5
t_terminal_logic() { # std/terminal.tom: the pure parts as @test functions (the key decoder at every byte split, widths, SGR lowering, color depth), debug and release
  cli_setup
  for mode in debug release; do
    r="$($t run --mode $mode tests/terminal_logic.tom test 2>&1 | tail -1)"
    case "$r" in *" passed, 0 failed, 0 skipped") ok "terminal: the @test functions pass ($mode mode): $r";; *) bad "terminal: the @test functions pass ($mode mode)" "$($t run --mode $mode tests/terminal_logic.tom test 2>&1 | grep -v '^ok ' | head -12)";; esac
  done
}
t_terminal_pty() { # std/terminal.tom on a real terminal (a pty), through expect: raw mode, keys, size and resize, and the restore however the program ends
  cli_setup
  if ! command -v expect >/dev/null 2>&1; then
    [ -n "$CI" ] && bad "terminal pty test" "expect is required in CI" || echo "skip: expect is not installed, so the terminal pty test did not run"
    return
  fi
  if $t build tests/terminal_pty.tom --entry main -o "$work/terminal_pty" > "$work/e" 2>&1; then
    check "terminal: raw mode, keys, size, resize and the restore on a pty" "ok" "$(expect tests/terminal_pty.exp "$work/terminal_pty" 2>&1 | tail -1)"
  else bad "terminal pty test: tests/terminal_pty.tom does not build" "$(head -5 "$work/e")"; fi
}
spawn_cli t_terminal_logic
spawn_cli t_terminal_pty
spawn_cli t_lineedit_logic
spawn_cli t_repledit_logic
spawn_cli t_lexer_spans
spawn_cli t_todo_shell_logic
spawn_cli t_todo_shell_pty
spawn t_std_sheets

# ---- the CLI contract ---------------------------------------------------------------------------------------------------
# tests/cli_contract: a black-box suite of the `tomato` command (docs/shell-to-tomato-plan.md, sections 6 and 12), written to pass any
# `tomato` (today the script, later the compiled Tomato program that replaces it) and to know nothing of how it is made. Here it runs against
# the installed command ($t). One test per case file (tests/cli_contract/cases/NAME.tom); the fast tier skips the cases that link many
# programs (the ones that say `# tier: full` on their first line) and runs the others. `tomato run tests/cli_contract/run.tom main` runs it alone.
t_cli_contract() { # NAME: the lines of the case become the suite's ok and FAIL lines
  cli_setup
  TOMATO="$t" CONTRACT_FAST="$fast" CONTRACT_JOBS=1 "$t" run --no-warnings tests/cli_contract/run.tom main "$1" > "$work/contract.out" 2>&1 < /dev/null; contract_rc=$?
  detail=""; failing=""
  while IFS= read -r line; do
    case "$line" in
      "ok   "*) [ -z "$failing" ] || { bad "$failing" "$detail"; failing=""; detail=""; }; ok "${line#ok   }" ;;
      "FAIL "*) [ -z "$failing" ] || bad "$failing" "$detail"; failing="${line#FAIL }"; detail="" ;;
      "     "*) [ -z "$failing" ] || detail="$detail${detail:+
}${line#     }" ;;
      "skip "*) [ -z "$failing" ] || { bad "$failing" "$detail"; failing=""; detail=""; }; echo "$line" ;;
      "tomato under test:"*|"cli contract: "*|"") ;;
      *) [ -z "$failing" ] || { bad "$failing" "$detail"; failing=""; detail=""; }; echo "$line" ;;
    esac
  done < "$work/contract.out"
  [ -z "$failing" ] || bad "$failing" "$detail"
  [ "$contract_rc" -le 1 ] || bad "cli contract $1: the runner failed (status $contract_rc)" "$(cat "$work/contract.out")"
}
section "== CLI contract (tests/cli_contract: what a user sees of the tomato command, whatever it is made of) =="
for cf in tests/cli_contract/cases/*.tom; do   # (Tomato programs since stage 6; contract.tom is what they share; the tier is the first line)
  cn="$(basename "$cf" .tom)"
  [ "$cn" = contract ] && continue
  if [ -n "$fast" ] && sed -n '1p' "$cf" | grep -q '^# tier: full'; then skip "cli contract $cn"; else spawn_cli t_cli_contract "$cn"; fi
done

# ---- the tomato command as a program ------------------------------------------------------------------------------------
# The installed `tomato` is the program compiler/src/tomato.tom (the command line and the compiler, docs/shell-to-tomato-plan.md stage 2),
# built from compiler/bootstrap/tomato.ll, which is its IR. What only a program is checked for: it compiles itself to its own IR, its
# `compile` gives what the compiler command gives, it is the compiler command under the name tomatoc, the fix text when there is no clang,
# and the startup budget.
t_cli_program() {
  cli_setup
  tc="$home/native/bin/tomatoc"
  "$t" compile compiler/src/tomato.tom --entry main > "$work/self.ll" 2> "$work/e"
  cmp -s "$work/self.ll" "$shared/ir1.ll" && ok "tomato: compiles itself to the IR it was built from (it reproduces itself)" || bad "tomato: compiles itself to the IR it was built from (it reproduces itself)" "$(head -5 "$work/e")"
  same=""; for f in examples/*.tom; do
    for m in debug release; do
      "$c1" "$f" main std/ "$m" 2>&1 | grep -v -e '^;! ' -e '^;% ' > "$work/old.ll"; "$t" compile "$f" --mode "$m" > "$work/new.ll" 2>/dev/null
      cmp -s "$work/old.ll" "$work/new.ll" || same="$same $f($m)"
    done
  done
  check "tomato: compile gives the compiler command's IR for every example, in both modes" "" "$same"
  check "tomato: bin/tomatoc is a link to the program" "tomato" "$(readlink "$tc")"
  "$tc" examples/compiled.tom main std/ > "$work/a.ll" 2> "$work/e"; "$c1" examples/compiled.tom main std/ > "$work/b.ll" 2>&1
  cmp -s "$work/a.ll" "$work/b.ll" && ok "tomato: started as tomatoc it is the compiler command" || bad "tomato: started as tomatoc it is the compiler command" "$(head -5 "$work/e")"
  "$tc" "$work/typo.tom" main std/ > /dev/null 2> "$work/e"; rc=$?
  check "tomato: as tomatoc, a compile error is the error text, status 1" "1 error[E227]: name 'tets' is not defined" "$rc $(head -1 "$work/e")"
  # no clang on PATH: the fix text, not a raw error (compile needs no clang)
  printf '@main\ndef main():\n    print(1)\n' > "$work/one.tom"
  PATH="$work/nopath" "$t" run "$work/one.tom" > "$work/o" 2> "$work/e"; rc=$?
  check "tomato: with no clang on PATH, run says what is missing and how to get it, status 1" "1 error: tomato needs clang to compile and link programs, and there is no clang on PATH" "$rc $(head -1 "$work/e")"
  grep -q '^  = help: install' "$work/e" && ok "tomato: with no clang, the help names the line that installs it" || bad "tomato: with no clang, the help names the line that installs it" "$(cat "$work/e")"
  PATH="$work/nopath" "$t" build "$work/one.tom" -o "$work/x" > /dev/null 2>&1; check "tomato: with no clang, build fails with status 1 too" 1 "$?"
  PATH="$work/nopath" "$t" compile "$work/one.tom" > "$work/o" 2>&1; rc=$?; check "tomato: with no clang, compile still works" "0 yes" "$rc $(grep -q '^define i32 @main' "$work/o" && echo yes)"
  # the startup budget of the plan (section 2): a command that builds nothing at most 33 ms; the check fails only above twice that, so a
  # loaded machine does not fail the suite (the numbers: tests/cli_contract/startup_times.tom)
  if command -v perl > /dev/null 2>&1; then
    : > "$work/times"; i=0
    while [ "$i" -lt 11 ]; do perl -MTime::HiRes=time -e '$t = time; system(@ARGV); printf STDERR "%d\n", (time - $t) * 1000' "$t" version 2>> "$work/times" > /dev/null; i=$((i + 1)); done
    med="$(sort -n "$work/times" | sed -n 6p)"
    [ "$med" -le 66 ] && ok "tomato: version starts within twice the budget of 33 ms (median ${med} ms)" || bad "tomato: version starts within twice the budget of 33 ms" "median ${med} ms of 11 runs"
  fi
}
section "== the tomato command as a program (compiler/src/tomato.tom) =="
spawn_cli t_cli_program

# ---- rejected programs --------------------------------------------------------------------------------------------------
t_neg() { # file, message that the compiler must report, and the entry name (default main; `test` for the @test checks)
  msg="$("$c1" "tests/negative/$1.tom" "${3:-main}" std/ 2>&1 >/dev/null)"; code=$?
  case "$msg" in *"$2"*) [ $code -ne 0 ] && ok "rejects $1" || bad "rejects $1" "exit status was 0";; *) bad "rejects $1" "wanted: $2
got:    $msg";; esac
}
neg() { spawn t_neg "$@"; }
section "== rejected programs =="
neg error_subclass_args "'NotFound' takes 2 arguments, but 3 given"
neg shadow_type_function "'str' is the name of a built-in type, so it cannot be defined here"
neg shadow_type_class "'list' is the name of a built-in type, so it cannot be defined here"
neg shadow_type_const "'int' is the name of a built-in type, so it cannot be defined here"
neg shadow_type_interface "'File' is the name of a built-in type, so it cannot be defined here"
neg shadow_len_own_signature "argument 1 of 'len' (the parameter 'x') has type str, but int is expected"
neg shadow_const_called "'len' is a constant, not a function, so it cannot be called"
neg shadow_print_own_signature "'print' takes 1 argument, but 2 given"
neg bare_raise_outside "'raise' with no error can only be used inside a 'catch' block"
neg bare_raise_in_function "'raise' with no error can only be used inside a 'catch' block"
neg bare_raise_in_finally "'raise' with no error can only be used inside a 'catch' block"
neg bare_raise_in_try_body "'raise' with no error can only be used inside a 'catch' block"
neg shadow_local_param_called "'len' is a variable, not a function, so it cannot be called"
neg shadow_local_assigned_called "'max' is a variable, not a function, so it cannot be called"
neg shadow_local_loop_called "'sum' is a variable, not a function, so it cannot be called"
neg shadow_local_comprehension_called "'len' is a variable, not a function, so it cannot be called"
neg shadow_local_catch_called "'len' is a variable, not a function, so it cannot be called"
neg shadow_local_unpacked_called "'len' is a variable, not a function, so it cannot be called"
neg shadow_local_lambda_called "'len' is a variable, not a function, so it cannot be called"
neg shadow_local_method_called "'len' is a variable, not a function, so it cannot be called"
neg shadow_local_function_called "'total' is a variable, not a function, so it cannot be called"
neg shadow_local_before_binding "'total' is a variable, not a function, so it cannot be called"
neg shadow_local_lambda_outer "a lambda cannot use the variable 'len' from the function around it"
neg shadow_local_zip_called "'zip' is a variable, not a function, so it cannot be called"
neg shadow_type_param "'str' is the name of a built-in type, so a variable cannot have it"
neg shadow_type_local "'list' is the name of a built-in type, so a variable cannot have it"
neg shadow_type_loop "'int' is the name of a built-in type, so a variable cannot have it"
neg shadow_type_catch "'set' is the name of a built-in type, so a variable cannot have it"
neg shadow_type_lambda "'float' is the name of a built-in type, so a variable cannot have it"
neg shadow_type_method "'dict' is the name of a built-in type, so a variable cannot have it"
neg fixed_int_or_none "'int[length=8]' cannot be combined with None, because only int, float, bool, str, lists, dicts, sets, classes and tuples can be None"
neg list_of_fixed_or_none "'uint[length=16]' cannot be combined with None"
neg param_fixed_or_none "'int[length=32]' cannot be combined with None"
neg optional_int_as_text "the value has type int | None, but str is expected"
neg optional_int_as_float "the value has type int | None, but float | None is expected"
neg optional_float_from_int "the value has type int, but float | None is expected"
neg std_float_none_int_none "argument 'timeout' of 'run' has type int | None, but float | None is expected"
neg optional_bool_from_int "the value has type int, but bool | None is expected"
neg optional_int_condition "a condition has type int | None, but bool is expected"
neg int_never_none "a value of type int is never None, so it cannot be compared with None"
neg optional_int_len "the argument of len has type int | None, but str is expected"
neg optional_int_conditional "the two values of this conditional expression have different types: int and None"
neg dict_get_optional_values "get(key) gives None for a missing key, but a value of type int | None cannot be None"
neg optional_int_three_way "a union cannot hold None together with two or more other types"
neg optional_narrow_field "cannot use '+' with str | None and str"
neg optional_narrow_assigned "cannot use '+' with str | None and str"
neg optional_narrow_nested_assign "cannot use '+' with str | None and str"
neg optional_narrow_no_exit "cannot use '+' with str | None and str"
neg optional_narrow_after_if "cannot use '+' with str | None and str"
neg optional_narrow_or_right "cannot use '+' with str | None and str"
neg optional_narrow_after_while "cannot use '+' with str | None and str"
neg optional_narrow_while_exit "cannot use '+' with str | None and str"
neg optional_narrow_loop_assign "cannot use '+' with str | None and str"
neg optional_narrow_other_variable "cannot use '+' with str | None and str"
neg optional_narrow_int_ends "cannot use '+' with int | None and str"
neg optional_narrow_derived "the assigned value has type None, but str is expected"
neg optional_assign_optional "cannot use '+' with str | None and str"
neg optional_assign_none_branch "cannot use '+' with str | None and str"
neg optional_assign_one_branch "cannot use '+' with str | None and str"
neg optional_assign_elif_no_else "cannot use '+' with str | None and str"
neg optional_assign_call "cannot use '+' with str | None and str"
neg optional_assign_after_loop "cannot use '+' with str | None and str"
neg optional_assign_loop_head "cannot use '+' with str | None and str"
neg optional_assign_try "cannot use '+' with str | None and str"
neg optional_assign_branch_empty "cannot use '+' with str | None and str"
neg optional_assign_nested_leave "cannot use '+' with str | None and str"
neg optional_assign_ended "cannot use '+' with str | None and str"
neg optional_assign_int_branch "cannot use '+' with int | None and str"
neg optional_assign_int_narrowed "cannot use '+' with int and str"
neg optional_assign_derived "the assigned value has type None, but str is expected"
neg union_with_none "a union cannot hold None together with two or more other types"
neg foreign_runtime_decl "tomato_* functions belong to the runtime and are not part of the language; use the std module that wraps it"
neg type_mismatch "cannot use '+' with int and str"
neg dict_key_no_hash "'Point' has no method marked @hash, so it cannot be a dict key or set element"
neg dict_key_eq_only "'Point' has a method marked @eq but none marked @hash"
neg dict_key_list "a list can change, so it cannot be a dict key or set element"
neg set_elem_set "a set can change, so it cannot be a dict key or set element"
neg dict_key_union_list "a list can change, so it cannot be a dict key or set element"
neg dict_key_iface_no_hash "values cannot be a dict key or set element: the class 'Sq' implements it but has no method marked @hash"
neg dict_key_optional_no_hash "'Point' has no method marked @hash, so it cannot be a dict key or set element"
neg dict_key_function "a value of type fn(int) -> int cannot be a dict key or set element"
neg internal_helper_name "the function '_cast' is not defined"
neg hash_of_list "hash() cannot take a value of type list[int]"
neg hash_bad_signature "must take nothing besides self and return an int"
neg generic_keyword_args "keyword arguments are not supported when creating an object"
neg clock_args "clock() takes no arguments"
neg fixed_range "300 does not fit in uint[length=8]"
neg int_to_int64 "argument 1 of 'id64' (the parameter 'a') has type int, but int[length=64] is expected"
neg float_length_32 "float has no length"
neg float_length_key "float has no length"
neg float_length_call "float has no length"
neg float_length_type_arg "float has no length"
neg unknown_name "name 'nothing' is not defined"
neg private_field "the field 'x' is private to class 'C'"
neg const_field "the const field 'x' cannot be changed after the object is created"
neg bad_argument "argument 1 of 'f' (the parameter 'a') has type str, but int is expected"
neg bad_return "the returned value has type str, but int is expected"
neg bytes_plus_text "cannot use '+' with bytes and str"
neg bytes_literal_non_ascii "a bytes literal holds only ASCII characters, and 'é' is not one"
neg bytes_literal_hex_escape "a \\x escape in a bytes literal needs two hex digits"
neg bytes_of_text "bytes() cannot take text, because text has no single byte form"
neg bytes_no_method "bytes has no method 'upper'"
neg bytes_in_text_left "'in' with bytes needs an int (a byte) or bytes on its left, but this is str"
neg bytes_item_assign "bytes cannot be changed: make a new value"
neg bytes_literal_capital_b "a bytes literal starts with a lower case b, not B"
neg bytearray_text_item "the assigned item has type str, but int is expected"
neg bytearray_no_method "'bytearray' has no method 'upper'"
neg bytearray_bytes_mix "the value has type bytearray, but bytes is expected"
neg bytearray_private_field "the field 'n' is private to class 'bytearray.bytearray'"
neg bytearray_private_buffer "the field 'buf' is private to class 'bytearray.bytearray'"
neg bytearray_private_method "the method '_room' is private to class 'bytearray.bytearray'"
neg bytearray_private_text "the method 'text' is private to class 'bytearray.bytearray'"
neg catch_name_after_try "the name 'e' belongs to a catch block that has ended, so it has no value here"
neg catch_name_in_loop "the name 'e' belongs to a catch block that has ended, so it has no value here"
neg trig_needs_angle "argument 1 of 'sin' (the parameter 'a') has type float, but math.Angle is expected"
neg math_pow_moved "math has no pow: write base ** exponent"
neg math_abs_moved "is built in, and math no longer has its own"
neg math_max_qualified "is built in, and math no longer has its own"
neg math_pow_aliased "math has no pow: write base ** exponent"
neg datetime_static_method "the datetime module makes these values with free functions, not methods"
neg testing_run_all_private "module 'testing' does not export '_run_all'"
neg value_toml_builder_gone "module 'toml' has no 'table'"
neg json_class_gone "module 'json' has no 'Json'"
neg dead_range_literal "300 does not fit in uint[length=8]"
neg wrong_type_in_branch "the assigned value has type str, but int is expected"
neg bad_assign "the assigned value has type str, but int is expected"
neg constant_division_by_zero "the divisor is the constant 0"
neg dead_constant_division "the divisor is the constant 0"
neg dead_fixed_width_overflow "does not fit in int[length=8]"
neg keyword_twice "the argument 'a' of 'f' is given twice"
neg keyword_unknown "'f' has no parameter named 'b'"
neg too_many_arguments "'f' takes 1 argument, but 2 given"
neg union_wrong_member "has type float, but int | str is expected"
neg union_narrowed_assign "is known to be int inside this check"
neg is_int_values "cannot use 'is' with int and int"
neg is_float_literal "cannot use 'is' with float and float"
neg is_text_values "cannot use 'is not' with str and str"
neg is_tuple_values "cannot use 'is' with tuple[int] and tuple[int]"
neg is_unrelated_classes "they can never be the same object"
neg is_unrelated_lists "cannot use 'is' with list[int] and list[str]"
neg is_optional_number "cannot use 'is' with int | None and int | None"
neg is_union_values "cannot use 'is' with int | str and int | str"
neg is_number_never_none "a value of type int is never None, so it cannot be compared with None"
neg is_not_narrowed_assign "is known to be int inside this check"
neg is_not_exit_assign "is known to be int after the check above"
neg is_class_union_assign "'u' is known to be Animal inside this check"
neg is_class_wrong_field "'Dog' has no field 'lives'"
neg is_class_else_not_narrowed "'Animal' has no field 'tricks'"
neg is_class_field_not_narrowed "'Animal' has no field 'tricks'"
neg is_tuple_unknown "this type is not supported here"
neg is_optional_not_narrowed_else "cannot use '+' with str | None and str"
neg tuple_append "a tuple cannot be changed"
neg tuple_assign "a tuple cannot be changed"
neg non_bool_condition "a condition has type int, but bool is expected"
neg sync_input "input() is async, so it must be awaited"
neg sync_sleep "sleep() is async, so it must be awaited"
neg async_call_without_await "'work' is async, so it must be awaited or started"
neg async_unstarted_index "'work' is async, so it must be awaited or started"
neg async_unstarted_after_start "'work' is async, so it must be awaited or started"
neg async_unstarted_constructor "'work' is async, so it must be awaited or started"
neg await_outside_async "'await' can only be used inside an async function"
neg generic_no_type "'Box' is generic, so it needs its type arguments: Box[T]"
neg generic_cannot_infer "cannot tell what T is in this call of 'Stack'"
neg generic_wrong_item "argument 1 of 'put' (the parameter 'item') has type str, but int is expected"
neg generic_mixed_items "a list item has type str, but int is expected"
neg generic_six_params "a class or function takes at most five type parameters"
neg cache_one_type "'Cache' takes 2, 3, 4 or 5 type arguments, but 1 given"
neg cache_wrong_key "argument 2 of 'set' (the parameter 'k2') has type int, but str is expected"
neg await_non_task "only a task can be awaited, but this is int"
neg await_in_conditional "an await cannot be in either value of a conditional expression"
neg async_init "cannot be async"
neg invert_on_text "cannot use '~' on str"
neg neg_on_list "cannot use '-' on list[int]"
neg neg_without_marker "cannot use '-' on 'Box' objects"
neg neg_marker_arguments "the @neg method 'flip' must take nothing besides self and return the result"
neg neg_marker_no_result "the @neg method 'flip' must take nothing besides self and return the result"
neg rmul_without_marker "add a method marked @rmul to 'Box'"
neg sorted_no_lt "add a method marked @lt to 'Box'"
neg min_no_lt "add a method marked @lt to 'Box'"
neg sum_no_add "add a method marked @add to 'Box'"
neg sort_method_no_lt "sort() needs a list of numbers or text, or of objects of a class with a method marked @lt"
neg rmul_marker_arguments "the @rmul method 'times' must take exactly one argument besides self"
neg rmul_wrong_left "the left operand of * has type float, but int is expected"
neg set_item_without_marker "objects cannot be assigned by index"
neg frozen_item_assign "'bitarray.frozenbitarray' objects cannot be assigned by index"
neg import_builtin_part "cannot find the module 'sorting'"
neg mixed_bit_types "the right operand of & has type bitarray.frozenbitarray"
neg frozen_bits_field "the field 'bits' is private to class 'bitarray.frozenbitarray'"
neg async_arg_of_plain_call "'f' is async, so it must be awaited or started"
neg gather_no_results "gather() gives the results of the tasks, but these tasks give none"
neg generic_async_arg_not_started "'f' is async, so it must be awaited or started"
neg async_override_mismatch "must take and return the same types"
neg for_async_iter "needs async for"
neg fn_arity "takes 1 argument, but 2 given"
neg fn_argtype "fn(str) -> str, but fn(int) -> int is expected"
neg fn_capture "cannot use the variable 'k'"
neg fn_equal "cannot use '==' with fn(int) -> int"
neg fn_printit "cannot be printed"
neg fn_sortboth "not both"
neg fn_sortkey "key= needs a function of one int item"
neg fn_maptype "map() needs a function of one str item"
neg fn_lamnoctx "a lambda needs to know its parameter types"
neg list_equal_objects "cannot use '==' on list[Dot]"
neg list_equal_types "cannot use '==' with list[int] and list[str]"
neg list_pop_args "pop() takes at most 1 argument"
neg list_extend_type "a list item has type str, but int is expected"
neg tuple_pop "a tuple cannot be changed, so it has no 'pop'"
neg fstring_text_sign "a format spec for text cannot have a sign"
neg fstring_text_comma "a format spec for text cannot have a ','"
neg fstring_text_number_type "the format type 'd' is for numbers, but this value is text"
neg fstring_number_text_type "the format type 's' is for text, but this value is int"
neg fstring_int_precision "a format spec for an int cannot have a precision unless its type is f, e or g"
neg fstring_float_whole_type "the format type 'd' is for whole numbers, but this value is float"
neg fstring_bool_spec "a format spec needs a text, an int or a float, but this value is bool"
neg fstring_list_spec "a format spec needs a text, an int or a float, but this value is list[int]"
neg round_bad_type "round() takes an int or a float, but this is str"
neg round_no_args "round() takes a number and optionally ndigits"
neg round_three_args "round() takes a number and optionally ndigits"
neg divmod_float "argument 1 of 'divmod' (the parameter 'a') has type float, but int is expected"
neg any_ints "a list item has type int, but bool is expected"
neg zfill_missing_width "'zfill' needs a value for 'width'"
neg center_bad_fill "argument 2 of 'center' (the parameter 'fillchar') has type int, but str is expected"
neg text_no_such_method "text has no method 'zfilll'"
neg type_arg_count "'list' does not take several types here"
neg type_in_unknown "this type is not supported here"
neg assert_not_bool "a condition has type int, but bool is expected"
neg assert_tuple "a condition has type tuple[bool, str], but bool is expected"
neg assert_message_not_text "argument 1 of AssertionError has type int, but str is expected"
neg test_on_async "is marked @test.waits, but it is async, and async tests are not supported yet" test
neg test_with_parameter "is marked @test.adds, so it must take no parameters and return nothing" test
neg test_with_result "is marked @test.adds, so it must take no parameters and return nothing" test
neg duplicate_test_name "'adds' is defined twice in module 'main'" test
neg test_none_marked "no function is marked @test" test
neg test_bare_repeated "'one' and 'two' are both marked @test" test
neg entry_main_repeated "'first' and 'second' are both marked @main"
neg entry_dotted_repeated "'loud' and 'shout' are both marked @greet.loud" greet
neg entry_group_with_input "the function 'loud' is marked @greet.loud, and the entry 'greet' runs several functions, so it must take no inputs" greet
neg entry_group_async "the function 'late' is marked @greet.late, and the entry 'greet' runs several functions, so it must take no inputs and cannot be async" greet
neg entry_group_result "an entry point (a function marked with @main or similar) cannot return a value" greet
neg entry_dotted_unmatched "no function is marked @greet.whisper" greet.whisper
neg entry_dotted_unmatched_test "no function is marked @test.missing" test.missing
neg entry_marker_dot_end "expected a name" greet
neg import_as_original_name "'math' is imported as 'm' in this file, so write m"
neg import_as_module_not_bound "name 'math' is not defined"
neg from_import_as_original_name "'sqrt' is imported as 'root' in this file, so write root"
neg import_as_same_name_twice "the name 'm' is already used by the import of the module 'math' on line 1"
neg from_import_as_same_name_twice "'f' is defined twice in module 'main'"
neg import_as_missing_name "expected a name, but found the end of the line"
neg from_import_as_unknown_name "module 'math' has no 'nope'"
neg import_as_unknown_member "the module 'math' (imported as 'm') has no 'nope'"
neg import_as_unknown_module "cannot find the module 'nomodule'"
neg import_as_list "expected the end of the line, but found ','"
neg entry_reserved_bench "'@bench' uses a name the language reserves for its own markers"
neg entry_reserved_example "'@example' uses a name the language reserves for its own markers"
neg entry_reserved_setup "'@setup' uses a name the language reserves for its own markers"
neg entry_reserved_teardown "'@teardown' uses a name the language reserves for its own markers"
neg entry_reserved_deprecated "'@deprecated' uses a name the language reserves for its own markers"
neg entry_reserved_dotted "'@bench.sort' uses a name the language reserves for its own markers"
neg entry_reserved_operator_dotted "'@add.fast' uses a name the language reserves for its own markers"
neg entry_reserved_main_dotted "'@main.extra' uses a name the language reserves for its own markers"
neg entry_reserved_init_dotted "'@init.fast' uses a name the language reserves for its own markers"
neg entry_reserved_hash_dotted "'@hash.cache' uses a name the language reserves for its own markers"
# every reserved name, dotted, is refused at the top level (D113a), and each operator name bare too (E96)
t_reserved_all() {
  bad_names=""
  for n in bench example setup teardown deprecated main init add sub mul div floordiv mod pow eq lt le gt ge str iter len get slice contains reversed static bitarray set bitand bitor bitxor invert neg rmul hash; do
    printf '@%s.x\ndef f():\n    print(1)\n\n@main\ndef main():\n    pass\n' "$n" > "$work/res.tom"
    msg="$("$c1" "$work/res.tom" main std/ 2>&1 >/dev/null)"
    case "$msg" in *"'@$n.x' uses a name the language reserves"*) ;; *) bad_names="$bad_names $n";; esac
  done
  [ -z "$bad_names" ] && ok "every reserved marker name is refused when dotted" || bad "every reserved marker name is refused when dotted" "not refused:$bad_names"
}
spawn t_reserved_all

# ---- input --------------------------------------------------------------------------------------------------------------
t_input() {
  f="$1"; n="$(basename "$f" .tom)"
  "$c1" "$f" main std/ > "$work/i.ll" 2> "$work/e" && clang -O1 -w -o "$work/i" "$work/i.ll" "$rt_o" -pthread -lm || { bad "input $n" "did not build: $(cat "$work/e")"; return; }
  "$work/i" < "tests/input/$n.in" > "$work/o" 2>&1
  if cmp -s "$work/o" "tests/input/$n.out"; then ok "input $n"; else bad "input $n" "$(diff "$work/o" "tests/input/$n.out" | head -6)"; fi
  if [ -n "$have_js" ]; then
    tjsc site/wasm run "$f" "tests/input/$n.in" > "$work/js.out" 2> "$work/js.err"
    if [ "$(cat "$work/js.out" "$work/js.err" | grep -v '^~rc ')" = "$(cat "tests/input/$n.out")" ]; then ok "wasm input $n"; else bad "wasm input $n" "$(cat "$work/js.out" "$work/js.err" | head -6)"; fi
  fi
}
section "== input (tests/input: the file NAME.in is the standard input, NAME.out the whole output) =="
for f in tests/input/*.tom; do spawn t_input "$f"; done

# The writer leaves a partial line in the pipe while a socket exchange and an input timeout run. The cancelled
# reader must leave that partial line for the next waiter; a second buffered line and EOF must also be delivered.
t_input_concurrent() {
  "$c1" tests/input_concurrent.tom main std/ > "$work/i.ll" 2> "$work/e" && clang -O1 -w -o "$work/i" "$work/i.ll" "$rt_o" -pthread -lm || { bad "input overlaps I/O" "did not build: $(cat "$work/e")"; return; }
  start_httpd || { bad "input overlaps I/O" "test server did not build"; return; }
  (printf 'par'; i=0; while ! grep -q 'timed out' "$work/o" 2>/dev/null && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done; printf 'tial\nnext\n') | "$work/i" "http://127.0.0.1:$port" > "$work/o" 2>&1
  kill "$httpd_pid" 2>/dev/null
  # The request and socket may finish in either order, but both must finish before the timeout and input.
  first="$(sed -n '1,2p' "$work/o" | sed 's/^first? //' | sort)"
  rest="$(sed -n '3,$p' "$work/o")"
  check "input overlaps I/O" "$(printf 'http 200\nreceived socket')
timed out
second? line: partial
next: next
end" "$first
$rest"
}
spawn t_input_concurrent

t_input_timer() {
  "$c1" tests/input_timer.tom main std/ > "$work/i.ll" 2> "$work/e" && clang -O1 -w -o "$work/i" "$work/i.ll" "$rt_o" -pthread -lm || { bad "input overlaps a timer without network" "did not build: $(cat "$work/e")"; return; }
  (printf 'par'; i=0; while ! grep -q 'timed out' "$work/o" 2>/dev/null && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done; printf 'tial\n') | "$work/i" > "$work/o" 2>&1
  check "input overlaps a timer without network" "first? timed out
second? line: partial" "$(cat "$work/o")"
}
spawn t_input_timer

t_input_fair() {
  "$c1" tests/input_fair.tom main std/ > "$work/i.ll" 2> "$work/e" && clang -O1 -w -o "$work/i" "$work/i.ll" "$rt_o" -pthread -lm || { bad "input with zero sleeps" "did not build: $(cat "$work/e")"; return; }
  (printf 'ready\npar'; i=0; while ! grep -q 'timed out' "$work/o" 2>/dev/null && [ "$i" -lt 200 ]; do sleep 0.05; i=$((i + 1)); done; printf 'tial\n') | "$work/i" > "$work/o" 2>&1
  check "input with zero sleeps" "first? got ready False
waiting? timed out False
next? line partial" "$(cat "$work/o")"
}
spawn t_input_fair

t_input_traffic() {
  "$c1" tests/input_traffic.tom main std/ > "$work/i.ll" 2> "$work/e" && clang -O1 -w -o "$work/i" "$work/i.ll" "$rt_o" -pthread -lm || { bad "input with socket traffic" "did not build: $(cat "$work/e")"; return; }
  # an endless socket exchange must not keep a waiting input from a line that is already there
  out="$(printf 'ready\n' | "$work/i" 2>&1)"
  check "input with socket traffic" "ready? line ready" "$out"
}
spawn t_input_traffic

t_input_ask() {
  "$c1" tests/input_ask.tom main std/ > "$work/i.ll" 2> "$work/e" && clang -O1 -w -o "$work/i" "$work/i.ll" "$rt_o" -pthread -lm || { bad "input asks last" "did not build: $(cat "$work/e")"; return; }
  # with no answer in the pipe, the host is asked (exit 75) only after the task that was due has printed
  out="$(TOMATO_INPUT_ASK=1 "$work/i" < /dev/null 2>&1; echo "rc=$?")"
  check "input asks last" "tick
ready? rc=75" "$out"
}
spawn t_input_ask

# ---- error ids ----------------------------------------------------------------------------------------------------------
t_error_templates() { :; }   # ported (dev/tests_misc.tom): dev/test.tom runs it, never this bridge
# sys.version() is a literal in std/sys.tom (and its copy for the website) that the release script's bump step rewrites: it must say what VERSION says
t_sys_version() {
  v="$(cat VERSION)"
  wrong=""
  for f in std/sys.tom site/wasm/std/sys.tom; do
    got="$(awk '/^export def version\(\)/ { inside = 1; next } inside && /return / { gsub(/^[^\047]*\047|\047.*$/, ""); print; exit }' "$f")"
    [ "$got" = "$v" ] || wrong="$wrong $f says '$got' but VERSION says '$v';"
  done
  [ -z "$wrong" ] && ok "sys.version() says what VERSION says" || bad "sys.version() says what VERSION says" "$wrong"
}
t_errors_append_only() {   # from 1.0.0 on the first N lines of std/errors.txt (N and their sha256 in std/errors_frozen.txt) never change (dev/freeze_errors.tom)
  read -r n want < std/errors_frozen.txt
  got="$(if [ "$n" = 0 ]; then printf '' ; else head -n "$n" std/errors.txt; fi | { shasum -a 256 2>/dev/null || sha256sum; } | cut -d' ' -f1)"
  [ "$got" = "$want" ] && ok "std/errors.txt keeps its frozen lines (append-only after 1.0)" || bad "std/errors.txt keeps its frozen lines (append-only after 1.0)" "std/errors.txt is append-only after 1.0: one of its first $n lines changed or moved. Add new errors at the end; to retire one, leave a tombstone line instead of editing or deleting it."
}
t_error_raises() {
  missing="$(awk '
    NR == FNR { classes[NR] = $1; next }
    (/raise [A-Z][[:alnum:]_]*\(/ || /return [A-Z][[:alnum:]_]*Error\(/) && !/^ *#/ {   # (a function that makes an error returns it)
      line = $0
      sub(/^.*(raise|return) /, "", line)
      sub(/\(.*/, "", line)
      if (!match($0, /\047E[0-9]+\047\)$/) || classes[substr($0, RSTART + 2, RLENGTH - 4) + 0] != line)
        print FILENAME ":" FNR ": " $0
    }' std/errors.txt std/*.tom std/builtin/*.tom)"
  [ -z "$missing" ] && ok "standard-library raises have IDs for their classes" || bad "standard-library raises have IDs for their classes" "$missing"
}
t_builtin_folder() { # every file of std/builtin/ is a part of the built-ins or a module found there (builtin_parts and builtin_modules
  # in the compiler), and the website loads it (TomatoWasm.STD in site/wasm/tomato.js)
  names="$(sed -n -e '/^def builtin_parts()/,/return/p' -e '/^def builtin_modules()/,/return/p' compiler/src/compiler.tom | sed -n 's/^ *return \[//p' | tr -d "]',")"
  missing=""
  for f in std/builtin/*.tom; do
    n="$(basename "$f" .tom)"
    case " $(echo $names) " in *" $n "*) ;; *) missing="$missing $f(not named in compiler.tom)";; esac
    grep -q "\"builtin/$n\"" site/wasm/tomato.js || missing="$missing $f(not in TomatoWasm.STD)"
  done
  for n in $names; do [ -f "std/builtin/$n.tom" ] || missing="$missing std/builtin/$n.tom(missing)"; done
  [ -z "$missing" ] && ok "std/builtin/ matches the compiler's list and the website's" || bad "std/builtin/ matches the compiler's list and the website's" "$missing"
}
t_std_modules() { # std_modules() in the compiler (the help of "cannot find the module") lists every module of std/
  names="$(sed -n '/^\(export \)\{0,1\}def std_modules()/,/return/p' compiler/src/modnames.tom | sed -n 's/^ *return \[//p' | tr -d "]',")"
  have="$(ls std/*.tom std/builtin/bitarray.tom std/builtin/bytearray.tom | sed 's#.*/##; s#\.tom$##' | sort | tr '\n' ' ')"
  [ "$(echo $names | tr ' ' '\n' | sort | tr '\n' ' ')" = "$have" ] && ok "std_modules lists the modules of std/" || bad "std_modules lists the modules of std/" "compiler: $names / std: $have"
}
t_reserved_names() { # std/reserved.txt (D115a): the one published list of the module names std has or keeps, against the compiler's copy and the files
  bad_list=""
  names="$(grep -v '^#' std/reserved.txt | awk 'NF { print $1 }' | sort | tr '\n' ' ')"
  have_std="$(grep -v '^#' std/reserved.txt | awk '$2 == "std" { print $1 }' | sort | tr '\n' ' ')"
  planned="$(grep -v '^#' std/reserved.txt | awk '$2 == "planned" { print $1 }' | sort | tr '\n' ' ')"
  extra="$(grep -v '^#' std/reserved.txt | awk 'NF && $2 != "std" && $2 != "planned" { print $1 ":" $2 }' | tr '\n' ' ')"
  [ -z "$extra" ] || bad_list="$bad_list a line of std/reserved.txt has a status other than std or planned: $extra;"
  [ "$(echo $names | tr ' ' '\n' | uniq -d)" = "" ] || bad_list="$bad_list a name is listed twice: $(echo $names | tr ' ' '\n' | uniq -d | tr '\n' ' ');"
  files="$(ls std/*.tom std/builtin/bitarray.tom std/builtin/bytearray.tom | sed 's#.*/##; s#\.tom$##' | sort | tr '\n' ' ')"
  [ "$have_std" = "$files" ] || bad_list="$bad_list the names marked std are not the modules of std/ (list: $have_std / files: $files);"
  for n in $planned; do
    { [ -e "std/$n.tom" ] || [ -e "std/builtin/bitarray.tom" -a "$n" = bitarray ]; } && bad_list="$bad_list $n is marked planned but std has the module (mark it std);"
    if find tests examples -name "$n.tom" | grep -q .; then bad_list="$bad_list a file $n.tom in tests/ or examples/ has a reserved name (it would shadow the module std may add);"; fi
    if sed '/^t_cli_reserved_seeds()/,/^}/d' tests/run.sh | grep -q "src/$n\.tom\|acme.example/$n\""; then bad_list="$bad_list tests/run.sh builds a seed fixture with the reserved name $n;"; fi
  done
  comp="$(sed -n '/^export def std_modules()/,/return/p;/^export def planned_modules()/,/return/p' compiler/src/modnames.tom | sed -n 's/^ *return \[//p' | tr -d "]'," | tr ' ' '\n' | sort | tr '\n' ' ')"
  [ "$(echo $comp)" = "$(echo $names)" ] || bad_list="$bad_list compiler/src/modnames.tom lists other names than std/reserved.txt (compiler: $(echo $comp) / file: $(echo $names));"
  [ -z "$bad_list" ] && ok "std/reserved.txt: the reserved names match the compiler's list and the files" || bad "std/reserved.txt: the reserved names match the compiler's list and the files" "$bad_list"
}
t_module_names() { # a project file with the name of a std module warns (once for each name), and a file with a planned name does not (D115a)
  d="$work/mn"; mkdir -p "$d"
  printf 'export def hello() -> str:\n    return "mine"\n' > "$d/json.tom"
  printf 'export def q() -> int:\n    return 1\n' > "$d/queue.tom"
  printf 'import json\nfrom json import hello\nimport queue\n\n@main\ndef main():\n    print(json.hello(), hello(), queue.q())\n' > "$d/shadow.tom"
  "$c1" "$d/shadow.tom" main std/ > "$work/mn.ll" 2> "$work/mn.err"; grep '^;! ' "$work/mn.ll" | sed 's/^;! //' >> "$work/mn.err"
  check "module names: a file with a std module's name warns once, naming both" "warning: the file json.tom of this project shadows the standard module 'json'
 --> $d/shadow.tom:1:8
  |
1 | import json
  |        ^^^^
  = help: importing 'json' gets the file, not the standard library's module; rename the file to get the standard one
  = help: to keep the file on purpose, write '# allow: module-shadow' on the import line" "$(cat "$work/mn.err")"
  printf 'import json  # allow: module-shadow\nimport queue\n\n@main\ndef main():\n    print(json.hello(), queue.q())\n' > "$d/quiet.tom"
  "$c1" "$d/quiet.tom" main std/ > "$work/mn.ll" 2> "$work/mn.err"; grep '^;! ' "$work/mn.ll" | sed 's/^;! //' >> "$work/mn.err"
  check "module names: # allow: module-shadow silences it, and a planned name (queue) never warns" "" "$(cat "$work/mn.err")"
  printf 'import json as j\n\n@main\ndef main():\n    print(j.hello())\n' > "$d/aliased.tom"
  "$c1" "$d/aliased.tom" main std/ > "$work/mn.ll" 2> "$work/mn.err"; grep '^;! ' "$work/mn.ll" | sed 's/^;! //' | head -1 >> "$work/mn.err"
  check "module names: an alias does not hide the shadowing" "warning: the file json.tom of this project shadows the standard module 'json'" "$(cat "$work/mn.err")"
  printf 'import json\nexport def x() -> str:\n    return json.hello()\n' > "$d/uses_json.tom"
  printf 'import json\nimport uses_json\n\n@main\ndef main():\n    print(json.hello(), uses_json.x())\n' > "$d/two_files.tom"
  "$c1" "$d/two_files.tom" main std/ > "$work/mn.ll" 2> "$work/mn.err"; grep -c '^;! warning: the file json.tom' "$work/mn.ll" > "$work/mn.count"
  check "module names: the warning comes once for each name in a build, though two files import it" "1" "$(cat "$work/mn.count")"
}
t_unstable_features() { # the unstable list (D121a): compiler/src/unstable.tom against section 1 of docs/provisional.md, and the warning in a project
  bad_list=""
  ids="$(sed -n "s/^ *'\(U[0-9][0-9]*\)|.*/\1/p" compiler/src/unstable.tom | tr '\n' ' ')"
  doc_ids="$(grep '^| U[0-9][0-9]* |' docs/provisional.md | awk -F'|' '{ gsub(/ /, "", $2); print $2 }' | tr '\n' ' ')"
  [ -n "$ids" ] || bad_list="$bad_list compiler/src/unstable.tom has no rows;"
  [ "$ids" = "$doc_ids" ] || bad_list="$bad_list the ids differ (unstable.tom: $ids/ docs/provisional.md section 1: $doc_ids);"
  [ "$(echo $ids | tr ' ' '\n' | sort | uniq -d)" = "" ] || bad_list="$bad_list an id is listed twice in unstable.tom;"
  count="$(echo $ids | wc -w | tr -d ' ')"
  grep -q "^\*\*$count features\.\*\* " docs/provisional.md || bad_list="$bad_list docs/provisional.md does not say '**$count features.**' at the head of section 1;"
  grep -q "^1\. \*\*$count rows stay provisional\*\*" docs/provisional.md || bad_list="$bad_list docs/provisional.md does not say '$count rows stay provisional' in its introduction;"
  # a name that means a use: `module.name` (a std export), `@name` (U5: a method marker the parser takes, and the table row names it) or `start` (U6)
  for row in $(sed -n "s/^ *'\(U[0-9][0-9]*|[^|]*|[^|]*\)|.*/\1/p" compiler/src/unstable.tom | tr ' ' '_'); do
    id="${row%%|*}"; keys="${row##*|}"
    docrow="$(grep "^| $id |" docs/provisional.md | awk -F'|' '{ print $3 }')"
    changes="$(grep "^| $id |" docs/provisional.md | awk -F'|' '{ print $4 }')"
    for key in $(echo "$keys" | tr ',' ' '); do
      case "$key" in
        @*) case "$changes" in *"$key"*) ;; *) bad_list="$bad_list $id lists $key but the 'what may change' column of its row in docs/provisional.md does not name it;" ;; esac
            grep -q "'${key#@}'" compiler/src/parser.tom || bad_list="$bad_list $key is not a marker name of compiler/src/parser.tom;" ;;
        start) [ "$id" = U6 ] || bad_list="$bad_list only U6 is the use of start;"
               grep -q "t.text == 'start'" compiler/src/parser.tom || bad_list="$bad_list the parser no longer reads start;" ;;
        *) case "$docrow" in *"${key##*.}"*) ;; *) bad_list="$bad_list $id lists $key but the feature column of its row in docs/provisional.md does not name ${key##*.};" ;; esac
           grep -q "^export \(async \)\{0,1\}\(class\|def\) ${key##*.}\b" "std/${key%%.*}.tom" || bad_list="$bad_list $key is not exported by std/${key%%.*}.tom;" ;;
      esac
    done
  done
  [ -z "$bad_list" ] && ok "the unstable list: compiler/src/unstable.tom and docs/provisional.md agree" || bad "the unstable list: compiler/src/unstable.tom and docs/provisional.md agree" "$bad_list"
  # a file of the project warns (once for the feature, naming its own line), a project file with the name of the module does not (it is its own code)
  d="$work/us"; mkdir -p "$d"
  printf 'from random import Random, choice\nexport def pick(xs: list[int]) -> int:\n    return choice(Random(1), xs)\n' > "$d/helper.tom"
  printf 'import helper\nfrom helper import pick\n\n@main\ndef main():\n    print(pick([1]), helper.pick([2]))\n' > "$d/app.tom"
  "$c1" "$d/app.tom" main std/ > "$work/us.ll" 2> "$work/us.err"; grep '^;! ' "$work/us.ll" | sed 's/^;! //' >> "$work/us.err"
  check "unstable list: a project file that imports a feature warns, at its own line" "warning: 'choice' is an unstable feature (U4, random.choice, random.shuffle and random.sample)
 --> $d/helper.tom:1:28
  |
1 | from random import Random, choice
  |                            ^^^^^^
  = help: it may change in any release, a patch release included: they may become methods, such as rng.choice(items)
  = help: see docs/provisional.md; to use it anyway and hide this, write '# allow: unstable' on this line" "$(cat "$work/us.err")"
  mkdir -p "$d/own"
  printf 'export def choice(xs: list[int]) -> int:\n    return xs[0]\n' > "$d/own/random.tom"
  printf 'import random\n\n@main\ndef main():\n    print(random.choice([4]))\n' > "$d/own/app.tom"
  "$c1" "$d/own/app.tom" main std/ > "$work/us.ll" 2> "$work/us.err"; grep '^;! ' "$work/us.ll" | sed 's/^;! //' | grep -c 'unstable feature' > "$work/us.count"
  check "unstable list: a project file named like the module is its own code, not the unstable function" "0" "$(cat "$work/us.count")"
}
t_cli_unstable() { # `tomato run` shows the warning, then the program runs; --no-warnings, TOMATO_WARNINGS=off and # allow: unstable hide it; the repl never shows it
  cli_setup
  printf 'from itertools import progress_bar\n\n@main\ndef main():\n    for i in progress_bar([1, 2], "", 4):\n        print(i)\n' > "$work/ub.tom"
  check "unstable feature: a warning is shown on stderr, then the program runs" "warning: 'progress_bar' is an unstable feature (U3, the text progress_bar draws)
 --> $work/ub.tom:1:23
  |
1 | from itertools import progress_bar
  |                       ^^^^^^^^^^^^
  = help: it may change in any release, a patch release included: the line the bar draws may change, for example to show the speed and the time left
  = help: see docs/provisional.md; to use it anyway and hide this, write '# allow: unstable' on this line
1
2" "$($t run "$work/ub.tom" 2>&1 >/dev/null | sed -n 1,7p; $t run "$work/ub.tom" 2>/dev/null)"
  check "unstable feature: the warning does not change the exit status" "0" "$($t run "$work/ub.tom" > /dev/null 2>&1; echo $?)"
  check "unstable feature: --no-warnings hides it" "" "$($t run "$work/ub.tom" --no-warnings 2>&1 >/dev/null | grep unstable)"
  check "unstable feature: TOMATO_WARNINGS=off hides it" "" "$(TOMATO_WARNINGS=off $t run "$work/ub.tom" 2>&1 >/dev/null | grep unstable)"
  sed 's/^from itertools import progress_bar$/&  # allow: unstable/' "$work/ub.tom" > "$work/ub2.tom"
  check "unstable feature: # allow: unstable on the import line hides it" "" "$($t run "$work/ub2.tom" 2>&1 >/dev/null | grep unstable)"
  check "unstable feature: the repl does not show it" "1" "$(printf 'from itertools import progress_bar\nprint(1)\n:quit\n' | $t repl 2>&1)"
}
t_deprecated() { # the deprecation warning (D129a): compiler/src/deprecated.tom against std and the table in docs/errors.md, and the text of the warning
  bad_list=""
  rows="$(sed -n "s/^ *'\([^'|]*|[^'|]*|[^'|]*\)',*.*/\1/p" compiler/src/deprecated.tom)"
  real=""
  for row in $rows; do
    name="${row%%|*}"; module="${name%%.*}"; item="${name#*.}"
    case "$module" in
      deprecated_fixture|deprecated_fixture_module)   # test-only: a file of tests/deprecated stands for a std module
        [ -f "tests/deprecated/$module.tom" ] || bad_list="$bad_list the fixture module tests/deprecated/$module.tom is missing;"
        [ "$item" = "$name" ] || grep -q "^export \(class\|def\|const\) $item\b" "tests/deprecated/$module.tom" || bad_list="$bad_list $name is not exported by tests/deprecated/$module.tom;" ;;
      *) real="$real $row"
         [ -f "std/$module.tom" ] || bad_list="$bad_list $name: there is no std module $module;"
         [ "$item" = "$name" ] || grep -q "^export \(class\|def\|const\|async def\) $item\b" "std/$module.tom" || bad_list="$bad_list $name is not exported by std/$module.tom;" ;;
    esac
    case "$row" in *"|1."*"|"*) ;; *) bad_list="$bad_list the row of $name does not give a version (1.N) as its second field;" ;; esac
  done
  # the table "Deprecated names" of docs/errors.md (rows `| `name` | 1.N | use |`) has the same names and versions as the real rows
  have="$(for row in $real; do echo "${row%|*}"; done | sort | tr '\n' ' ')"
  doc="$(grep '^| `[^`]*` | 1\.[0-9]' docs/errors.md | awk -F'|' '{ gsub(/[ `]/, "", $2); gsub(/ /, "", $3); print $2 "|" $3 }' | sort | tr '\n' ' ')"
  [ "$have" = "$doc" ] || bad_list="$bad_list the rows of compiler/src/deprecated.tom ($have) and the table Deprecated names in docs/errors.md ($doc) differ;"
  [ -z "$bad_list" ] && ok "the deprecated list: compiler/src/deprecated.tom names existing items and agrees with docs/errors.md" || bad "the deprecated list: compiler/src/deprecated.tom names existing items and agrees with docs/errors.md" "$bad_list"
  # no real std name is deprecated yet when no row is real; the fixture rows are the only ones the compiler warns for here
  for n in use module allow quiet; do
    "$c1" "tests/deprecated/$n.tom" main std/ > "$work/dp.ll" 2> "$work/dp.out"
    grep '^;! ' "$work/dp.ll" | sed 's/^;! //' >> "$work/dp.out"
    if cmp -s "$work/dp.out" "tests/deprecated/$n.out"; then ok "deprecation warning: $n"; else bad "deprecation warning: $n" "$(diff "$work/dp.out" "tests/deprecated/$n.out" | head -6)"; fi
  done
}
t_cli_deprecated() { # `tomato run` shows the warning and runs the program; --no-warnings, TOMATO_WARNINGS=off and # allow: deprecated hide it
  cli_setup
  cp tests/deprecated/deprecated_fixture.tom tests/deprecated/use.tom "$work/"
  check "deprecated name: a warning is shown on stderr, then the program runs (exit status 0)" "warning: 'old_double' is deprecated (deprecated_fixture.old_double, since 1.1)
 --> $work/use.tom:2:32
  |
2 | from deprecated_fixture import old_double, double
  |                                ^^^^^^^^^^
  = help: use deprecated_fixture.double instead
  = help: a later minor release may remove it (docs/releasing.md); to use it anyway and hide this, write '# allow: deprecated' on this line
4 6 8
0" "$($t run "$work/use.tom" 2>&1 >/dev/null | sed -n 1,7p; $t run "$work/use.tom" 2>/dev/null; $t run "$work/use.tom" > /dev/null 2>&1; echo $?)"
  check "deprecated name: --no-warnings hides it" "" "$($t run "$work/use.tom" --no-warnings 2>&1 >/dev/null | grep deprecated)"
  check "deprecated name: TOMATO_WARNINGS=off hides it" "" "$(TOMATO_WARNINGS=off $t run "$work/use.tom" 2>&1 >/dev/null | grep deprecated)"
  sed 's/^.*old_double.*$/&  # allow: deprecated/' "$work/use.tom" > "$work/use2.tom"
  check "deprecated name: # allow: deprecated hides it" "" "$($t run "$work/use2.tom" 2>&1 >/dev/null | grep deprecated)"
}
t_cli_reserved_seeds() { # a seed may not take a name std keeps for a module it may add (tomato seed check, and a project that lists one)
  cli_setup
  W="$work/rs"; mkdir -p "$W/q/src" "$W/app" "$work/uh"
  noconf() { TOMATO_HOME="$work/uh" "$@"; }
  printf '[seed]\nname = "acme.example/queue"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/q/tomato.toml"
  printf 'export def f() -> int:\n    return 1\n' > "$W/q/src/queue.tom"
  here="$(cd "$W" && pwd -P)"
  check "reserved names: tomato seed check refuses a seed named like a planned std module" "error[E561]: $here/q/tomato.toml:2: seed.name \"acme.example/queue\" is not a seed name: the module name queue is one the standard library keeps for a module it may add (std/reserved.txt), so a seed cannot provide it: choose another name, such as queue_x" "$(cd "$W/q" && noconf $t seed check 2>&1)"
  printf '[project]\nname = "app"\nversion = "0.1.0"\ntomato = "0.51"\n[seeds]\n"acme.example/queue" = { path = "../q" }\n' > "$W/app/tomato.toml"
  check "reserved names: a project that lists one is refused when its manifest is read" "error[E561]: $here/app/tomato.toml:6: \"acme.example/queue\" in [seeds] is not a seed name: the module name queue is one the standard library keeps for a module it may add (std/reserved.txt), so a seed cannot provide it: choose another name, such as queue_x" "$(cd "$W/app" && noconf $t seed install 2>&1)"
  printf '[seed]\nname = "acme.example/queue-x"\nversion = "1.0.0"\ntomato = "0.51"\n' > "$W/q/tomato.toml"
  mv "$W/q/src/queue.tom" "$W/q/src/queue_x.tom"
  case "$(cd "$W/q" && noconf $t seed check 2>&1)" in "acme.example/queue-x 1.0.0: ok"*) ok "reserved names: queue_x is a fine name for a seed";; *) bad "reserved names: queue_x is a fine name for a seed" "$(cd "$W/q" && noconf $t seed check 2>&1)";; esac
}
section "== error ids =="
spawn_free t_error_templates
spawn_free t_generated_tables
spawn_free t_error_raises
spawn_free t_errors_append_only
spawn_free t_sys_version
spawn_free t_builtin_folder
spawn t_std_modules
spawn_free t_reserved_names
spawn t_module_names
spawn t_unstable_features
spawn_cli t_cli_unstable
spawn t_deprecated
spawn_cli t_cli_deprecated
spawn_cli t_cli_reserved_seeds

# ---- error messages -----------------------------------------------------------------------------------------------------
t_error_text() {
  f="$1"; n="$(basename "$f" .tom)"; "$c1" "$f" main std/ > "$work/err.ll" 2> "$work/err.out"
  grep '^;! ' "$work/err.ll" | sed 's/^;! //' >> "$work/err.out"   # warnings travel as comment lines at the end of the IR
  if cmp -s "$work/err.out" "tests/errors/$n.out"; then ok "error text: $n"; else bad "error text: $n" "$(diff "$work/err.out" "tests/errors/$n.out" | head -6)"; fi
}
section "== error messages (tests/errors: the whole text, the one format everywhere) =="
for f in tests/errors/*.tom; do spawn t_error_text "$f"; done

# ---- runtime errors -----------------------------------------------------------------------------------------------------
t_rt() { # file, expected stderr text, expected exit status
  "$c1" "tests/runtime/$1.tom" main std/ > "$work/r.ll" 2>/dev/null && clang -O1 -w -o "$work/r" "$work/r.ll" "$rt_o" -pthread -lm || { bad "runtime $1" "did not build"; return; }
  "$work/r" > "$work/o" 2> "$work/e2"; code=$?
  case "$(cat "$work/o" "$work/e2")" in *"$2"*) [ "$code" = "$3" ] && ok "runtime $1" || bad "runtime $1" "exit status $code, wanted $3";; *) bad "runtime $1" "wanted '$2', got: $(cat "$work/o" "$work/e2")";; esac
}
rt() { spawn t_rt "$@"; }
section "== runtime errors and modes =="
rt divide_by_zero "division by zero" 1
rt error_own_id "error[MYID]: Error: words (raised on line 4)" 1
rt error_own_id_short "error[E1]: Error: words (raised on line 4)" 1
rt error_no_message "error: Silent (raised on line 7)" 1
rt unset_variable "error[E658]: this variable has no value yet: 's' is read where no assignment to it has run" 1
rt optional_int_none "None where a value is needed" 1
rt optional_float_none "None where a value is needed" 1
rt optional_narrow_ended "None where a value is needed" 1
rt dict_remove_missing "the key is not in the dict" 1
rt index "error[E04]: index 5 is out of range for a list of 1 item" 1
rt bytes_index "error[E04]: index 3 is out of range for a bytes value of 3 bytes" 1
rt bytes_decode_invalid "error[E498]: ValueError: invalid UTF-8: the byte 0xc3 at position 1 starts a character that the next byte does not continue" 1
rt bytearray_index "error[E647]: IndexError: bytearray index 3 is out of range for a bytearray of 3" 1
rt bytearray_byte_range "error[E648]: ValueError: a byte must be a whole number from 0 to 255, but this is 256" 1
rt bytearray_pop_empty "error[E649]: IndexError: pop from an empty bytearray" 1
rt overflow "integer overflow" 1
rt shift_negative "negative shift count" 1
rt shift_huge "the shift count is too big" 1
rt shift_overflow "does not fit" 1
rt caught "caught boom" 0
rt async_unread "in a task nobody awaited" 1
rt async_lock_deadlock "task 1 is waiting at line 6 for a lock held since line 5" 1
rt async_lock_deadlock_task "task 2 is waiting at line 4 for a lock held since line 9" 1
rt dict_missing_key "the key 'b' is not there" 1
rt set_missing "the element is not there" 1
rt rational_zero "a rational cannot have a zero denominator" 1
rt progress_bar_live "live: 100%|####| 2/2" 0
rt negative_exponent "a negative exponent needs a float" 1
rt stack_overflow "stack overflow" 1
rt tan_quarter "tan is not defined at 90 deg" 1
rt sqrt_negative "sqrt needs a number that is not negative, but got -4.0" 1
rt asin_domain "asin needs a number from -1 to 1, but got 1.5" 1
rt atan2_origin "atan2(0, 0) has no angle" 1
rt float_pow_too_large "the result is too large to calculate: its exponent would have more than 65536 bits" 1
rt exp_large "1.970071114017047e+434" 0
rt log_zero "log needs a positive number, but got 0.0" 1
rt log_base_zero "a logarithm base must be positive and not 1, but got 0.0" 1
rt caught_domain "caught sqrt needs a number that is not negative" 0
rt error_subclass_uncaught "error[E7]: Missing: the file is gone (raised on line 9)" 1
rt angle_base "Angle is a base class" 1
rt chr_range "chr() takes a number from 0 to 1114111, not a surrogate" 1
rt ord_length "ord() takes a text of exactly one character" 1
rt chr_huge "chr() takes a number from 0 to 1114111, not a surrogate" 1
rt msgpack_missing "error[E25]: IOError: could not open '/nonexistent_dir_for_tomato/missing.msgpack': No such file or directory" 1
[ -e /dev/full ] && rt text_write_full_disk "E382 could not write to the file: No space left on device" 0
[ -e /dev/full ] && rt text_close_full_disk "E382 could not write to the file when closing it: No space left on device" 0
[ -e /dev/full ] && rt msgpack_full_disk "E382 could not write '/dev/full': No space left on device" 0
rt trace_calls "at half (line 10)" 1
rt bare_raise_line "error: ValueError: bad value (raised on line 13)" 1
rt bare_raise_line_rt "error[E01]: division by zero" 1
rt list_pop_empty "pop from an empty list" 1
rt error_classes "$(cat tests/runtime/error_classes.out)" 0
rt error_class_uncaught "error[E04]: index 5 is out of range for a list of 1 item" 1
rt error_std_uncaught "error[E51]:" 1
rt url_bad_ipv6 "error[E390]: ValueError: Invalid IPv6 URL" 1
rt url_ipv4_in_brackets "An IPv4 address cannot be in brackets" 1
rt base64_bad_char "error[E392]: ValueError: the base64 text has a character that is not in the base64 alphabet" 1
rt base64_bad_padding "error[E393]: ValueError: the base64 text has the wrong length or misplaced padding" 1
rt hex_odd_length "error[E394]: ValueError: a hex text needs an even number of digits, but got 3" 1
rt hex_bad_digit "error[E395]: ValueError: a hex text holds only the digits 0-9 and a-f, but got 'g'" 1
rt csv_bad_delimiter "error[E408]: ValueError: a CSV delimiter must be one character" 1
rt csv_unclosed_quote "error[E410]: ValueError: a quoted CSV field is not closed" 1
rt csv_after_quote "error[E409]: ValueError: a closing quote in CSV text must be followed by" 1
rt csv_extra_fields "error[E411]: ValueError: a CSV row has 3 fields, but the header has 2" 1
rt textwrap_width "error[E412]: ValueError: textwrap needs a width of at least 1, but got 0" 1
rt textwrap_placeholder "error[E413]: ValueError: the placeholder is too large for the width 3" 1
rt statistics_empty "error[E414]: ValueError: statistics needs at least one data point" 1
rt statistics_one_point "error[E415]: ValueError: statistics needs at least two data points" 1
rt statistics_quantiles_n "error[E416]: ValueError: quantiles needs n of at least 1, but got 0" 1
rt datetime_errors "$(cat tests/runtime/datetime_errors.out)" 0
rt datetime_overflow "error[E407]: OverflowError: date value out of range" 1
rt divmod_zero "division by zero" 1
rt partition_empty "partition needs a separator that is not empty" 1
rt rpartition_empty "rpartition needs a separator that is not empty" 1
rt fill_length "center needs a fill character of exactly one character" 1
rt fill_empty "ljust needs a fill character of exactly one character" 1
rt factorial_negative "factorial needs a number that is not negative, but got -1" 1
rt comb_negative "comb needs numbers that are not negative, but got 5 and -1" 1
rt perm_negative "perm needs numbers that are not negative, but got -5 and 2" 1
rt isqrt_negative "isqrt needs a number that is not negative, but got -4" 1
rt text_math_caught "$(cat tests/runtime/text_math_caught.out)" 0
rt file_closed_uncaught "error[E547]: I/O operation on a closed file" 1
rt assert_failed "error[E519]: AssertionError: x should be 4, but is 3 (raised on line 3)" 1
rt assert_default "error[E519]: AssertionError: assertion failed (raised on line 5)" 1
t_exit_status() { # sys.exit: the status, what is flushed (print and write_stdout), and what does not run (finally, the code after)
  for t in exit_status:3 exit_default:0; do
    n="${t%%:*}"; want_code="${t#*:}"
    "$c1" "tests/runtime/$n.tom" main std/ > "$work/x.ll" 2>/dev/null && clang -O1 -w -o "$work/x" "$work/x.ll" "$rt_o" -lm || { bad "sys.exit $n" "did not build"; continue; }
    out="$("$work/x" 2>&1)"; code=$?
    case "$n" in exit_status) want_out="$(printf 'before\npending ')" ;; *) want_out="partial line" ;; esac
    check "sys.exit $n: output" "$want_out" "$out"
    check "sys.exit $n: status" "$want_code" "$code"
  done
}
spawn t_exit_status

t_stdout_full() { # standard output that cannot be written (/dev/full): the end of the program says so and the status is 1, where it was 0 and silent; sys.flush() and write_stdout raise an IOError (D134a)
  if [ ! -w /dev/full ]; then ok "stdout full: the end of the program reports it (no /dev/full here)"; ok "stdout full: sys.flush and write_stdout raise IOError (no /dev/full here)"; return; fi
  for n in stdout_full stdout_full_caught; do
    "$c1" "tests/runtime/$n.tom" main std/ > "$work/$n.ll" 2>/dev/null && clang -O1 -w -o "$work/$n" "$work/$n.ll" "$rt_o" -lm || { bad "stdout full $n" "did not build"; return; }
  done
  err="$("$work/stdout_full" 2>&1 > /dev/full)"; code=$?
  check "stdout full: the end of the program reports it" "error[E382]: could not write to standard output: No space left on device
status 1" "$err
status $code"
  err="$("$work/stdout_full_caught" 2>&1 > /dev/full)"; code=$?
  check "stdout full: sys.flush and write_stdout raise IOError" "caught E382: could not write to standard output: No space left on device
caught E382: could not write to standard output: No space left on device
done
status 0" "$err
status $code"
}
spawn t_stdout_full

t_no_entropy() {
  n="$1"
  "$c1" "tests/runtime/$n.tom" main std/ > "$work/r.ll" 2>/dev/null && clang -O1 -w -o "$work/r" "$work/r.ll" "$(rtcache_get "$work" o "$root/runtime/tomato_rt.c" -O1 -pthread -w -DTOMATO_TEST_NO_ENTROPY)" -pthread -lm || { bad "runtime $n" "did not build"; return; }
  "$work/r" > "$work/o" 2> "$work/e2"; code=$?
  case "$(cat "$work/o" "$work/e2")" in *"secure random bytes are not available on this system"*) [ "$code" = 1 ] && ok "runtime $n" || bad "runtime $n" "exit status $code, wanted 1";; *) bad "runtime $n" "wanted the entropy error, got: $(cat "$work/o" "$work/e2")";; esac
}
section "== random, secrets and uuid (std/random.tom, std/secrets.tom, std/uuid.tom) =="
for ent in random_randint_empty:"randint needs a <= b, but got 3 and 2" random_zero_step:"randrange needs a step that is not zero" random_sample_size:"sample needs a size from 0 to 2, but got 3" random_choice_empty:"choice needs a list that is not empty" secrets_negative_length:"token_bytes needs a length of 0 or more, but got -1" secrets_bound_zero:"randbelow needs a bound above 0, but got 0" uuid_bad_text:"a UUID text needs 32 hexadecimal digits, but got not-a-uuid"; do
  rt "${ent%%:*}" "${ent#*:}" 1
done
# a runtime built with TOMATO_TEST_NO_ENTROPY has no secure entropy: secrets and uuid4 must stop, never fall back to a generator
for ent in secrets_no_entropy uuid4_no_entropy; do spawn t_no_entropy "$ent"; done
# the same seed gives the same numbers in the browser's path as natively, and the entropy comes through WASI random_get
if [ -n "$have_js" ]; then
  for name in random_basic random_lists secrets_basic uuid_basic; do wasm_program "$name"; done
  wasm_rt random_randint_empty "randint needs a <= b, but got 3 and 2" 1
  wasm_rt secrets_negative_length "token_bytes needs a length of 0 or more, but got -1" 1
fi

# ---- known gaps ---------------------------------------------------------------------------------------------------------
# Each file is a program a decision says must be rejected (should_reject_*) or must work (should_work_*). The test passes
# while the gap exists and FAILS when the compiler gains the behavior, so the list cannot go stale: then move the program
# to tests/negative or tests/programs.
t_gap() {
  f="$1"; n="$(basename "$f" .tom)"
  accepted=no
  if "$c1" "$f" main std/ > "$work/g.ll" 2>/dev/null && clang -O1 -w -o "$work/g" "$work/g.ll" "$rt_o" -pthread -lm 2>/dev/null; then
    accepted=yes; "$work/g" > /dev/null 2>&1 || accepted=fails
  fi
  case "$n" in
    should_reject_*) [ "$accepted" = no ] && bad "known gap closed: $n" "move it to tests/negative" || ok "known gap: $n (still accepted)";;
    should_work_*) [ "$accepted" = yes ] && bad "known gap closed: $n" "move it to tests/programs" || ok "known gap: $n (still unsupported)";;
  esac
}
section "== known gaps (decided behavior the compiler does not have yet) =="
for f in tests/known_gaps/*.tom; do spawn t_gap "$f"; done

# ---- release files ------------------------------------------------------------------------------------------------------
t_docs_in_sync() { for d in specification decisions decision-inventory open-questions; do cmp -s "docs/$d.md" "site/docs/$d.md" && ok "site/docs/$d.md is in sync" || bad "site/docs/$d.md is in sync" "run: tomato run dev/site.tom main build"; done; }
t_release_pkg() { # macOS only, and serial (last): dev/build.tom, pkg.tom and dmg.tom make the installer package and a disk image, which dmg mounts
  fake="$work/fake"; mkdir -p "$fake"
  need_install
  r_build() { PATH="$home/bin:$PATH" "$t" run dev/build.tom main "$@"; }; r_pkg() { PATH="$home/bin:$PATH" "$t" run dev/pkg.tom main; }
  r_dmg() { PATH="$home/bin:$PATH" "$t" run dev/dmg.tom main "$@"; }
  TOMATO_RELEASE_OUT="$fake/out" r_build "file://$fake/t.tar.gz" > /dev/null
  TOMATO_RELEASE_OUT="$fake/out" r_pkg > /dev/null 2>&1; pkg="$(ls "$fake"/out/tomato-*.pkg 2>/dev/null)"
  if [ -n "$pkg" ] && pkgutil --expand-full "$pkg" "$work/pkgx" 2>/dev/null; then
    pp="$work/pkgx/component.pkg/Payload"
    check "pkg: the compiler is universal" "arm64 x86_64" "$(lipo -archs "$pp/usr/local/lib/tomato/native/bin/tomatoc" | tr ' ' '\n' | sort | tr '\n' ' ' | sed 's/ $//')"
    check "pkg: /usr/local/bin/tomato is a relative link into the install" "../lib/tomato/native/bin/tomato" "$(readlink "$pp/usr/local/bin/tomato")"
    check "pkg: the installed command runs" "Tomato v$(cat VERSION) (compiler written in Tomato)" "$("$pp/usr/local/bin/tomato" version)"
    check "pkg: the installed command compiles and runs a program" "fib 12 = 144" "$("$pp/usr/local/bin/tomato" run examples/compiled.tom main 12 2>&1 | head -1)"
  # an update-style reinstall into a package layout with a read-only bin folder must not fail at the link step
  if [ -d "$work/pkgx" ]; then
    u="$work/upd"; mkdir -p "$u/lib/tomato" "$u/bin"; cp -R "$work/pkgx/component.pkg/Payload/usr/local/lib/tomato/native" "$u/lib/tomato/native"
    ln -s ../lib/tomato/native/bin/tomato "$u/bin/tomato"; chmod 555 "$u/bin"
    package_of "$work/pkgroot"; r="$(TOMATO_HOME="$u/lib/tomato" TOMATO_BIN="$u/bin" "$work/pkgroot/tomato" install 2>&1)"; rc=$?; chmod 755 "$u/bin"
    check "pkg: a reinstall (tomato update) works with a root-owned bin folder" "0" "$rc"
  fi
  else bad "pkg: builds and expands"; fi
  # the disk image around the package, unsigned (a release signs, notarizes and staples it); run twice, as a resumed release would
  if [ -n "$pkg" ]; then
    lj="$fake/out/latest.json"; tsum="$(shasum -a 256 "$fake"/out/tomato-*.tar.gz | cut -d' ' -f1)"
    if TOMATO_NO_SIGN=1 TOMATO_LATEST_JSON="$lj" r_dmg "$pkg" "$work/t.dmg" > "$work/dmg.log" 2>&1 &&
       TOMATO_NO_SIGN=1 TOMATO_LATEST_JSON="$lj" r_dmg "$pkg" "$work/t.dmg" > "$work/dmg.log" 2>&1; then
      ok "dmg: builds, and holds exactly the package (dmg.sh mounts it and compares)"
      check "dmg: latest.json records the image's sha256" "$(shasum -a 256 "$work/t.dmg" | cut -d' ' -f1)" "$(sed -n 's/.*"dmg_sha256" *: *"\([^"]*\)".*/\1/p' "$lj")"
      plutil -convert xml1 -o /dev/null "$lj" 2>/dev/null && ok "dmg: latest.json is still valid JSON" || bad "dmg: latest.json is still valid JSON" "$(cat "$lj")"
      check "dmg: latest.json keeps all seven keys" "7" "$(grep -c -E '^  "(version|url|sha256|pkg_url|pkg_sha256|dmg_url|dmg_sha256)":' "$lj")"
      # tomato update reads "url" and "sha256" with these same patterns (manifest_value in compiler/src/cli_update.tom, and the 0.51 shell command): the new keys must not shadow them
      check "dmg: tomato update still reads the tarball's sha256" "$tsum" "$(sed -n 's/.*"sha256" *: *"\([^"]*\)".*/\1/p' "$lj" | head -1)"
    else bad "dmg: builds, and holds exactly the package" "$(tail -3 "$work/dmg.log")"; fi
  fi
}
section "== release files =="
spawn_free t_docs_in_sync
if [ "$(uname)" = Darwin ] && command -v pkgbuild >/dev/null 2>&1; then last t_release_pkg; fi   # the macOS installer package

# ---- benchmarks and the rest --------------------------------------------------------------------------------------------
# One benchmark at a time (so they run beside the other tests): dev/bench.tom --smoke builds it in Tomato and in the other languages and
# checks that every version prints what Tomato's prints. The inputs are tiny and nothing is timed, so it does not matter what else runs.
# It uses the compiler built above (c1, the same program as the one dev/bench.tom would build from the bootstrap IR).
t_benchmark() { # name, the languages
  # a missing toolchain is skipped by dev/bench.tom, with a "skipping" line: that must not fail the test
  tool_bin bench || { bad "benchmarks: $1 prints the same" "dev/bench.tom did not build: $(tail -3 "$shared/tools/bench.log")"; return; }
  out="$("$shared/tools/bench" --smoke --langs "$2" --only "$1" --out "$work/results" --tomatoc "$c1" 2>&1)"; rc=$?
  line="$(printf '%s\n' "$out" | grep '^ok: every benchmark prints the same in ' | tail -1)"
  if [ $rc -eq 0 ] && [ -n "$line" ]; then
    skipped="$(printf '%s\n' "$out" | sed -n 's/^skipping \([a-z]*\):.*/\1/p' | tr '\n' ' ' | sed 's/ $//')"
    ok "benchmarks: $1 prints the same (${line#ok: every benchmark prints the same in }${skipped:+; skipped, not installed: $skipped})"
  else bad "benchmarks: $1 prints the same" "$(printf '%s\n' "$out" | grep -v -e " done$" -e " built$" -e " runs$" | tail -20)"; fi
}
t_versions() {
  cmp -s docs/provisional.md site/docs/PROVISIONAL.md && ok "site/docs/PROVISIONAL.md is in sync" || bad "site/docs/PROVISIONAL.md is in sync" "run: tomato run dev/site.tom main build"
  # a stable VERSION is in site/latest.json and site/config.js; a pre-release (1.1.0-rc.1) in site/latest-pre.json, while those two keep
  # the latest stable release (docs/releasing.md, Version numbers)
  man=site/latest.json; case "$(cat VERSION)" in *-*) man=site/latest-pre.json ;; esac
  check "VERSION matches $man" "$(cat VERSION)" "$(sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' "$man" 2>/dev/null)"
  check "VERSION matches std/sys.tom (sys.version)" "$(cat VERSION)" "$(sed -n "s/^    return '\\([0-9A-Za-z.-]*\\)'\$/\\1/p" std/sys.tom | tail -1)"
  check "site/config.js matches site/latest.json" "$(sed -n 's/.*"version" *: *"\([^"]*\)".*/\1/p' site/latest.json)" "$(sed -n 's/.*TOMATO_VERSION = "\([^"]*\)".*/\1/p' site/config.js)"
  check "site/wasm matches the compiler IR and runtime" "$(cat compiler/bootstrap/tomato.ll runtime/tomato_rt.c | sha256 | cut -d' ' -f1)" "$(sed -n 1p site/wasm/SOURCE.sha256 2>/dev/null)"
  check "the checked-in wasm files are the ones that were built" "$(sed -n 2,3p site/wasm/SOURCE.sha256)" "$(sha256 site/wasm/tomatoc.wasm site/wasm/runtime.wasm | cut -d' ' -f1)"
}
t_wasm_sections() {
  tool_bin wasm || { bad "dev/wasm.tom builds" "$(tail -3 "$shared/tools/wasm.log")"; return; }
  wasm="$shared/tools/wasm"
  # the wasm files must be the same on every host (dev/wasm.tom build): no debug sections, which name the SDK's build folder
  for f in tomatoc runtime; do
    "$wasm" sections "site/wasm/$f.wasm" > "$work/sections" 2>&1 || bad "dev/wasm.tom sections reads $f.wasm" "$(tail -3 "$work/sections")"
    check "dev/wasm.tom sections accounts for every byte of $f.wasm" "$(wc -c < "site/wasm/$f.wasm" | tr -d ' ')" "$(awk '{ n += $2 } END { print n + 8 }' "$work/sections")"
    r="$(grep -E ' custom:\.debug|custom:external_debug' "$work/sections" | awk '{ print $4 }' | tr '\n' ' ')"
    [ -z "$r" ] && ok "$f.wasm has no debug sections (they differ between the macOS and Linux WASI SDKs)" || bad "$f.wasm has no debug sections" "found: $r
run dev/wasm.tom build (it links with --strip-debug) and commit"
  done
  # sections.sh names the section that differs: change one byte inside the data section of a copy
  "$wasm" sections site/wasm/runtime.wasm > "$work/sections"
  awk '$4 == "data" { print $1 + $2 - 1 }' "$work/sections" > "$work/at"
  { head -c "$(cat "$work/at")" site/wasm/runtime.wasm; printf 'X'; tail -c "+$(($(cat "$work/at") + 2))" site/wasm/runtime.wasm; } > "$work/changed.wasm"
  r="$("$wasm" sections site/wasm/runtime.wasm "$work/changed.wasm" | sed 1d)"
  check "dev/wasm.tom sections names the section that differs" "  data: same size ($(awk '$4 == "data" { print $2 }' "$work/sections") bytes), different bytes" "$r"
  "$wasm" sections site/wasm/runtime.wasm site/wasm/runtime.wasm && ok "dev/wasm.tom sections: identical files compare equal" || bad "dev/wasm.tom sections: identical files compare equal"
}
t_wasm_rebuild() { # serial (last): it rewrites site/wasm, which the other tests read
  tool_bin wasm || { bad "wasm files rebuild identically" "dev/wasm.tom did not build: $(tail -3 "$shared/tools/wasm.log")"; return; }
  wasm="$shared/tools/wasm"
  cp -R site/wasm "$work/wasm_orig"
  if WASI_SDK="$WASI_SDK" "$wasm" build > "$work/wasm_build.log" 2>&1; then
    r=""; for f in tomatoc runtime; do
      cmp -s "$work/wasm_orig/$f.wasm" "site/wasm/$f.wasm" || r="$r$("$wasm" sections "$work/wasm_orig/$f.wasm" "site/wasm/$f.wasm" | sed "s|$work/wasm_orig/$f.wasm|the committed $f.wasm|; s|site/wasm/$f.wasm|the rebuilt one|")
"; done
    [ -z "$r" ] && ok "wasm files rebuild identically" || bad "wasm files rebuild identically" "${r}the rebuilt files are now in site/wasm; docs/releasing.md (The wasm files) says what each kind of difference means"
  else bad "wasm files rebuild identically" "dev/wasm.tom build failed:
$(cat "$work/wasm_build.log")"; fi
}
section "== benchmarks (tiny inputs only; the real run is dev/bench.tom) =="
for b in $(grep -v '^#' benchmarks/sizes.txt | awk 'NF { print $1 }'); do
  case " fib sieve strings sort wordcount hof " in
    *" $b "*) if [ -n "$fast" ]; then register t long t_benchmark "$b" c,python; else register t long t_benchmark "$b" go,rust,python,c,javascript; fi ;;   # (the fast tier: six, and only C and Python besides Tomato)
    *) if [ -n "$fast" ]; then skip "benchmark $b"; else register t long t_benchmark "$b" go,rust,python,c,javascript; fi ;;
  esac
done
spawn_free t_versions
spawn_free t_wasm_sections
if [ -n "$WASI_SDK" ]; then last t_wasm_rebuild; fi   # with the toolchain, rebuild and compare byte for byte

case "$bridge" in plan) bridge_plan; exit 0 ;; job) bridge_job; exit $? ;; esac
run_all
t_end="$(date +%s)"
passes=0; fails=0
[ -f "$shared/passed" ] && passes=$(($(wc -l < "$shared/passed")))
[ -f "$shared/failed" ] && fails=$(($(wc -l < "$shared/failed")))
echo; echo "$passes passed, $fails failed"
if [ -n "$fast" ]; then   # the tests the fast tier did not run
  echo; echo "fast tier: $(printf '%s\n' "$skipped" | grep -c '^  ') tests were not run (tests/run.sh with no flag runs them all):$skipped"
fi
if [ -n "$times" ] && [ -s "$shared/times" ]; then   # --times: where the time goes (a test's time is its own, from start to end; tests overlap, so the run is shorter than the sum)
  # wall seconds depend on what else the machine is doing; the CPU seconds (user and system, of the test and everything it started) mostly do not
  echo; echo "slowest 20 tests (wall seconds, and CPU seconds), of the whole run's $((t_end - t_start)) s:"
  sort -t "$(printf '\t')" -rn -k1,1 "$shared/times" | head -20 | awk -F'\t' '{ s = $2; sub(/^== /, "", s); sub(/ ==$/, "", s); printf "%8.1f %8.1f  %s   [%s]\n", $1 / 1000, $4 / 1000, $3, substr(s, 1, 44) }'
  echo; echo "per section (seconds): wall and CPU summed over its tests, the slowest test (wall), the number of tests"
  awk -F'\t' '{ t[$2] += $1; u[$2] += $4; if ($1 > m[$2]) m[$2] = $1; c[$2]++ }
    END { for (k in t) { s = k; sub(/^== /, "", s); sub(/ ==$/, "", s); printf "%9.1f %9.1f %8.1f %5d  %s\n", t[k] / 1000, u[k] / 1000, m[k] / 1000, c[k], substr(s, 1, 60) } }' "$shared/times" | sort -rn
  awk -F'\t' '{ w += $1; u += $4; c++ } END { printf "\ntotal over %d tests: %.0f s wall (summed), %.0f s CPU. CPU is what the machine paid; wall includes waiting for cores.\n", c, w / 1000, u / 1000 }' "$shared/times"
  echo "load average at the end: $(cut -d' ' -f1 /proc/loadavg 2>/dev/null || uptime | sed 's/.*load averages*: //'), jobs: $jobs, cores: $cores"
fi
[ "$fails" -eq 0 ]
