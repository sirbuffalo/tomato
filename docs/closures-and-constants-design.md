# Closures and module constants before 1.0: a proposal

Status: **decided and built.** Davis chose the recommended answer to every question on 2026-11-30: closures are D180a and computed constants D181a in `docs/decisions.md` (the smaller points Q2, Q3, Q6, Q7, Q9 and Q12 follow the recommendations). Section 2.2's static objects are as described; constants are not made immortal: the start-up function stores counted values, which the end of the program releases, so a debug build's leak count stays exact.
Every choice is a numbered question (Q1 to Q12) with the recommended answer marked **(rec)**. His principle: *"I prefer to freeze less than more."*
So each recommendation is the smallest rule that is useful and leaves 1.1 and later room. Anything a program may do that is not allowed today
can be allowed later without breaking a 1.0 program; the reverse (taking a rule back) cannot. That is why a stricter first rule is cheap and a looser one is not.

Sources: `docs/next-features.md` section 3 (items 3 and 4), `docs/language-design-review.md` 3.2, `docs/architecture-review.md` (B2 and question 3),
D47a (no top-level code), D49b (`const name = literal`), D63a (function values), D53c (a function's variables are function-wide), D29d and D36a
(the cycle collector), D05a (objects are shared, numbers are values). `docs/threads-design.md` landed on `main` while this was built (D179a, islands). Its sendable types list function values as sendable "because they do not capture"; with D180a a closure is sendable only if everything it captured is, and the type `fn(...)` does not say that, so stage 3 of the threads design must decide again (a note is in its section 3.1 and in row B9). Constants (D181a) are read-only values worked out before any task starts, which that design's boundary argument needs.

---

## 1. What the compiler does today (facts, `[V]` = read in the source)

- A function value has the type `fn(int, int) -> int` and is **a bare code pointer**: `llvm_type` gives `ptr` for it, it has no count, and no collector table
  (`compiler.tom:546`, `:558`) `[V]`.
- A lambda `x -> expr` is **lifted** to a module-level function `_lambdaN` and its value is that function's address (`lambda_value`, `compiler.tom:8247`). It may read only its
  own parameters and global names; any other name of the enclosing function is "a lambda cannot use the variable 'k'" (`compiler.tom:8259`) `[V]`.
- Lambda parameter types come from the expected type (`E152`-style message "a lambda needs to know its parameter types") `[V]`.
- A function declared in a block (`def` inside a function, a loop or an `if`) is E149 (`parser.tom:967`, `std/errors.txt:149`) `[V]`.
- Not values today: methods and bound methods (`obj.method`), generic functions, async functions, generators (D63a) `[V]`.
- The runtime sort can call a function value from C (`tomato_list_sorted_cmp`, native builds only; the browser build uses the sort written in Tomato: `tomato_callbacks()` is 0 there) `[V]`.
- `const name = literal` and `export const name = literal` are **inlined**: the compiler keeps the literal in `mod.consts` and pastes it at every use (`compiler.tom:15789`); anything
  that is not an int, float, text, bytes or bool literal (a leading `-` is allowed) is "a constant is not code: write its value as a literal" `[V]`.
- Objects: a header with a type word, a count, and the collector's colour bits, then fields. A per-class table in the generated code lists which offsets hold counted
  references (`tomato_kinds`, `tomato_offsets`); the collector walks those (`each_child`, `tomato_rt.c:5240`). An object marked immortal (a text literal) is never counted or freed `[V]`.

---

## 2. Closures

### 2.1 The proposal in one example

```
def adder(k: int) -> fn(int) -> int:
    return x -> x + k           # today: error, the lambda cannot use k

def main():
    add3 = adder(3)
    print(add3(4))              # 7
    names = ['b', 'a']
    prefix = 'n_'
    print(sorted(names, key=s -> prefix + s))
```

### 2.2 How a function value would be represented (needed by every option below)

A capturing function value cannot stay a bare code pointer. The smallest change that serves all options:

- **Every function value is a pointer to a heap object** `{header, code pointer, captured values...}`, called as `code(env, args...)`.
- A **named function** (and a lambda that captures nothing) gets one **static, immortal** object made at compile time. It is never counted and never freed, so passing `double` around costs
  what it costs now, apart from the extra `env` argument. (The lifted function gets a one-line wrapper or a hidden first parameter that it ignores.)
- A **capturing lambda** allocates an environment object at the point the lambda is evaluated, with one field per captured name, and **retains** each captured heap value
  (text, list, object, another function value). Releasing the last reference to the closure releases the captures.
- The compiler already knows how to emit a class-like type with a field table. Each capturing lambda gets a **hidden class** (`_closureN`) whose fields are the captured names, plus the
  code pointer in a slot the collector does not list (an unlisted slot, like a `bool` or `float` field today). So counting and the cycle collector need **no new mechanism**, only a new type per site.
- The function-value type does not change: `fn(int) -> int` still names the signature only, so a closure and a named function are interchangeable. Not comparable, not printable, not a dict key, as D63a says.
- The C runtime sort that calls a function value from C passes the environment too (one extra argument; the Tomato-written fallback is unchanged).

**Counting.** A function value becomes a counted type (`is_rc`). A local holding a closure is released at the end of its life like any other object; a closure stored in a field, a list or returned is retained and released
by the same code paths. The cost is one allocation per evaluation of a *capturing* lambda, none for a non-capturing one.

**Cycle collector.** A closure can be in a cycle only when it captures something that reaches it again, for example `self.callback = x -> self.handle(x)`: the object holds the closure and the closure holds the object.
The hidden class's table makes the collector find and free it (D29d). With capture by value (Q1 option A) a closure can never capture *itself* (the variable is not assigned yet when the lambda is evaluated), so the only cycles
are through an object, the same cycles a class with two fields already makes. With capture by reference (option B) a closure stored in the variable it captures is a one-variable cycle, which is common (`f = n -> f(n - 1)`).

**Async tasks.** An `async` function's frame is an object the collector already follows, so a closure held in a frame is an ordinary field there. A closure may be called from an async function; the closure's own body is a
plain function (it cannot `await`), so it never suspends. `start`, `await` and `async` lambdas are **not** part of this proposal (see Q5). The collector must also follow a closure held in a *parked* task's frame; that follows from it being a frame field.

**Threads (`docs/threads-design.md` not on main).** What a closure needs from a thread-pool design: (a) the environment is created by one task and then only read, so if captures are immutable snapshots (option A) a closure
is as safe to hand to another thread as the values it captured; (b) the counts of the captured heap values are shared, so they need the same atomic treatment any shared object needs, no extra rule; (c) option B
(shared mutable cells) would make every captured variable a shared mutable location, so it needs a lock or atomic store per cell. Option A is therefore the one that stays out of the thread design's way.

**WebAssembly.** The browser build compiles the same generated IR and runs it in the JS interpreter (`site/wasm/llvm.js`). Heap objects, tables and indirect calls through a loaded code pointer are ordinary IR, so no new runtime
facility is needed; the cases to check are an indirect call through a pointer loaded from the heap (today pointers come from `@tomato.name`) and the C-callback sort (already disabled there). `site/wasm/*.wasm` is rebuilt, never merged by hand.

### 2.3 The options

**Q1. What does a lambda capture?**

- **A (rec). By value, at the moment the lambda is evaluated** (a snapshot of the variable). The lambda is one expression, so it cannot assign anyway; a later change to the variable in the function is not seen:

  ```
  k = 1
  f = x -> x + k
  k = 2
  print(f(0))        # 1
  ```

  Fits D05a (numbers are values; an object variable captures the *same shared object*, so `xs.append(...)` through a captured list is seen by both). It avoids the Python surprise of a loop variable captured by
  every closure of the loop (`[i -> i + n for n in ...]`-style bugs), needs no cells, makes no self-cycle, and is thread-neutral. The architecture review's question 3 recommended this too. `docs/language-design-review.md` 3.2 proposed by reference; this proposal replaces that suggestion, and says why above.
- B. By reference: the closure sees the variable's current value, and with an inner `def` (Q4) could assign it. Needs a heap cell for every captured variable that is ever assigned after the capture (a compile-time analysis), shared mutable state across closures and threads, and self-cycles.
- C. By value but **copying** the object too (deep snapshot): contradicts D05a, expensive; listed only for completeness.

*Frozen at 1.0 with A:* "a capturing lambda keeps the value the variable had when the lambda was evaluated; objects are shared as usual." *Left open:* an explicit way to share a mutable variable (a later `nonlocal` or a cell type) can be added without changing any A program.

**Q2. Which names can a lambda capture?**

- **A (rec). Any local variable or parameter of the enclosing function, including `self`, that is assigned when the lambda is evaluated** (the usual "unassigned" error, `errors.md`, applies at the capture point, not at the call). Nested lambdas capture through the outer lambda.
- B. Only parameters and variables never reassigned. Smaller, but needs a "never assigned again" analysis and an error message for a rule that A needs no rule for.

Captured values need no restriction on type (numbers, text, lists, objects, other function values): with by-value capture an immutable-only rule buys nothing (Q1 rec) and would block `self`, the main use.

**Q3. Does a loop variable captured in a loop see the iteration's value?** With Q1 rec, yes, trivially (each evaluation snapshots). Listed because it is the test that distinguishes A from B and must be in `tests/programs`:

```
fs: list[fn() -> int] = []
for i in range(3):
    fs.append(() -> i)
print(fs[0](), fs[1](), fs[2]())     # 0 1 2   (by reference would print 2 2 2)
```

Needs no decision beyond Q1 (listed for the record).

**Q4. Inner `def` (E149).**

- **A (rec). Keep E149 for 1.0.** A one-expression lambda plus a top-level helper covers a callback with context (`x -> helper(x, k)`). An inner `def` is a statement list that can recurse, assign and `return`, and wants Q1 B-like answers (a recursive inner function captures itself; it is a function-wide variable, D53c).
  Allowing it later is purely additive (E149 is an error today).
- B. Allow `def name(params) -> T:` in a function body as a named closure with the Q1 rule (capture by value when the definition runs; the name is assigned after, so it cannot call itself without a way to refer to itself). Real work: the lambda machinery plus statements, `return` inside, errors and tracebacks naming `outer.inner`.

*Frozen at 1.0 with A:* nothing new (E149 stays an error). The risk is only that a later inner `def` has to pick a self-reference rule; with by-value capture it can say "a name defined by `def` can call itself" without changing lambdas.

**Q5. Function values for bound methods, generic functions, async functions.**

- **A (rec). Not at 1.0.** Closures make `x -> obj.method(x)` possible, so every case can be written; what is missing is only the short form `obj.method`. Bound methods are also the one with a semantic choice (does the value call the *static* method or the *dynamic* one? with by-value capture it is "a closure over the object", so dynamic dispatch like a call).
  Generic function values need an explicit type-argument syntax (`identity[int]`) that does not exist for calls today. Async function values need a rule for what calling one returns (`task[T]`) and for `await`.
- B. Bound methods only: `obj.method` where `obj` is a variable, field or call result, with the type taken from the method, equal to the lambda `(a, b) -> obj.method(a, b)` (the object captured by value). Small once Q1 is built.
- C. Also generic function values and async function values.

*Frozen with A:* nothing. *Left open:* all three, additively.

**Q6. Lambda typing: keep "needs a known parameter type"?** (E152-style rule, `compiler.tom:8251`)

- **A (rec). Keep as is** (parameter types from the expected `fn` type; the result type from the body when the context writes `?`). A captured name already has a known type, so capture adds no inference.
- B. Also allow lambdas with written types: `(x: int) -> x + k` outside an expected type. A syntax addition; additive later.

**Q7. What a closure can hold and where it can go.** With Q1 rec: a closure can be a local, parameter, return value, list item, class field (as function values already can). Still **not** comparable, printable, a dict key or set item, or `fn(...) | None`
(D63a stands; optional function values stay open). A closure can be an argument of `sorted(key=)`, `map` and `filter`, as lambdas already are: the capturing `key=s -> prefix + s` works with no further rule.

### 2.4 What is built, if Davis accepts the recommendations

1. Function values become counted pointers to `{header, code, captures}`; named functions get immortal static objects and a trampoline that drops `env`.
2. A lambda that reads an enclosing local becomes a capturing lambda: capture analysis (the free names already found by `names_read`), a hidden class per site, an allocation at evaluation, and the lifted function reads its captures from `env`.
3. The runtime sort callback and the tables of `tomato_kinds` get the `env` argument and the hidden classes.
4. E-codes: the "a lambda cannot use the variable" error goes away; no new codes needed for A (unassigned capture reuses `unassigned`); E149 stays.
5. Tests: capture of a parameter, a local, `self`, a loop variable (Q3), nested lambdas, a closure stored in a field forming a cycle (collector frees it, checked by the leak test), a closure returned from a function and called after it returned, `sorted(key=)` with a capture, a closure called from an async function and from a `start`ed task, leak-free under AddressSanitizer, the browser build.

*Frozen at 1.0:* the `fn(...)` type, calls, the capture-by-value rule, "no inner def", "no comparison". *Left open:* by-reference sharing, inner `def`, bound methods and generic function values, optional function values, explicit lambda parameter types, `async` lambdas.

---

## 3. Module-level constants

### 3.1 The proposal in one example

```
# std/mylib.tom
export const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const SECONDS_PER_DAY = 24 * 60 * 60
export const MINUTES_PER_DAY = SECONDS_PER_DAY // 60
export const LIMITS = {'small': 10, 'large': 1000 * MINUTES_PER_DAY}
export const GREETING = 'Hello, ' + 'world'
export const NAMES = [n.upper() for n in ['a', 'b']]      # only if Q9 allows calls

def day_name(i: int) -> str:
    return DAYS[i % 7]
```

### 3.2 Rules and options

**Q8. Which expressions are allowed?**

- **A (rec). Literals, other constants (this module's or imported), operators, f-strings, conditional expressions, and list, tuple, set and dict literals of those** (a constant of type `list[...]`, `dict[...]`, `tuple`, `set`, `int`, `float`, `str`, `bytes`, `bool`). No function or method calls, no comprehensions, no class instances, no function values, no `await`/`start`.
  It covers fixed tables, default settings and constants computed from other constants and text, which is what library code needs. It cannot *do* anything (no input, no clock, no output), so evaluation order is invisible except through errors (Q10).
- B. A, plus calls of built-in functions and methods (`len`, `str.split`, `min`...) and comprehensions over constants. Convenient (`'a b c'.split(' ')`, a table built by a comprehension); the built-in set must be stated and frozen, and some built-ins read state (`print`, `input`, `time`).
- C. Any expression, including calls of the program's own functions. Most useful (the CRC-32 table, today rebuilt on every call, `docs/wave2-api-sheets.md`), and most frozen: a constant could print, start tasks, depend on module state, or call a function that uses a constant that is not initialised yet.

*Why A:* B and C are additions to A; neither can be taken back. D47a's "a constant is not code" keeps its meaning (constants are *data expressions*).
The CRC table stays a per-call cost until 1.1 allows calls.

**Q9. Annotations.** `const NAME: list[int] = []` (an empty collection needs a type).

- **A (rec). Optional annotation, same syntax as a variable declaration.** Without one, the type is the expression's type (a `list[int]` from `[1, 2]`).
- B. Never (empty literals not possible).

**Q10. When is the value computed, and what if it fails?**

- **A (rec). At program start, before the entry point runs, in dependency order; an error stops the program before `main`.** The compiler works out which constants refer to which (including across modules); a generated init function evaluates them in an order where each comes after those it uses.
  *Which* constants: those reachable from the compiled functions (an unused `export const` in a library the program imports costs nothing). A scalar constant whose value is one literal (all of D49b's today) stays **inlined with no memory and no start-up cost**.
  A failure (`1 // 0`, an index out of range in a literal expression, an out-of-memory) is a normal runtime error with the constant's name and line, reported before `main`. A **cycle** (`const A = B + 1`, `const B = A`) is a **compile error** naming the cycle (new code).
  The order between *independent* constants is not specified (nothing observable with Q8 A); across modules only the dependency order matters, never import order.
- B. At compile time: the compiler evaluates the expression. Needs a constant folder for every operator and for list and dict literals, and an object-code form for collections; no start-up cost and no runtime failure, but the compiler grows an interpreter for the allowed expressions. Floating-point and big-number edge cases then have two implementations.
- C. Lazily at first use. A flag test on every read, a defined point for errors to appear (far from the constant), and a data race if two threads touch it first. Nothing in Q8 A needs it.

*Frozen with A:* "a constant's value is computed before `main`, in dependency order; a failure stops the program at start; a cycle is a compile error." *Left open:* calls (Q8), laziness, constants of class type.

**Q11. Mutability of a constant list, dict or set.**

- **A (rec). A constant is a value: every use that is not a plain read sees the same elements but a copy.** `DAYS[i]`, `len(DAYS)`, `for d in DAYS`, `x in DAYS`, `DAYS[a:b]`, `DAYS.get(k)`... read the one stored object; passing or assigning it
  (`xs = DAYS`, `f(DAYS)`) copies it (deep, for a list of lists), so `xs.append(...)` cannot change the constant, and the constant cannot be assigned to or modified (`DAYS.append(x)` and `DAYS[0] = 'x'` are compile errors: "DAYS is a constant").
  Behaves as if the expression were written at the use site, which is how scalar constants already behave. Cost: O(n) for passing a big table to a function that only reads it (documented; a `tuple` constant needs no copy because it is immutable).
  The stored objects are **immortal** (no counting, no collector), so reads are as cheap as a global and thread-safe.
- B. The stored object is shared and **frozen**: a mutation stops the program ("cannot modify a constant"). Needs a check in every mutating list, dict and set operation, including the inlined fast paths the compiler emits, i.e. a run-time cost on all code and a larger runtime change. No copy when passing.
- C. Only immutable types are allowed (`tuple`, `str`, numbers, `bytes`): lists and dicts are refused. Smallest of all, but excludes what Davis asked for (lists, dicts).

*Frozen with A:* "a constant list or dict is read-only by construction; a use that needs a list gets a copy." *Left open:* a frozen-list type, B's shared-and-checked form, constants of class type.

**Q12. Scope, export and the repl.**

- **A (rec). Same as today: `const` and `export const` at the top level of a module only; `export` makes it importable by `from m import NAME` and `m.NAME`; a local variable of the same name hides it (D49b); no constants inside functions; in the repl a constant is evaluated when the line runs.**
- B. Also allow `const` inside a function (a local that cannot be reassigned). Additive; not needed.

### 3.3 Interaction with the rest

- **Ref counting and the collector.** The stored collections are immortal: the compiler marks them so counts never change and the collector never traverses them (immortal objects already exist for text literals). A constant cannot hold a closure or object (Q8), so nothing in it can reach a mutable object and the collector has nothing to check. Copies made by Q11 A are ordinary counted objects.
- **Async and threads.** Nothing runs inside a constant, and the stored data is read-only and immortal, so tasks and threads can read it without locks or counts. The init function runs once, before any task starts. (When a thread pool lands, it must start after the init function, which already holds if init runs before `main`.)
- **WebAssembly.** The init function is generated Tomato code, so the browser build runs it like any function. The static data is ordinary IR globals. No runtime change is needed for scalar constants; collection constants need a small runtime helper to build and mark immortal lists and dicts, shared with the native build. `site/wasm/*.wasm` is rebuilt.
- **Repl and `tomato test`.** The repl replays its session, so a constant defined there is evaluated again per replay (cheap). `tomato test` runs init once per process before the tests.
- **Errors.** New: a constant cycle; a call, comprehension or other disallowed expression (reusing the "a constant is not code" text, now listing what is allowed); a modification of a constant. Existing: the runtime errors of an expression.
- **Frozen at 1.0:** Q8 A (the allowed expression set), Q10 A, Q11 A. **Left open:** calls and comprehensions in constants, constants of class type, function values in constants, lazy evaluation, shared frozen collections.

---

## 4. Order of work if accepted (small slices, one full test run each)

1. Function values as counted pointers; named functions via static objects; no new feature visible (all existing tests pass; `tomato_list_sorted_cmp` gets `env`).
2. Capturing lambdas (Q1 to Q3, Q6, Q7): capture analysis, hidden class, tests, spec and decision.
3. Computed scalar constants and dependency order, init function before `main` (Q8 to Q10, Q12).
4. Collection constants, immortal data, copy on non-read use, "is a constant" errors (Q11).
5. Optional: bound methods (Q5 B) if Davis chooses it.
6. Each slice: `tests/programs` with expected output, error-code tests, `docs/specification.md`, `docs/decisions.md` (new D numbers; renumber after merging `main`), the error table (`std/errors.txt`, `docs/errors.md`), `docs/changelog.md`, regenerate (never hand-merge) `compiler/bootstrap/tomato.ll` and `site/wasm/*.wasm`.

## 5. What this does not decide

- Threads (D179a, designed on `main`, not built): nothing here blocks the thread pool; Q1 A and Q8/Q10/Q11 A were chosen to need no locks. Open for its stage 3: whether a function value is sendable (it is only when its captures are).
- Modules' *mutable* state (`next-features.md` section 3, item 3, option i): a read-only constant is not mutable module state. A shared mutable singleton (a cache, a counter, a root logger) is a different feature and is **not** proposed.
- Decorators, `functools.partial`, `contextmanager`: they need bound methods and generic function values (Q5 B/C) and a decorator syntax; none of it is frozen by this proposal.
