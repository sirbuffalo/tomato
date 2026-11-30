# Threads for Tomato: a design for Davis to review

Status: **proposal; nothing is built and nothing is decided beyond Davis's direction** (the lead's relay of 2026-11-30: async tasks should run on a pool of threads, so that `async`/`await` programs spread over cores automatically, as in Go, Rust's tokio and C#; WebAssembly probably keeps one thread). This document is docs-only: it changes no compiler, runtime or std code. It was written against `main` at `a7ef1b3c`.

Evidence marks: **[V]** checked in the source or docs at that commit (file and line given); **[M]** measured for this document, on scratch copies of the runtime that are not part of the repository (section 7.1); **[I]** my inference; **[?]** I could not verify it (section 11 lists them).

Davis's design principle is "I prefer to freeze less than more" (D126a). Where a choice is not forced by 1.0, this document recommends leaving it unfrozen.

---

## 0. The answer on one page

**Target.** Programs keep writing `async def`, `await` and `start`; an `await` can resume on any core.

**The model I recommend: *islands* on a thread pool.**

1. The runtime owns N worker threads. A task is an ordinary heap frame, so any worker can resume it [V, D51b: "each async function becomes a frame ... and a resume function written as a state machine"].
2. Every task belongs to an **island**. **An island never runs two of its tasks at the same moment.** Inside an island, scheduling is exactly today's: a task runs until it awaits something that is not ready or yields; nothing preempts it; an await-free stretch of code is atomic. Programs, `std/cache.tom` and the approved `asyncio.Lock` semantics (D76e, `docs/locks-design.md`) keep working unchanged.
3. `start f(args)` puts the new task in **its own island** (a *free* task, which runs on any core at the same time as its starter) when every argument (counting the object of a method call: in `start obj.run()`, `obj` is an argument), and the task's result and status types, are **sendable**: deeply immutable values (numbers, text, bytes, tuples of those, non-capturing function values, `frozen` classes) or std classes that are internally synchronized (*shared* classes: `Queue[T]` of sendable `T`, `Lock`, `Socket`, a database pool). Otherwise the new task **joins its starter's island**, as every task does today. Which of the two happens is decided by the compiler from static types, and is never promised to programs.
4. Because Tomato has no top-level code, no mutable module variables and no closures [V: D16a, D49b, D63a], the only way a mutable object can get from one task to another is through `start` arguments (the object of `start obj.method(...)` included), `await` results, task statuses, queues and the std's shared classes. That is the whole boundary, and the compiler can guard it. This is what makes the model cheap here; most languages cannot do it.
5. Reference counts stay **plain, non-atomic** for every object that belongs to one island (nearly all of them). An object gets a `shared` bit at the moment it first crosses an island boundary and is counted atomically from then on. The cycle collector works on one island's objects and never looks inside shared ones (sections 4.1 and 4.2).
6. A program that never starts a free task links the **single-thread runtime flavour**, which is today's runtime code unchanged: **zero cost** for programs that do not use threads. WebAssembly always uses it (section 4.8).

**What 1.0 must do (section 5): a few small things, all documentation, reserved names or std-shape decisions.**

- **Reword P85 / the specification's "scheduled cooperatively on one thread"** (`docs/provisional.md:87`, `docs/specification.md:17`, D51b) to the promise that stays true: *a task runs until it awaits something that is not ready or yields; two tasks that can reach the same mutable object never run at the same time; which thread runs a task is not promised.* Without this, 1.0 literally freezes "one thread".
- **Widen U6** (the order tasks run in) to also cover on which thread tasks run, how many threads there are, and whether two tasks ever run at the same time. U6 is already unstable, and the compiler already warns at `start`.
- **Make three std shape decisions** that would otherwise freeze a hostile API: the public fields of `socket.Socket`, `Server`, `DatagramSocket` and of `requests.Response`; the shape of the planned `sqlite3` and HTTP server APIs (private state, methods only, handles passed by lease); and the rule that `Queue`, `Lock`, `Semaphore` and `Event` stay classes whose behaviour (FIFO hand-off, cancellation rules) is specified by the lock design, not by their Tomato source.
- **Reserve the marker names `shared` and `frozen`** (D113a) so that a later minor release can define them without breaking a program.

Everything else can be added after 1.0 without breaking the freeze, because the language is frozen only in what it already says and std only adds (`docs/releasing.md`, Compatibility).

**What to build before 1.0** (section 6): stage 1, a **blocking-call thread pool** under the still single-threaded scheduler (`sqlite3`, file reads, `sys.run`, DNS). It is invisible to the language, needs no atomic counts, and is the design the existing DNS resolver already follows [V, `runtime/tomato_rt.c:4422`]. Stage 2, a zero-behaviour-change refactor that removes the runtime's single-thread assumptions, may also land before 1.0 if Davis wants to start early. The multi-threaded scheduler itself (stages 3 to 5) is an unstable feature first and a default later, and is **left for after 1.0**.

---

## 1. What is true today

### 1.1 The runtime

| Fact | Where |
| --- | --- |
| Tasks switch only at an `await` that is not ready or at a `yield`; "nothing preempts it, so there are no data races". | D51b, `docs/decisions.md:1336` [V] |
| `await f(x)` runs `f` at once, on the caller's stack, up to its first wait; `start f(x)` makes a task that runs when the starter next waits. A task is a heap frame plus a resume function written as a state machine, so the browser's IR interpreter, which cannot switch stacks, runs it too. | D51a-b [V] |
| The scheduler loop is **generated code**; the runtime keeps only the ready queue, the input queue, sleepers, descriptor waits and curl. | `runtime/tomato_rt.c:2912-2915` (comment), D51b [V] |
| Reference counts are plain: `if (p && rc > 0) rc++`, `if (--rc == 0) destroy`. A negative count marks an immortal object (literals). The header is two words, `{rc, type}`. | `tomato_rt.c:494-524`, `31` [V] |
| The type word also holds the cycle collector's state (colour bits 32-33, buffered 35, dead 36), and the task flags **cancelled (38), parked (39), inline (40)**, and the allocator's size class (48-52). Bits 34, 37 and 41-47 are free. | `tomato_rt.c:122-125, 2923-2925, 396-398` [V] |
| The cycle collector is synchronous trial deletion (Bacon-Rajan style) over a global root buffer `roots` with a threshold `gc_threshold = 10000`. | `tomato_rt.c:498-524, 5516-5564` [V] |
| The small-object allocator's comment says: "The runtime is single-threaded: no locking." 16 size classes, 64 KB chunks, memory is never returned. | `tomato_rt.c:396-402` [V] |
| Errors travel through a **global pending-error word**, `@tomato_exc`, defined in the generated IR and loaded after calls (258 lines of the IR of `fib` use it; 45 lines of `compiler/src/compiler.tom` emit it). | `compiler.tom:5405, 8512, 10999`; `fib.ll` [V, M] |
| Runtime globals include the ready queue, input queue, sleeper heap and clock (`sl_q`, `sl_now`), descriptor waits (`fd_q`), the libcurl multi handle and `http_active`, the DNS result table `sk_res`, the live-object counters, `task_count`, the input buffer, and "last result" accessors such as `tomato_sock_err_kind()` and `tomato_sock_udp_host()` that std reads after a call. About 49 file-level scalars and arrays. | `tomato_rt.c` (grep) [V] |
| **One thread already exists**: the detached DNS resolver. It "owns its copied arguments and never touches Tomato objects or scheduler state"; it wakes the scheduler by closing one end of a socket pair. Cancelling a lookup releases the task at once; the resolver may finish later. This is the pattern for stage 1. | `tomato_rt.c:4422-4456`, D76d [V] |
| Blocking calls block the whole program: `sys.run` ("blocks every other task while a child runs"), `open().read()`, file and directory calls. `sys.run_async` and `spawn` exist for processes (D98b). | D98b [V] |
| A stack-overflow handler reads two globals, `stack_top` and `stack_low`, set once for the main thread. | `tomato_rt.c:153-185` [V] |

### 1.2 The language and std

- **There is no shared mutable state except through objects passed around.** No top-level code (D16a); module constants are literals only (D49b: `const name = literal`); lambdas and function values do not capture (D63a); closures and bound methods as values are "not built". A `@main` or any entry reaches its data only through its arguments [V].
- **Tuples, `str`, `bytes`, `frozenbitarray` and numbers are immutable** (a tuple item assignment is E165 [V, run for this document]); lists, dicts, sets, `bytearray`, `bitarray` and any class with a non-`const` field are mutable. `const` fields exist and are enforced (D12o; E260 [V, run]). `private` fields and methods exist (D12n, D12q).
- **Std state** [V, read for this document]: `random` has no hidden generator (every function takes a `Random`); `time` is stateless apart from the scheduler clock; `cache`, `io.StringIO`, `terminal` objects and `asyncio` are plain mutable objects; `socket` and `requests` call runtime functions that use the global descriptor table, the curl multi handle and "last result" accessors; `os` (`chdir`, `putenv`) and `signal` change **process-wide** state; `secrets` and `uuid` draw from the operating system.
- **`!name(...)` declarations call any LLVM or C function** (D27b). Std uses them to reach `tomato_*` runtime functions (reserved names, `docs/decisions.md:2399`); a program may declare libc functions. That is an escape hatch whose thread safety is the programmer's, today and later.
- **`asyncio`** is Tomato code on one runtime primitive, `_park`/`_unpark` (`std/asyncio.tom:116-160`), with FIFO hand-off and cancellation rules written down in `docs/locks-design.md` section 4 [V].

### 1.3 What 1.0 freezes, and what it does not (`docs/releasing.md`, Compatibility, D126a)

| Frozen in 1.x | Not frozen |
| --- | --- |
| The language's syntax and rules, and the 61 promoted rows of `docs/provisional.md`, among them **P85** ("scheduled cooperatively on one thread", `provisional.md:87`) and the specification row "tasks that interleave on one thread" (`specification.md:17`). | The unstable list: 8 features, among them **U6, the order async tasks run in** ("which ready task runs first, when a task started with `start` first runs, and so the order of the output of several tasks, may change in any release"). The compiler warns at `start`. |
| Std names and documented behaviour; removal only after a deprecation in an earlier minor (D129a). | Error wording (U1); new names (a new std module, class or built-in is compatible); the reserved marker list "changes only before 1.0 or in a minor release with a Breaking changes entry". |
| Error ids (append-only table) and the class an operation raises, within a minor version. | The debug leak report, `TOMATO_GC_STATS`; the runtime's C functions, the frame layout and `tomato.ll` internals (nothing promises them; the names `tomato_*` are reserved). |
| The decided API of `socket` (D76c: `conn.peer_host`, `conn.peer_port`, `conn.fd`, `server.port`), `requests`, `asyncio` (D76a, D76e). | Anything the changelog lists as unstable. |

The 1.0.0 gate is the six stages of `docs/shell-to-tomato-plan.md` (D130a); threads are not part of it.

### 1.4 What Davis plans to write

A std `sqlite3`, a Python-style database driver with connection pools, an ORM seed, an HTTP server and a long-running flight-tracking server, all in Tomato. `docs/next-features.md:131` already says `sqlite3` would `dlopen` libsqlite3 like libcurl and be native only. `std/reserved.txt` reserves `threading` and `queue` as planned names.

---

## 2. The options

Five designs, then one table. (a) to (d) are the options asked for; (e) is the recommendation and is described in section 3.

- **(a) Threads with message passing, no shared mutable values.** `threading.spawn(entry, args)` starts a thread with its own heap and its own cooperative scheduler (one event loop per thread, like Node workers or one asyncio loop per thread). Values cross by deep copy or by move through channels. A task never leaves its thread.
- **(b) Shared memory with locks, the Go/Java model.** Any task runs on any thread and may touch any object. Counts are atomic, the collector is concurrent or stops the world, and the library provides locks, atomics and a memory model.
- **(c) Worker processes.** `sys.spawn` the program's own executable with an entry name (D94b: a build "takes `[ENTRY [INPUTS...]]` itself") and talk over pipes or sockets, with std's JSON and MessagePack as the wire format. Heaps are fully separate.
- **(d) A thread pool for blocking calls only.** Tomato code stays on one thread; C code that would block (SQLite, files, `sys.run`, DNS) runs on a pool and posts its completion to the scheduler.
- **(e) Async tasks on a thread pool with islands** (recommended): (a)'s isolation and (b)'s ergonomics, reached in stages starting with (d).

| | (a) message passing | (b) shared memory | (c) processes | (d) blocking pool | **(e) islands on a pool** |
| --- | --- | --- | --- | --- | --- |
| **Meets Davis's target** (`await` resumes on any core, no new spelling) | No: a task never leaves its thread; a new spawn API | Yes | No | No (Tomato code on one core) | **Yes** |
| **Reference counts** | Plain inside a thread; copied values need none; shared big immutable values need atomic counts or a copy | **Atomic on every object**; a count race on a field store is a use-after-free, not a wrong value, so every field store needs care | Unchanged | Unchanged (the pool never touches Tomato objects) | Plain for island objects; atomic only for objects marked `shared` at the boundary |
| **Cycle collector** | One collector per thread heap; no cross-thread cycles possible (values are copied) | Must become concurrent (Recycler-style epochs) or stop every thread; trial deletion mutates counts that other threads use | Unchanged | Unchanged | One collector per island, never entering shared objects (shared graphs are immutable, so they hold no mutable cycle) |
| **`async`/`await`, cancellation** | Per-thread loops; cancel across threads is a message; `asyncio.Queue` becomes a channel | Cancel from any thread needs an atomic task state; `await` of a running task needs locks on the waiter lists | Cancel by signal or a control message; `run_async` already kills on cancel (D98b) | Cancel releases the task at once; the job finishes later (D76d does this) | Atomic task state; cancel is a message to the owner island; same observable rules (D58d, D76b) |
| **Std library** | New `threading`/channels; `asyncio` per thread; most modules untouched | Every module with mutable state needs review; the cooperative idioms in `cache`, `asyncio` and the lock design become racy | New `workers` module, no runtime change | New `sqlite3`, async file calls; `sys.run`, `socket.getaddrinfo` can move onto it | Shared variants of `Queue`, `Lock`, `Semaphore`, `Event`, `Socket`, pools; the rest unchanged (section 4.6) |
| **sockets, `requests`, `sqlite3`** | A socket is handed to another thread; one connection per thread | Shared sockets and connections need locks; transactions interleave | A listening socket per process (`SO_REUSEPORT`); one connection per process | `sqlite3` calls run on the pool, so N connections do N queries at once; sockets and curl unchanged | A reactor thread owns descriptors and curl; sockets and pools are shared classes; `sqlite3` uses stage 1's pool |
| **WebAssembly, playground** | Web Workers and `postMessage` fit copy semantics, with no SharedArrayBuffer; but each worker runs its own IR interpreter | Needs SharedArrayBuffer, `Atomics` and cross-origin isolation headers; the program is run by a **JS interpreter** of the IR, which cannot share a heap with threads [I] | No processes in a browser | Nothing to offload in a browser (no files, no SQLite) | One thread, same semantics (an island's guarantee holds trivially); no change to the playground |
| **Single-thread programs** | Unchanged | **Slower on object-heavy programs**: atomic counts cost 1.49x on `binary_trees` and 1.38x on `nbody` [M, section 7] | Unchanged | Unchanged | Unchanged (single-thread flavour), or a shared-bit test that was too small to measure [M, section 7] |
| **Hard to build?** | Medium-large: per-thread runtime state, copy and move code, channels | **Very large and risky**: it also breaks the frozen "no data races" rule (P85, D51b) for existing programs | Small: std only, no runtime change [I] | Small-medium: one pool, one completion queue, cancellation | Large, but **staged**: every stage ships and is useful on its own (section 6) |
| **Breaks 1.0?** | No, if added as new modules | **Yes**, silently, for programs that rely on an await-free stretch being atomic | No | No | No, once section 5's four items are done |

### Why not (b) as the model

Go gets away with data races because its memory is garbage collected: a race gives a wrong value. With reference counting a race gives a double free. `a.items = other` is "retain other, release the old `items`"; two threads doing it at once, or one doing it while another reads `a.items`, free an object that is still in use. To make (b) memory-safe every field store, list append and dict insert would need either a lock or an atomic exchange plus deferred reclamation. The cost lands on every program (counts 1.5x slower on object-heavy code [M]), and the existing cooperative idioms (`std/cache.tom`: "no cache method awaits, so a cache can be shared by async tasks without a lock"; `docs/locks-design.md` section 1: "a stretch of code with no `await` in it needs no lock") become racy overnight. That is a break of P85 and D51b, which 1.0 freezes. (b) is not recommended, in 1.x or later.

### Why not stop at (c) or (d)

(c) is cheap and worth having for CPU-bound jobs, but gives no shared state and nothing for latency-bound servers, and a browser has no processes. (d) is the right first stage, and is enough for a database-bound server (the SQLite work runs in parallel; the Tomato code that glues it runs on one core, as in a Python asyncio server). It does not give "tasks spread across cores" for the Tomato code itself. That is (e).

---

## 3. The recommended model in detail

### 3.1 The rules

1. **Island.** Every task belongs to exactly one island. At most one task of an island runs at any moment, on whichever worker thread picks the island up. Inside an island the scheduling rules are D51b/D51c/D58d/D76b as they are today.
2. **`await f(...)`** runs `f` as a task of the caller's island. (The caller waits, so nothing runs in parallel with it.)
3. **`start f(args)`** creates a task. It is **free** (its own island) when the static type of every argument, of the result, and of the status type (`task[T, S]`) is *sendable*. **The object of a method call is an argument**: `start counter.run()` with a mutable `counter` joins the starter's island, while `start conn.recv(100)` and `start lock.acquire()` can be free because `Socket` and `Lock` are shared classes; otherwise it **joins the island of the starting task**. The compiler decides, at compile time, from types alone, so the answer does not depend on timing.
4. **Sendable types:**
   - `int`, `float`, `bool`, `None`, `str`, `bytes`, big numbers, fixed-width integers;
   - tuples and unions of sendable types, and `T | None`;
   - function values `fn(...) -> ...` (they do not capture, so a function value is a code address) [V, D63a]; *since D180a a lambda captures the values of the variables around it, and the type `fn(...)` does not say what it captured, so this entry must be decided again before stage 3 (see B9): a closure is sendable only if everything it captured is*;
   - `task[T, S]` with sendable `T` and `S` (a task handle is thread-safe);
   - a class marked `@frozen`: every field `const` and of a sendable type, every subclass also `@frozen` (a value typed as the base class could otherwise hold a subclass with a mutable field);
   - a **shared class** (a std class that is internally synchronized): `asyncio.Queue[T]`, `Lock`, `Semaphore`, `Event` with sendable `T`, `Socket`, `Server`, `DatagramSocket`, and the planned database pool and connection.
   Lists, dicts, sets, `bytearray`, `bitarray`, classes with a mutable field, interface-typed values and generic parameters not known to be sendable are **not** sendable.
5. **Boundary.** Sendable values cross an island boundary (a `start` argument, an `await` result, a status, a queue item, a shared class's fields) as they are: no copy. The first time an object crosses, the runtime marks it and everything reachable from it `shared` (section 4.1). Immortal literals need no mark.
6. **Errors** that escape a free task are delivered to its awaiters. The error object is reduced at the boundary to a **frozen snapshot**: its class, message, id and trace, and its fields that are sendable (others are dropped). This is the one place where the model loses information, and only for user error classes that carry mutable fields (open question 7).
7. **Where a task runs is not promised** (U6, widened). A program must not depend on it. `tomato test` and the browser use one worker and the logical clock, so tests stay deterministic.
8. **An unsendable `start` is not an error and not slower than today**: the task simply joins its starter's island. A flag shows why (`tomato run --explain-islands`, section 6, stage 3), so the programmer learns that `start handle(c, cache)` is serial because `cache` is a mutable object.

### 3.2 What programs look like

```
# a server whose handlers run on every core
async def handle(conn: Socket, config: Config, pool: Pool):   # Config is @frozen, Pool and Socket are shared
    ...                                                       # builds its own Request, list and dict objects: they stay in this task's island

@main
async def main():
    server = await socket.listen('0.0.0.0', 8080)
    config = load_config()                                    # a @frozen Config
    pool = await sqlite3.pool('app.db', size=8)               # a shared Pool
    while True:
        c = await server.accept()
        start handle(c, config, pool)                         # free: every argument is sendable
```

```
# fork-join over cores
async def crunch(seed: int, n: int) -> float:                 # sendable arguments and result: free
    rng = Random(seed)                                        # a mutable object, created inside the task: island-local
    ...

@main
async def main():
    jobs: list[task[float]] = []
    for i in range(16):
        jobs.append(start crunch(i, 10000000))                # each runs on any free core
    print(sum(await asyncio.gather(jobs)))                    # gather takes a list, but it is awaited, not started: it runs in main's island
```

```
# stays serial, safely: the task shares a mutable list with its starter
results: list[int] = []
t = start worker(results)       # not free: joins main's island; results is shared only with tasks of the island
```

### 3.3 What a program may share between tasks

| Kind of value | Between tasks of one island | Between islands |
| --- | --- | --- |
| Numbers, text, bytes, tuples of those, function values | yes | yes (immutable) |
| `@frozen` classes | yes | yes |
| Shared std classes (`Queue[int]`, `Lock`, `Socket`, `Pool`) | yes | yes (the class synchronizes itself) |
| Lists, dicts, sets, mutable classes, `Cache`, `Random`, `StringIO` | yes (the island runs one task at a time) | **no**: a task given one is in the same island |
| The result or status of a free task | n/a | sendable types now; mutable results are open (question 6) |
| FFI pointers from `!` declarations | yes | **unchecked**: the programmer's problem |

### 3.4 The limit, said plainly

The model parallelizes work that shares nothing mutable: request handlers, fan-out HTTP calls, database jobs, CPU jobs with value arguments. Code that updates **one shared mutable structure** (an in-memory table of aircraft updated by a feed and read by clients) is serialized through its island, like an actor. That is the safe default, and a program that needs more writes the state into a shared class: a database (the SQLite in-memory database is exactly this), or a future shared map. For the flight server I recommend the database or a shared `Queue`-fed owner task, not shared mutable objects (question 9).

---

## 4. Effects of the recommended model

### 4.1 Reference counting

- **Island objects** keep today's plain `rc++`/`--rc`. Two threads never touch an island's object at the same moment, and an island moves between threads only at an await, through the scheduler's queue, which is a release/acquire pair, so every write by the old thread is visible to the new one.
- **Shared objects** have a header bit (candidates: bit 34 or 37 of the type word, both free [V]). `retain` and `release` test it: unset is today's code, set is an atomic increment (relaxed) or decrement (acquire-release), with `destroy` at zero. The mark is set when an object first crosses a boundary, by a walk of the sendable graph reachable from it that stops at objects already marked and at immortal ones. A sendable graph is immutable, so it can be walked without a lock, and the walker is its only owner until it publishes it with a release store. The walk is proportional to the number of *new* objects (a 10 MB string is one object).
- **Task frames** that a handle can reach are shared from creation. The cancel flag moves out of the type word (a read-modify-write there would race with the collector's colour bits) into an atomic task-state word in the frame, which the scheduler needs anyway (section 4.5).
- **Cost** [M, section 7]: plain 1.00; the shared-bit test inside the ±10 % noise on all 13 benchmarks tried; atomic everywhere 1.49x on `binary_trees` and 1.38x on `nbody`. A program that starts no free task uses the single-thread flavour and pays nothing.

### 4.2 The cycle collector

The roots buffer and `gc_threshold` become per island. A collection runs on the thread running that island, at the same points as today (a release that leaves a purple object, buffer full), and visits only island objects: the visit functions treat an object with the `shared` bit as black and **do not decrement its count** (trial deletion decrements children's counts; doing that to an object other threads count would corrupt it). That is sound because a shared graph is immutable and cannot point back into an island, so no mutable cycle goes through it. A cycle made only of shared objects (two `@frozen` objects built to refer to each other through `@init`) is never freed; the debug leak report shows it. I consider that acceptable and rare [I]. An island that ends hands its leftover roots to the buffer of the island that receives its result, or collects them first. No stop-the-world pause is needed.

### 4.3 Allocator, error word, runtime globals

Largely mechanical, and the reason for stage 2 (section 6):

- **Allocator**: per-thread free lists for the 16 size classes with an overflow depot behind a lock (a tcmalloc-style design). The class stays in the header, so freeing needs no size; an object freed by another thread than the one that allocated it just goes on the freeing thread's list. Memory is still never returned to the OS [V, policy kept].
- **`@tomato_exc`** becomes a `thread_local` global. A task migrates only at an await, where no error is pending, so a thread-local pending-error word is correct. Cost: one TLS load where there was a global load [M, section 7: no measurable difference on Linux x86-64]; on macOS a TLS access is a call unless the compiler hoists it [?, not measured here].
- **Runtime state** moves into a `Sched` structure (per worker) and a `Reactor` structure (shared, with a lock): the ready queue and `task_count` per island or worker; sleepers, descriptor waits and curl in the reactor; `live_objects` and `live_bigs` per worker, summed at exit; the stack-guard globals per thread (a `sigaltstack` and a guard page per worker, with a stack of its own: Tomato recursion is deep, so worker stacks are large virtual reservations that commit lazily).
- **"Last result" accessors** (`tomato_sock_err_kind`, `tomato_sock_udp_host`, `tomato_sock_udp_port`) are read by std right after the call that set them, with no await between. They become thread-local, which is correct for the same reason as `@tomato_exc`.
- **Output**: `print` takes one lock per call, so a line is never torn. Today's U6 already says the order of several tasks' output may change, so this is free to promise later.

### 4.4 The scheduler

- **Workers** (default = number of cores; `TOMATO_THREADS`, unstable) each run the generated scheduler loop against an island run queue, with work stealing between workers at island granularity. The runtime needs a way to call the generated resume function from a native thread; the loop is generated "because the browser runs generated code in an interpreter and a native function pointer could not reach it" [V, comment at `tomato_rt.c:2913-2915`], which is a browser limit, not a native one [?, the exact call path from a runtime thread was not read].
- **A reactor thread** owns `epoll`/`kqueue`/`poll`, the sleeper heap, the libcurl multi handle and the input queue. Readiness and timer expiry make a task ready by posting it to its island. Blocking C calls run on a separate **blocking pool** (stage 1) that grows on demand up to a cap.
- **Quiescence**: "the program ends when `main` is done and no task is ready", and "every task is waiting for something that can no longer happen" (D51b) need a global count of runnable, running and in-flight (timers, descriptor waits, blocking jobs) tasks, with the deadlock report produced when it reaches zero with `main` unfinished. That is standard but subtle (a wake-up racing with the last worker going idle is the classic bug).
- **Fairness and starvation**: the `_turns = 16` rule in `socket.tom` stays; an island is requeued after each task step so one island cannot monopolize a worker.

### 4.5 `async`/`await` and cancellation

- **Task state** is an atomic word in the frame: `READY`, `RUNNING`, `PARKED(kind)`, `DONE`, plus a `cancel requested` bit. A wake-up (I/O, timer, queue, a finishing task) and a cancel are compare-and-swaps from `PARKED` to `READY`; exactly one wins; the loser does nothing. This is how tokio's task state works [I] and removes the "double resume" failure that `docs/next-features.md:265` warns about.
- **`t.cancel()` across islands** sets the cancel bit and, if the task is parked, posts a message to its island, which unlinks it from whatever it waits in (sleepers, descriptor waits, a waiter list, a lock's line) and wakes it. Waiter lists, the sleeper heap and the descriptor table are mutated only under the reactor's lock or by the owning island. Within one island the code is today's `tomato_task_cancel`.
- **Rules unchanged**: a cancel is observed "at its next wait" (D58d); it reaches into `await f()` (D76b, same island, so synchronous); cancelling a task that waits for another cancels only the waiter; `finally` runs; `CancelledError` can be caught.
- **`await t`** on a free task: the awaiter is added to `t`'s waiters under a lock; completion wakes each waiter in its own island. Awaiting twice returns the same value (for sendable results, the same shared object).
- **`yield` statuses** are appended to a locked queue and read by `async for` in the awaiter. Status types must be sendable for a task to be free.
- **Unawaited failures (D58a)**: the error goes to the starter's island by message; if the starter is finished, it is reported at the end as today (`exit code 1`).
- **Locks and queues across islands** (D76e): the shared variants keep the semantics of `docs/locks-design.md` (FIFO hand-off, an uncontended `acquire` does not yield, a cancelled hand-off passes the lock on). They cannot be the current Tomato classes, whose waiter lists are plain lists; they are runtime-backed with a mutex, and wake a waiter by posting it to its island. The hand-off race of locks-design section 4 (A releases to B, B is cancelled before it runs) must be tested across islands as well [I, needs a model-checker-style test].
- **Determinism**: with one worker the schedule is today's, and the logical sleep clock (D58c, D160a) still gives the browser and `tomato test` stable output.

### 4.6 Std library: what changes

| Module | Change | Stage |
| --- | --- | --- |
| `asyncio` | `Queue[T]`, `Lock`, `Semaphore`, `Event` get shared implementations for sendable `T`; `gather`, `wait_all`, `wait_for` unchanged in meaning (`wait_for` starts a helper with a mutable `_Alarm`, which makes the helper join `wait_for`'s island, which is right) | 3 |
| `socket` | `Socket`, `Server`, `DatagramSocket` become shared classes; `peer_host` and `peer_port` become `const`; `fd` stays a readable `int` (scalar fields of shared classes are accessed with relaxed atomics); `buffer`, `busy`, `taken` are private and guarded by a per-socket lock held only across synchronous steps; the documented warning "let one task at a time send on a socket" remains | 3 |
| `requests` | no API change; curl is driven by the reactor; `Response` has public mutable fields: keep them (a response is a mutable object of one island) | 3 |
| `sqlite3` (new) | see 4.7 | 1 |
| `os`, `sys`, `io` (files) | blocking calls get async or pool-backed forms; `os.chdir`, `putenv`, `signal` are **process-wide** and documented as such (Python's rule) | 1, 3 |
| `random`, `time`, `uuid`, `secrets`, `statistics`, `json`, `re`, `csv`, `toml`, `datetime`, `hashlib`, and the other pure-Tomato modules | none: they are functions and per-call objects; entropy comes from the OS (confirm `getrandom`/`arc4random` thread safety [?]) | n/a |
| `cache` | none: a `Cache` is a mutable object, so tasks that share one share an island, and its "no await, no lock" comment stays true; a **shared concurrent cache** is a new class, later | 5 |
| `signal`, `terminal`, `lineedit`, `repl` | island 0 only (they are tied to the process's terminal); documented | 3 |
| `threading` (reserved) | do not use it for this: the reserved name should be a small module for explicit shared state (`threading.Mutex[T]`, `Atomic`, `SharedMap`), if ever | 5 |

### 4.7 Sockets, `requests`, `sqlite3`, servers, pools

- **Sockets and `requests`.** Descriptor waits, the sleeper heap and curl live in the reactor. A task parks, and readiness posts it to its island. `Socket` as a shared class is what lets `start handle(c)` in the documented accept loop (`std/socket.tom:9-12`) run every handler on its own core. Without it that line pins every handler to the accept loop's island.
- **`sqlite3`** (stage 1, blocking pool): every statement step runs on the blocking pool; the task parks, completion posts it back. The C library is used in serialized mode (`SQLITE_THREADSAFE=1`, the default of most builds [?, depends on the library the host has]). Cancelling a task calls `sqlite3_interrupt` for a running statement, and otherwise lets the job finish and drops its result (the D76d rule).
- **The database design that landed on `main` after this document was started** (`docs/database-design.md`) already matches this: `sqlite3` calls are `async` and run on a thread of their own (one thread per connection, owning the `sqlite3*`), worker threads never touch Tomato values, a pool leases connections with `pool.reader()`/`pool.writer()` and `conn.close()` (`database-design.md` sections 4.3 and 5), and it says it is correct whatever this design does to reference counts. Stage 1 below can therefore be that thread-per-connection worker plus the generic completion queue it needs; the shared blocking pool of this document is the same mechanism with the thread owned by the pool, and the two do not conflict. Not read in full here [?]; the points above are from its sections on threads.
- **API guidance for the database driver, ORM seed and pools** (decide now, because the std promise freezes shapes once they ship):
  1. *All driver handles are classes with private state and methods only* (no public mutable fields), so each can become a shared class later with no API change.
  2. *Exclusive use is by lease, not by language.* `conn = await pool.acquire()` / `pool.release(conn)` in `try`/`finally`, the idiom `Lock` already has (no closures; the `with` statement planned for 1.1, D159a and D164a, would shorten it later without changing the API). A connection is used by one task at a time by convention, like a lock, and transactions belong to the lease.
  3. *Rows are plain Tomato values* (`list[tuple[...]]`), built in the awaiting task's island, so they are ordinary mutable objects and never need to cross.
  4. *Convenience calls that take no handle* (`await pool.execute(sql, params)`, `await pool.fetch_all(...)`) run on any connection and are the easy path for free tasks.
  5. *No callback API* (no closures); work that must run "inside a transaction" is a task between `acquire` and `release`.
- **HTTP server.** `serve(handler: fn(Request, Ctx) -> Response, ctx: Ctx)`, where `Ctx` is `@frozen` or shared, so every connection handler is a free task; the router is a `@frozen` table of function values. State shared across requests lives in the database or a shared class, not in module variables (which do not exist).
- **Flight-tracking server**: a feed task that writes positions and many client tasks that read them. Recommended shape: positions in an in-memory SQLite database (or a `Queue[Update]` feeding one owner island that answers reads), not a mutable dict shared by every handler; the second way is an actor, the first needs no language support (question 9).

### 4.8 WebAssembly and the playground

- The site is served by GitHub Pages (`docs/decisions.md:1230`) [V], which cannot set the `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers that `SharedArrayBuffer` needs; the usual workaround is a service-worker shim [?, not tried]. More decisively, a program in the browser is **interpreted** by `site/wasm/llvm.js` on top of `runtime.wasm` in a Web Worker (`docs/decisions.md:1229`) [V]; a multi-threaded interpreter over a shared heap is a project of its own, for a playground that already has a 5-second limit and no sockets, files or SQLite.
- **Recommendation: the browser and `tomato test` keep one thread forever** (or until a separate decision). It needs no work: an island's guarantee holds trivially when only one task runs. The runtime flavour is chosen at build time (`-DTOMATO_THREADS` for native programs that use free tasks), `runtime.wasm` is built without it, and the file that decides which `start`s are free simply runs them in turn. Behaviour difference users could see: none, except timing.
- The playground's Run page can later show a note when a program has free tasks ("runs on one thread here"). Not required.
- A Web Worker per island with copy semantics (option (a)) is possible later and fits without SharedArrayBuffer, but it would run a second copy of the interpreter per worker. Not recommended now.

### 4.9 Performance

Section 7 has the numbers. In short: a program that starts no free task uses the single-thread flavour and is unchanged. A program that does pays a shared-bit test on every retain and release (inside the measurement noise on every benchmark tried) and gets N cores for its free tasks. Atomic counts everywhere (option (b)) would cost about 1.5x on the most object-heavy benchmarks and is not needed.

### 4.10 How hard, and what can be staged

Section 6 (stages) and section 8 (risks). The honest size: stages 1 and 2 are weeks; the multi-threaded scheduler with shared classes (3), cross-island cancel and the `Queue`/`Lock` shared variants (4) are months, mostly in testing the races (a ThreadSanitizer build and a stress suite are part of the work); mutable results, moves and a shared map (5) are research-grade and optional.

---

## 5. The 1.0 decisions and shapes that would block or complicate each option

"Smallest change" is the least that removes the block; "unfrozen" means leave it out of the promise and say so. Items B1 to B4 are what I recommend doing before 1.0; the rest are listed so the freeze is made with open eyes.

| # | Decision or file | Blocks | Why | Smallest change before 1.0 |
| --- | --- | --- | --- | --- |
| **B1** | **P85** (`docs/provisional.md:87`), spec row `docs/specification.md:17`, **D51b** ("cooperative on one thread ... no data races") | (e), (a), (b) | 1.0 promises the language rules; "on one thread" is a literal contradiction of any thread pool, and "no data races" is promised without saying for which tasks. | Reword to: *a task runs until it awaits something that is not ready, or yields; two tasks that can reach the same mutable object never run at the same time; which thread runs a task, and how many tasks run at once, are not promised (U6).* True today, true under (e). Docs only. |
| **B2** | **U6** (`provisional.md:22`), the compiler's `unstable` warning at `start` (D121a, D129a) | (e), (a) | U6 names the *order* tasks run in; it does not say tasks may run at the same time or on other threads. A program that prints from two independent tasks (a task with no arguments, started as a plain function and not as a method of a mutable object, is free) will see interleaving the day threads are on by default. | Extend U6's "what may change" to "on which thread a task runs, how many run at the same time, and so the order of output of independent tasks"; the warning text may stay. Keep it unfrozen. |
| **B3** | **`socket.Socket`, `Server`, `DatagramSocket` public fields** (`std/socket.tom:112-115, 238-242, 307-310`; D76c documents `peer_host`, `peer_port`, `fd`, `server.port`); **`requests.Response`** (`requests.tom:69-75`) | (e) (shared `Socket`), (a), (b) | A shared class's fields are read by several threads. `peer_host`/`peer_port` are set once in `@init`; `fd` changes on `close()`. The std promise freezes their *readability*, not mutability, but if they stay plain mutable `str` fields a shared `Socket` cannot be safe (retain/release of a `str` field races). | Make `peer_host` and `peer_port` (and `host`, `port` of the others) **`const`** (D12o: enforced after init; reading is unchanged). Leave `fd` a readable `int` and say that scalar fields of shared classes are accessed atomically. Leave `Response` alone: it is a mutable value of one island. |
| **B4** | **The reserved marker list** (D113a, `docs/releasing.md` Compatibility) | (e) | `@frozen` and `@shared` are the natural spellings; a program that uses `shared` or `frozen` as an entry name today would break the day they are defined, and the list "changes only before 1.0 or in a minor release with a Breaking changes entry". | Add `shared` and `frozen` to the reserved marker names before 1.0 (a program may not use them as entry names, E613). Define them later. Same reasoning as D164a, which reserved `with` for the same reason. If Davis prefers other spellings, the point is to reserve *something*. |
| B5 | **Std API shapes planned now**: `sqlite3`, the database driver and pools, the ORM seed, the HTTP server (`docs/next-features.md:131`, Davis's plans) | (e), (a), (b) | Once shipped, the std promise freezes a shape. A public mutable `conn.row_factory`, a callback API, a class that hands out "the" connection as a global, or a handle that is only safe on one thread would have to be removed after a deprecation cycle. | Follow the five rules in section 4.7. Mark the new modules **unstable** (a new row on the unstable list, "U9, `sqlite3` and the server") until they have been used by a flight server and an ORM seed, as U7 did for the shell-to-Tomato std. This keeps Davis's "freeze less". |
| B6 | **`asyncio.Queue`, `Lock`, `Semaphore`, `Event` semantics** (D76a, D76e, `docs/locks-design.md`) | (e) | Their cancellation and hand-off rules are specified in the design, but the *implementation* is Tomato code on `_park`/`_unpark` and plain lists, which cannot be shared. | Nothing to freeze: keep the documented semantics as *the* spec, and note in the docs that the implementation may change. No code change before 1.0. |
| B7 | **D58a, D76b, D58d** (error delivery, cancel reaches `await f()`, cancel of a waiter) | (e) | They are cross-task rules; on islands they hold unchanged (sections 4.5). | None. Record that they are promised per island and across islands alike. |
| B8 | **`task[T]` handles and `async for` over statuses** (D51a-c) | (e) | A handle must be thread-safe; two tasks reading one task's statuses is already "not built". | None. Keep "two tasks reading the same statuses" unbuilt and unpromised. |
| B9 | **Closures, bound methods as values, module-level mutable variables, class static fields** (all absent today; D63a "not built") | (e), (b) | The whole boundary argument rests on their absence. A later feature that adds them must define sendability for what it captures or holds, or it silently lets two islands share an object. *(Closures landed in D180a, by value: a capturing lambda keeps the values, so a captured list is shared with the function that made it. Constants computed from expressions landed in D181a; they are read-only values worked out before the entry point, so they are not mutable module state.)* | Not a 1.0 change: freeze nothing about them, and record the rule in the language design review: *a closure is sendable if and only if everything it captures is; a module variable is island-local or atomic.* Do not add module-level mutable state without a design pass. |
| B10 | **`!name(...)` FFI** (D27b) | (e), (b) | A program can call any C function and hold raw pointers; nothing can check them across islands. | Document it: FFI values are unchecked and "thread-safe at the programmer's risk". No promise to add. |
| B11 | **Error classes with mutable fields crossing a task boundary** (D58a, `std/errors.txt`) | (e) | `await t` re-raises the task's error "at each await"; a user error class with a list field cannot be shared by two islands. | None before 1.0. Decide the snapshot rule (question 7) when stage 3 is built; it only affects free tasks. |
| B12 | **Process-wide std state**: `os.chdir`, `os.putenv`, `signal.watch`, `sys.exit` (U7: the processes-and-files std is already unstable) | (e), (a), (b) | They are global effects, not per-task. | Already unstable (U7). Say in the docs: process-wide, island 0 for signals. Nothing to freeze. |
| B13 | **Debug leak report and `TOMATO_GC_STATS`** | all | Counters become per worker. | Already not promised (triage judgment 11). |
| B14 | **Error ids** (`std/errors_frozen.txt`, append-only) | all | A new "not sendable" diagnostic and a runtime error for a cancelled blocking job need ids. | Nothing before 1.0 (the table is append-only; new lines go at the end). Do not reserve ids. |

**What to mark provisional or unfrozen now:** B2 (widen U6) and B5 (a new unstable row for `sqlite3`, the database driver and the HTTP server). Everything in sections 4.1 to 4.4 is runtime internals, which nothing promises. The `TOMATO_THREADS` switch, like `TOMATO_CLOCK`, is unfrozen by U6.

---

## 6. The staged plan, in the order I would do it

Each stage ships by itself and none needs the next.

| Stage | What | Needs from 1.0 | Behaviour change for programs | Before 1.0? |
| --- | --- | --- | --- | --- |
| **0. Decisions** | Section 5's B1 to B5 as documentation and the reserved names; decide the questions in section 10 | itself | none | **yes** |
| **1. Blocking pool** | A runtime thread pool for C calls that block, run under the single-threaded scheduler, completing through a thread-safe queue that `tomato_sched_idle` drains (the DNS resolver's pattern). First users: `sqlite3` (new), async file reads and writes, `sys.run` (no longer blocks every task), `getaddrinfo`. Cancel releases the task at once; the job finishes later; `sqlite3_interrupt` for statements | none | none (it removes blocking; U7 covers `sys`) | **yes (the first step)** |
| **2. Thread-ready runtime** | No behaviour change, one worker: `@tomato_exc` and the "last result" accessors `thread_local`; runtime globals gathered into a `Sched` struct; atomic task-state word with the cancel flag moved out of the type word; a `shared` header bit with the two-branch `retain`/`release`, **off in the single-thread flavour**; thread-local allocator caches; per-thread stack guard; ThreadSanitizer and stress targets in the test suite | none | none; the single-thread flavour keeps today's code paths | optional; it is invisible and unpromised, and it is the risky part to start early |
| **3. Free tasks, opt-in** | Compiler: a `sendable` property of types (like `Mod.flat_type`), free-or-pinned decision per `start`, `@frozen` and `@shared` (std only), `--explain-islands`. Runtime: islands, N workers, reactor thread, cross-island wake and cancel, deadlock detection, shared `Socket`, `Queue`, `Lock`, `Semaphore`, `Event`. Off by default (`TOMATO_THREADS=1`); on with `TOMATO_THREADS=N` | B1-B4 done | none while off; with it on, only output order and timing (U6) | **no** (after 1.0, behind an unstable switch) |
| **4. On by default** | Default `N = cores` for programs that contain free tasks, after a bake-in release with the switch available. `tomato test`, the repl and the browser stay at one worker | stage 3 shipped and used | output order of independent tasks (U6, listed in the changelog) | after 1.0, a minor release |
| **5. Optional extras** | Mutable results by move (a result moved when the awaited handle is unique, copied otherwise); explicit `move` or "last use" analysis for arguments; a shared concurrent map and cache; user-defined `@shared` classes; `threading.Mutex[T]`; a worker-process helper in std (option (c) as a library) | stage 4 | additive | after 1.0, each on demand |

### The first thing to build before 1.0

**Stage 1, the blocking pool, with `sqlite3` as its first user.** It is std-additive (the freeze only adds), invisible to the language, needs no atomic counts, answers Davis's database and connection-pool wish directly (N connections, N concurrent queries), and teaches the project the hardest part of everything after it: completing a task from another thread, and cancelling a task whose work is already in flight. Its constraints on what it may touch are exactly the rules the resolver already follows: the thread owns copied arguments and never touches Tomato objects or scheduler state.

If Davis wants to start earlier on the runtime, **stage 2 can land before 1.0 behind the single-thread flavour**, because nothing it changes is promised. I recommend doing it right after stage 1: it carries all the risk of later stages (TLS, atomics, allocator) while the language is still not frozen, and the single-thread flavour makes it testable against every existing benchmark.

### Explicitly left for after 1.0

Stages 3 to 5 as a whole; mutable `await` results across islands; a shared map; user-defined shared classes; `threading` as a module; any multi-threaded WebAssembly; cross-process task migration.

---

## 7. Cost numbers

### 7.1 What was measured

Three copies of `runtime/tomato_rt.c` in a scratch folder (nothing in the repository changed), each linked with the release IR of the benchmark (`tomato compile --mode release`, clang 21.1.8, runtime merged as bitcode with `-O2`, as `tomato build` does where the linker lacks LTO):

- **base**: the runtime as it is.
- **atomic**: `tomato_retain` is a relaxed `fetch_add`, `tomato_release` and `tomato_release_flat` an acquire-release `fetch_sub` (the cost of option (b), and of marking every object shared).
- **shared-bit**: `retain` and `release` first test bit 37 of the type word, which is never set, and take the plain path (the cost of option (e) for a program that has free tasks but whose hot objects stay in one island).
- **TLS**: the IR's `@tomato_exc` changed from `global` to `thread_local global` (the error word of section 4.3).

Method: full inputs of `benchmarks/sizes.txt`, user CPU time (`/usr/bin/time %U`), pinned to one core with `taskset`, the **minimum of seven runs** (the machine is a shared 128-CPU host with a load average around 80, as for the earlier Linux snapshots in `docs/performance.md`; a minimum is the least noisy summary under such load, medians were not taken).

### 7.2 Results

Seconds of user CPU time (minimum of seven), and the ratio to base. 13 of the 25 benchmarks, chosen for heavy use of objects, text and lists, with `fib` and `matmul` as controls.

| Benchmark | base | atomic | shared-bit | TLS error word |
| --- | ---: | ---: | ---: | ---: |
| binary_trees | 0.39 | 0.58 (1.49) | 0.39 (1.00) | 0.38 (0.97) |
| objects | 1.44 | 1.40 (0.97) | 1.39 (0.97) | 1.41 (0.98) |
| strings | 0.74 | 0.65 (0.88) | 0.67 (0.91) | 0.72 (0.97) |
| wordcount | 0.30 | 0.28 (0.93) | 0.27 (0.90) | 0.26 (0.87) |
| sort | 0.32 | 0.30 (0.94) | 0.31 (0.97) | 0.32 (1.00) |
| hof | 0.28 | 0.28 (1.00) | 0.26 (0.93) | 0.27 (0.96) |
| kmers | 0.70 | 0.76 (1.09) | 0.74 (1.06) | 0.72 (1.03) |
| tokenize | 0.22 | 0.23 (1.05) | 0.23 (1.05) | 0.22 (1.00) |
| quicksort | 0.33 | 0.33 (1.00) | 0.32 (0.97) | 0.33 (1.00) |
| dijkstra | 0.07 | 0.07 (1.00) | 0.07 (1.00) | 0.08 (1.14) |
| nbody | 0.29 | 0.40 (1.38) | 0.30 (1.03) | 0.28 (0.97) |
| matmul | 0.14 | 0.14 (1.00) | 0.14 (1.00) | 0.14 (1.00) |
| fib | 0.21 | 0.19 (0.90) | 0.19 (0.90) | 0.18 (0.86) |

An earlier, unpinned try on `binary_trees` gave 0.42 s base against 1.19 s and 1.63 s atomic: on a loaded host, atomics that miss the pinned core's cache cost much more than the table shows. The table's pinned figure is the conservative one.

### 7.3 Reading them

- **Run-to-run noise on this host is about ±10 %** (base `strings` 0.74 s against 0.65 s for a variant that only adds work). Differences inside that band mean nothing.
- **Atomic counts everywhere (option (b))**: clearly slower where objects are made and dropped in a tight loop: **`binary_trees` 1.49x, `nbody` 1.38x**, `kmers` 1.09x; inside the noise elsewhere. `docs/performance.md` ("refcount bookkeeping") already found that retain and release were 16 of 51 instructions per item in `objects`' loop, so the cost follows the count traffic, and the allocation-heavy benchmarks are the ones where Tomato is already furthest behind Go and Rust (`binary_trees` 3.87x Go on the M3 Pro snapshot).
- **The shared-bit test (option (e))**: no benchmark is outside the noise (`kmers` 1.06x is the largest; `binary_trees` 1.00x). The test reads the type word, which sits in the same cache line as the count, and is predicted perfectly when nothing is shared.
- **A thread-local `@tomato_exc`**: no difference on Linux x86-64 (an executable's TLS is one `%fs`-relative load). Not measured on macOS.
- So a program that uses free tasks pays about nothing on its island objects, and the single-thread flavour pays exactly nothing. Atomic counts as the general rule would cost up to about 1.5x on object-heavy code.

### 7.4 What this does not measure

- Contention. Atomics are cheap when one thread owns the cache line; shared objects touched by many cores (a shared config read by every handler) pay cache-line bouncing, which is the reason to mark only what crosses, and to copy tiny values instead (a small `str` needs no sharing: an interned or immortal literal has no count at all).
- macOS (Apple M-series): the code above ran on Linux x86-64; atomics on arm64 with LSE are cheaper, TLS access is dearer [?].
- The cost of the publication walk, work stealing, the reactor or the blocking pool (nothing of it is built).

---

## 8. Implementation notes and risks

- **Where the races will be**: the task-state CAS (wake versus cancel versus completion), quiescence detection, the cross-island hand-off of a lock, the publication walk (an object must be fully marked before another thread can see it), and the allocator's cross-thread frees. Each needs a targeted stress test; a ThreadSanitizer build of the runtime and of a few programs belongs in stage 2, not in stage 3 [I].
- **The compiler** needs a `sendable` predicate on types, parallel to the `flat_type` predicate that already decides which releases can skip the type tables (`docs/performance.md`, "refcount bookkeeping"); generic classes make it depend on type arguments. A conservative answer ("not sendable") is always safe: it only costs parallelism.
- **Reproducibility**: bug reports from threaded programs are harder; `TOMATO_THREADS=1` must always give the old schedule, and the test runner defaults to it.
- **Explainability**: the main user-facing risk is a `start` that silently stays serial. A warning at compile time for the common cases (a mutable argument) and `--explain-islands` mitigate it; it must never be an error, or existing programs break.

---

## 9. Alternatives not chosen, in one place

| Design | Reason not chosen |
| --- | --- |
| (b), Go-style shared memory | breaks P85/D51b; atomic counts everywhere; memory-unsafe races under reference counting (section 2) |
| Free-by-default with copying of non-sendable arguments (Erlang style) | copying silently changes meaning for a program that passes a list to a task and reads it later (it works today); pinning keeps today's meaning |
| An explicit `start parallel f(x)` that errors for unsendable arguments | more predictable, but needs a new spelling and a language change; "programs keep writing `start`" was the ask. It can still be added after 1.0 as an optional assertion (question 3) |
| Per-thread event loops as the only model (option (a)) | a task cannot move; does not meet the target; but it is the right model for the browser if that ever needs parallelism |
| Making `list`, `dict` and `set` thread-safe | per-operation locks cost every program; iteration-while-mutating still needs a rule; it does not remove the need for island-style reasoning |
| Atomic counts only (no shared bit) | 1.49x on `binary_trees`, 1.38x on `nbody` [M]; the shared bit reduces that to a test too small to measure |

---

## 10. Open questions for Davis

Each has my recommendation first.

1. **Is "islands" the model?** Tasks that can reach a common mutable object run one at a time (as today); tasks with only sendable arguments run on any core. Alternatives: free-by-default with races (option (b), not recommended) or explicit parallel starts only. **Recommend yes.**
2. **Reword P85/D51b before 1.0 (B1) and widen U6 (B2)?** **Recommend yes, both**; docs only, and the only changes that are *forced*.
3. **Automatic placement, or also an explicit assertion?** Automatic (a `start` with sendable arguments is free). Later, an optional `start parallel` that is a compile error when it cannot be free. **Recommend automatic now, the assertion after 1.0 if programmers ask.**
4. **Reserve `shared` and `frozen` as marker names now (B4)?** **Recommend yes**; if you prefer `sendable` or `immutable`, say so, the point is to reserve before the list freezes.
5. **Which std classes are shared at launch?** `Queue[T]`, `Lock`, `Semaphore`, `Event`, `Socket`, `Server`, `DatagramSocket` and the database pool and connection. Not `Cache`, `Random`, `StringIO`, `Response`. **Recommend exactly these.** And make `peer_host`, `peer_port` (and the like) `const` before 1.0 (B3).
6. **Mutable results (`-> list[int]`) from free tasks.** Today a free task needs sendable result and status types. Options: copy at `await` (simple, costs a copy, keeps aliasing meaning for repeated awaits); move when the awaiter's handle is the only holder (O(1), subtle); require a `frozen` conversion. **Recommend: keep the restriction in stage 3, decide with data in stage 5.**
7. **Errors that cross.** A free task's error becomes a frozen snapshot (class, message, id, trace, sendable fields). Alternative: forbid free tasks that can raise a class with mutable fields (not checkable). **Recommend snapshot.**
8. **Is `sqlite3` (and the blocking pool) the first thing to build, and unstable at first?** **Recommend yes, with a new unstable-list row (B5)** until the flight server and the ORM seed have used it.
9. **The flight server's shared state.** In an in-memory SQLite database, or a shared concurrent map class, or one owner island fed by a `Queue`? **Recommend the database first** (needs nothing new), the shared map only if it measures as a bottleneck.
10. **Default thread count and testing.** `N = cores` for programs that contain free tasks (stage 4); `tomato test`, the repl and the playground at one worker so output stays deterministic. `TOMATO_THREADS` and any option name unstable under U6. **Recommend yes.**
11. **Worker processes (option (c)).** Offer a std `workers` helper after 1.0 for CPU-bound jobs and as the only parallelism where threads are off? **Recommend yes, later, as a library on `sys.spawn`** [I]: it needs no runtime change.
12. **Starting before 1.0.** Stages 0 and 1 before 1.0; stage 2 optionally (invisible, flavour-gated); stage 3 after. **Recommend that.** The alternative (stage 3 before 1.0) puts a large unproven runtime under the freeze for no freeze benefit.

---

## 11. What I could not verify

- **Whether native worker threads can call the generated resume function** (the scheduler loop is generated IR [V]; how a runtime thread would enter it was not read). It is a native-only question; the browser stays single-threaded.
- **macOS costs**: atomics and TLS on Apple silicon were not measured (the machine here is Linux x86-64).
- **GitHub Pages headers and service-worker workarounds** for `SharedArrayBuffer` (not tried); it does not matter for the recommendation, which keeps the browser single-threaded.
- **SQLite's thread-safety on the host's libsqlite3** (it depends on how the library was built; serialized mode is the usual default) and `getrandom`/`arc4random` thread safety on every platform.
- **Whether the idle `tomato_sched_idle` path, curl's multi handle and the input queue can be driven from a reactor thread without reordering their current behaviour**: sketched, not prototyped.
- **No ThreadSanitizer or stress run exists** for any of this; the race list in section 8 is from reading, not from running.
- **The 1.49x and "too small to measure" figures** are from the benchmarks in this repository on one machine, one compiler and pinned single-thread runs; contended behaviour on many cores was not measured.
- **`tuple` sendability depends on item types** (checked: a tuple cannot be changed, E165), and the compiler's handling of `const` fields on generic classes was not examined.
