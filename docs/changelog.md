# Changelog

What changed in each release, for people who use Tomato. The GitHub release page also lists every merged commit
(`release/release.sh` creates it with `--generate-notes`); this file is the short, readable version. Decision numbers
(D78a and so on) point into `docs/decisions.md`.

From 1.0.0 on the language (syntax and rules) is frozen: a program that works on 1.0.0 works the same on every later 1.x
release (except the 8 features on the unstable list in `docs/provisional.md`, which can change in any release). The standard
library follows Python's rule: a module or function may be removed in a new minor version (1.1.0 and later), but only after an
earlier minor version deprecated it with a compile-time warning (its section lists it under **Deprecated**); otherwise std only
adds. A minor version's section lists each change that can break a program under **Breaking changes**; a patch release has
none (`docs/releasing.md`, Compatibility). When the Unicode version behind the text functions changes, the changelog names it
(it is not part of the promise). `tomato update` installs patch releases at once and a new minor version only with `tomato update --minor`.

## 1.0.0 (draft, not released yet)

Everything since v0.51 (2026-11-23). From this release on, versions are MAJOR.MINOR.PATCH (the releases before were
numbered 0.1 to 0.51), with pre-releases such as 1.1.0-rc.1 that only `tomato update --pre` installs; `tomato update`
on an older install moves to 1.0.0 as usual.

### Breaking changes

- `await sleep` and the `asyncio` timeouts run on real time in a native program (D160a): a computation that takes two seconds moves a five-second `wait_for` by two seconds, and `time.monotonic()` and the scheduler agree. Before, a native program ran on a logical clock that moved only when every task was waiting (D58c), so the output order of tasks that sleep did not depend on speed; it does now. The deterministic clock is the opt-in `TOMATO_CLOCK=logical` (an unstable switch, U6), and it is still the clock of `tomato test` (unless `TOMATO_CLOCK` is set) and of the browser.
- `with` is a reserved word (D164a): a program that used it as a name (a variable, parameter, function, field, import alias or keyword argument) stops with E335 and a help line that says to choose another name. It is reserved so that the `with` statement planned for 1.1 (D159a) breaks no program; the statement is not built.
- `tomato run` takes the entry as an option and the words after the file as inputs (D162a): `tomato run FILE [INPUTS...]`, and `tomato run --entry NAME FILE [INPUTS...]` for another entry than `main`, as `tomato build` has. The old form `tomato run FILE ENTRY INPUTS...` (`tomato run prog.tom main 5`) is refused with a one-line message (status 2) that says how to write it now, when the first input names an entry of the program; `tomato run prog.tom main 5` is `tomato run prog.tom 5`. A first input that is also an entry name takes `--` before it. `tomato test FILE ENTRY INPUTS...` and a built program's `ENTRY INPUTS...` are unchanged.
- The limits of `exp`, `**` and the `f` format (E528, E529) are fixed numbers, 65536 bits of exponent and 100000 digits before the point (D161a). The `[limits]` table of `tomato.toml` and `~/.tomato/config.toml` (D77g) is gone: a file that still has one stops `run`, `build`, `compile`, `test` and `config` with E696, which says to delete it (E541 to E543 are retired). `TomatoWasm.compile` of the website no longer takes the text of a `tomato.toml`.
- A module cannot be imported under a name the language provides: `import json as Error`, `import math as print`, `as self`, `as ValueError` are the error E690 (D153a); the alias was bound and then ignored (`raise Error('x')` still raised the built-in), with a false "imported but never used" warning. Explicit `from` aliases named `print`, `range`, `Sized`, `Error`, or another built-in error class give E695 at the alias (D155a).
- A parameter default of the wrong type is E324 where it is written (`def g(a: str = 5)`, D153a); it was found only by a call that used the default, so a function nobody called compiled.
- A `bool` (and a fixed-width number) read where no assignment reached it is `False` (0) in every build (D153a, completing D137a); it was whatever the optimiser made of an uninitialised slot (`True` in the audit's program).
- An import alias that is the name of a built-in type (`from math import sqrt as int`, `import math as str`, `as None`) is the error E608 (D135a); it was accepted and the alias ignored.
- A built program given `-h` or `--help` as its first word prints its entries and their inputs and exits with status 0 (D136a); it was E591. The text of E352 (a wrong number of inputs) and E351 changed: they name the entry's inputs and add a `usage:` line; E157 is E157 at the parameter, saying which input and entry.
- Reading a text, list or object variable that no assignment reached is the catchable error E658 (D137a); it stopped the program with a segmentation fault.
- The name of `catch ... as e` cannot be read after its block (D131a): `try: ...` / `catch ValueError as e: pass` / `print(e.message)` was a segmentation fault when no error was raised, and is now a compile error (E651) that says to keep the error in a variable declared before the `try`. A name that had a value before the `try` (a parameter or an earlier variable) is not affected.
- The fields and helper methods of `bytearray` (`buf`, `n`, `_room`, `_index`, `_to_bytes`, and `text`, which `print` uses) are `private` (D131a), so `a.n = 100000` is a compile error (E267) instead of a write past the buffer.
- Binary data is the new `bytes` type, not `list[int]` (D17e), in every std API that takes or gives bytes: `base64`, `hex`, `utf8`, `hashlib`, `hmac`, `zlib`, `struct`, `uuid`, `secrets.token_bytes`, `os.read_bytes`/`write_bytes`, `socket` (`send`, `recv`, `sendto`, `recvfrom`), MessagePack (`loads_msgpack`, `dumps_msgpack`, `value.Bin`, `value.Ext`, `as_bytes`), `requests` (`Response.content`) and `terminal.KeyDecoder.feed`. The old `list[int]` forms are gone: write `b'hi'` or `bytes([104, 105])` (which checks that every item is from 0 to 255) where a list was passed, and `list(data)` where a list is still wanted. Printing shows `b'hi'` instead of `[104, 105]`; `recv` gives `b''` when the other side closes. The base64 and hex encoders still return text.
- The repl and the website playground show a bare expression with the built-in `print` even when the session defines its own `print` (the echo is written `_core_print`, which the lexer reads as the built-in).
- `!tomato_NAME(...)` declarations and calls are a compile error outside `std/` (E611, D112a): the runtime's `tomato_*` functions belong to the runtime and are not part of the language, so use the std module that wraps one. `!name` for any other symbol (libc, your own C or IR) works as before, and a seed that declares a `tomato_*` symbol is refused (E612) instead of listed for consent.
- In `--mode release` an uncaught error prints one line with the class and the message, and the line, with no call trace (D34c):
  `error[E11]: ValueError: config file missing key port (line 3)`, or `error[E01]: division by zero (line 4)` for the language's own
  failures. It printed only `error E11:3` and `error E01:4`. `tomato explain` still takes `E01:4`.
- A variable or parameter named like a built-in (`len`, `max`, `print`, ...), a function or a class now hides it in calls as well (D125a): after `len = 3`, `len(xs)` is an error (E337) where it called the built-in, and a variable named like a built-in type (`str`, `list`, ...) is E623. Rename the variable (the `shadow` warning pointed at each one).
- A function, class or constant that a program defines with the name of a built-in function or class (`print`, `open`, `len`, `range`, ...) is used in that module, where the built-in was used before and the definition ignored (D108a). A definition with the name of a built-in type (`def str`, `class list`) is a compile error (E608); it was ignored.
- A set of marker names is reserved (D113a): a top-level marker that is, or starts with, `main`, `test`, `bench`, `example`, `setup`, `teardown`, `deprecated`, `init` or an operator marker (`@add`, `@hash`, ...) is a compile error (E613) unless the language defines it (`@main`, `@test`, `@test.NAME`); rename it (`@bench_sort`). `@add.fast` and the like were entry names before.
- The type test is written `x is T` (and `x is not T`), not `x in T` (D23i): `if v is Circle:`, `if x is int:`, `if s is None:`. `x in T` with a type on the right still works in 1.0.x and prints a warning (`type-test`, `# allow: type-test` silences it); membership stays `in` (`if a in items:`). `a is b` on two objects, lists, dicts or sets is now identity (it was an error); on numbers, text and tuples it is an error that says to use `==`.
- `x is Class` checks the class of the object, not the declared type of the variable (D112a): with `a: Animal = Dog()`, `a is Dog` is now True (it was False; `a is Animal` was and is True), `a is Cat` is False, and the same holds for interface values, `Animal | None` and unions such as `Animal | int`. `x is Dog` on an `Animal` also makes `a` a `Dog` inside the branch (`if a is Dog: print(a.tricks)`), as `x is not None` makes an optional its type.
- A program built by `tomato build` takes `[ENTRY [INPUTS...]]` as its arguments (D94b): no word runs `main`, a first word that names an entry
  runs that entry with the words after it, and any other first word is an error that lists the entries. What was `./prog 30` for a
  `main(n: int)` is now `./prog main 30`; `tomato build FILE --entry NAME` still makes a program with that one entry that takes only its inputs.
- `tomato run X` where X has no `.tom` and no `/` is an entry name, not a file; the options of `tomato run` go before the entry (what
  follows it is raw input, `tomato run f.tom greet --mode` passes `--mode` to `greet`), and `--` ends the options earlier.
- `tomato build` with no `-o` writes `builds/NAME` (in the project's folder, or the current folder when there is none), not `./NAME`.
- `[seeds.ENTRY]` tables of `tomato.toml` are gone (D94b, they were never in a release): `[test-seeds]` lists the seeds only tests use, and
  `[seeds.test]` is an error that says so. In `tomato.lock` `test_only = true` replaces `entries`.
- Passing an `int` where an `int[length=64]` is expected is a compile error (convert with `int[length=64](x)`, which
  now checks the range), and `int[length=64]` mixed with `int` is `int` arithmetic.
- `sin`, `cos` and `tan` of a radian angle give the C library's answer: `sin(rad(pi))` is `1.2246467991473532e-16`
  instead of `0.0`, and `tan` of a radian angle no longer raises E47 (D83a).
- `float[length=64]` is not a type (it was added and removed again during this release; D77c).
- `tomato update` stops before a new minor or major version unless given `--minor`.
- `upper()`, `lower()`, `title()` and `capitalize()` use Python's full Unicode case mapping instead of the one-letter
  one: `'ß'.upper()` is `'SS'`, `'ßa'.title()` is `'Ssa'`, `'ΌΣΟΣ'.lower()` ends in the final sigma `'ς'`, `'ǆ'.title()`
  is `'ǅ'`, so the length of the result can differ from the text's (D17d).
- Float `//` and `%` are Python's (D87a): `3.7 // 1e-5` is `369999.0` (it was `370000.0`), and a zero remainder takes
  the divisor's sign (`6.0 % -2.0` and `2.0 ** 64 % -1.0` are `-0.0`).
- **One error class tree (D114a)**: the built-in classes `TimeoutError` and `ConnectionError` are `IOError`s, and the libraries' own timeouts and connection failures extend them. These classes have a new parent (each is still a `RuntimeError`, ids and messages are unchanged), so a `catch` of the old parent no longer handles them and a `catch` of the new one does:
  - `asyncio.TimeoutError`: was a `RuntimeError`, is a `TimeoutError` (an `IOError`): `catch IOError` now handles it too.
  - `requests.TimeoutError`: was a `requests.RequestError`, is a `TimeoutError` (an `IOError`); `requests.ConnectionError`: was a `requests.RequestError`, is a `ConnectionError` (an `IOError`). `catch requests.RequestError` no longer handles them: use `catch IOError`, or name them.
  - `socket.SocketError` and its subclasses `ConnectionRefusedError`, `ConnectionResetError` and `AddressError`: were `IOError`s, are `ConnectionError`s (still `IOError`s, so `catch IOError` and `catch SocketError` work as before).
  - `json.JSONDecodeError`, `JSONEncodeError`, `JSONTypeError`, `MsgpackError`, `toml.TOMLDecodeError` and `re.RegexError`: were `RuntimeError`s, are `ValueError`s; `cache.CacheMiss`: was a `RuntimeError`, is a `KeyError`.
  - Unchanged: the file errors (`FileNotFoundError` and the others, under `IOError`, D80a), `AssertionError` (a direct subclass of `Error`, D81a), `ProcessError` and `ProcessTimeout`, `TerminalError`, `LockError`, `StructError`, `requests.RequestError`, `InvalidURL`, `TooManyRedirects` and `HTTPError`.
- A class of a module may have the name of the class it extends (`class TimeoutError(TimeoutError)`): its parent is the built-in of that name (it ended in a stack overflow of the compiler).
- **The std names are settled for 1.0 (D122a)**:
  - `json` and `toml` read into and write from one type, `Value`, in the new std module `value` (`from value import Value, Dict, List, Str, Int, Float, Bool, Null`, plus `Bin`, `Ext`, `Timestamp` for MessagePack and `Moment` for a TOML date or time). The classes `Json`, `JsonNull`, `JsonBool`, `JsonInt`, `JsonFloat`, `JsonStr`, `JsonList`, `JsonDict`, `JsonBin`, `JsonExt` and `JsonTimestamp` of `json` become `Value`, `Null`, `Bool`, `Int`, `Float`, `Str`, `List`, `Dict`, `Bin`, `Ext` and `Timestamp`, and `json.JSONTypeError` becomes `value.ValueTypeError` (still a `ValueError`). `toml.Toml` is `Value`: read it as before with `doc['key']` and the `as_` methods, but `.items`, `.at(i)`, `.keys()`, `.lookup(k)`, `.kind` (the field), `.text`, `.num`, `.put(k, v)`, `.append(v)` and the builders `table()`, `array()`, `string()`, `integer()`, `real()`, `boolean()` and `moment()` are gone: use `doc.as_list()`, `doc[i]`, `doc.as_dict().keys()`, `doc[k]`, `doc.kind()`, `doc.as_str()`, `doc.as_int()`, `doc.as_dict()[k] = v`, `doc.as_list().append(v)` and `Dict({})`, `List([])`, `Str(s)`, `Int(n)`, `Float(x)`, `Bool(b)`. A missing key or a bad index in a TOML document is a `ValueTypeError`, not a `KeyError` or `IndexError`. `Moment`'s field `kind` is `form` (`kind()` is the method every value has). `print(v)` gives compact JSON-style text for a value of either format (a TOML value printed TOML before), and `==` compares two values. A document read by one library can be written by the other; a value a format has no way to write (a date as JSON, a null as TOML) is an error of that writer.
  - `math` has no `abs`, `min`, `max` or `pow`: the first three are built in (and took only ints in `math`), `pow(a, b)` is `a ** b`. `from math import abs` is a compile error that says so. `math` keeps `gcd`, `lcm`, the primes, `isqrt`, `factorial`, `comb`, `perm`, `prod`, `fsum`, the angles and every float function.
  - `testing._run_all` is not exported. `tomato test`, `@test` and the playground are unchanged.
  - `datetime` keeps its free functions (`date_fromisoformat`, `datetime_now`, ...) as the final API; `date.fromisoformat(...)` is E115 with a help line naming them.

### Language

- **Constants computed from expressions (D181a)**: `const SECONDS_PER_DAY = 24 * 60 * 60`, `export const DAYS = ['Mon', 'Tue', 'Wed']`, `const LIMITS = {'small': 10, 'large': 1000 * MINUTES}` and `const TITLE = f'{NAME} v{MAJOR}'` work, using literals, other constants (imported ones too), operators and list, tuple, set and dict literals; calls and comprehensions are not allowed. They are worked out once before the entry point runs (in dependency order; a cycle is a compile error). A list, dict or set constant is read in place by `X[i]`, `len(X)` and `in`, and any other use gets a copy, so it cannot be changed; `TABLE.append(x)` is a compile error. Only a literal was allowed before ("a constant is not code: write its value as a literal").
- **Lambdas capture variables (closures, D180a)**: `def adder(k: int) -> fn(int) -> int: return x -> x + k` works, as do `sorted(names, key=s -> prefix + s)` and a lambda that reads `self`. A lambda keeps the value a variable has when the lambda is evaluated, so assigning to the variable later does not change it, and every turn of a loop makes its own (`for i in range(3): fs.append(() -> i)` gives 0, 1, 2); objects and lists are shared as always. It was the error "a lambda cannot use the variable 'k' ...". Function values are now pointers to small objects (named functions and lambdas that capture nothing are static, so they cost what they did). Still not built: a function declared inside a block (E149), bound methods and generic functions as values, sharing a mutable variable with a lambda.
- `list(s)`, `sorted(s)`, `min`, `max` and `sum` take a set (its items), a dict (its keys) and a tuple of one item type; `list(t)` and `sorted(t)` of a tuple give a list; `','.join(words)` takes a `*words: tuple[str]`; two tuples of one item type have `==` and `!=` (tuples of mixed types had them already) (D153a).
- `x is Sub` narrows a union that has the base class as a member (`v: int | Item`, `if v is Perishable:` makes `v.days` valid), and `if v is not Perishable: return` narrows what follows (D153a, D110a).
- **A warning for the unstable features (D121a)**: a program that uses `progress_bar`, `random.choice`, `shuffle` or `sample`, a method marker beyond `@add` (`@eq`, `@lt`, `@iter` ...) or `start`, the features still on the unstable list of `docs/provisional.md`, gets `warning: 'progress_bar' is an unstable feature (U3, ...)` once for each feature, at its first use, naming the feature and what may change. Nothing stops or changes: write `# allow: unstable` on the line (or use `--no-warnings`) to keep using it quietly. Anything promoted or decided never warns.
- **A warning for deprecated std names (D129a)**: a program that uses a std function, class or module that a minor release has deprecated gets `warning: 'name' is deprecated (module.name, since 1.N)` and a line saying what to use instead, once for each name in a build; `# allow: deprecated`, `--no-warnings` or `TOMATO_WARNINGS=off` hides it. It is how the std rule of the compatibility promise works (a name is removed only after a minor release warned). No std name is deprecated in this release, so no program sees it yet; a release that deprecates one lists it under **Deprecated**.
- **A bare `raise` in a `catch` raises the caught error again (D114a)**: the same object, with its class, id, message, the line it was first raised on and, in debug mode, its call trace. `catch IOError as e: print('could not load'); raise`. In the innermost `catch` it is that error. Anywhere else (outside a `catch`, in the `try` body or its `finally`, in a function called from a `catch`) it is a compile error, E614.
- **`import x as y` and `from x import a as b`** (D115a): `import math as m` then `m.sqrt(2.0)` (the original name is not bound), `from math import sqrt as root, floor`. The name is the file's own, so a std module, a module of the project and a seed's module all work, and it shadows a built-in's name like any import (D108a). It was a syntax error (E335).
- **Std's module names are reserved and shadowing std warns** (D115a): `std/reserved.txt` lists the modules std has and 54 names it may add later (`http`, `log`, `bytes`, `queue`, ...). A seed cannot take one (`tomato seed check` and the manifest reader refuse a seed named `acme.example/queue`, E561); a file `json.tom` next to a program or in `src/` still replaces `std/json.tom`, now with a warning naming both (once for each name; `# allow: module-shadow` on the import line silences it); a file with a name std only keeps (`queue.tom`) is allowed and silent until std adds the module.
- **A local variable or parameter shadows a built-in, a function or a class of its name, calls included** (D125a, Python's rule): after `len = 3` the name `len` is the number in that function, `def f(len: int): return len + 1` works, a variable that holds a function is called as it, and calling one that is not a function is E337 (the compiler warned about such a variable and then still called the built-in). A variable, parameter, loop variable, `catch` name or lambda parameter named like a built-in type (`str`, `int`, `list`, ...) is E623. f-strings, `assert`, unpacking, `for ... in enumerate(...)`/`zip(...)` and comprehensions keep using the built-ins, and so does the repl's echo of an expression.
- `bytes`, an immutable type for binary data (D17e): literals `b'...'` and `b"..."` with `\xHH` escapes (ASCII only), `len`, `b[i]` (an int from 0 to 255), slices, `+`, `*`, comparisons, `in` (a byte or a run of bytes), `for`, hashing (dict keys, set elements), `print` as `b'...'`, `bytes()`, `bytes(n)`, `bytes(list)`, `bytes.fromhex(text)`, `list(b)`, and the methods `decode`, `hex`, `find`, `rfind`, `count`, `startswith`, `endswith`, `split`, `join`, `replace` and `strip`; text has `encode()`. (`bytearray`: see below.)
- Output that cannot be written is reported (D134a): a program that prints to a full disk (`./prog > /dev/full`) used to end with status 0 and no word; it now says `error[E382]: could not write to standard output: ...` on standard error and ends with status 1, and `sys.flush()` and `sys.write_stdout()` raise `IOError` (E382) for it. `ba += data` on a `bytearray` extends it in place (before, it made a new one, so an alias stayed unchanged); `struct.Reader` raises `StructError` (still a `ValueError`) when fewer bytes are left than it is asked for; `os.read_text` and `os.write_text` carry the error ids E505 to E509 of the other `os` calls (`open()` keeps E25); `toml.dumps` raises `ValueError` (E654) for an integer outside 64 bits instead of writing text that `toml.loads` refuses.
- New in D134a: `text.split()` with no argument (runs of white space, no empty pieces); `bytes` is `Sized` and `Iterable[int]` (a `bytearray` already was); a `for` loop over a `bytearray` stops at its current length; `bytearray.extend` takes a list of ints and `replace`, `split`, `join`, `strip`, `lstrip` and `rstrip` give new bytearrays, and the readers of a `bytearray` take a `bytearray` argument; `requests` takes a whole number for `timeout`; the website's compiler ignores a `# seeds:` line; the help lines of the errors for text where bytes are wanted (and the reverse), a `bytearray` where bytes are wanted (and the reverse), a `bytearray` as a dict key, `bytes(range(n))`, a whole number where a `float` is wanted, and a plain value where a `value.Value` is wanted.
- **`bytearray`, a mutable byte buffer (D128a)**, with no import (it is `std/builtin/bytearray.tom`, beside `bitarray`): `bytearray()`, `bytearray(n)`, `bytearray(bytes)`, `bytearray(list_of_ints)`; `len`, `ba[i]` and `ba[i] = v` (0 to 255), slices (a new bytearray), `+` and `*`, `==` and the orderings between two bytearrays, `in`, `for`, `list(ba)`, `bytes(ba)` (a copy), and the methods `append`, `extend`, `insert`, `pop`, `remove`, `clear`, `reverse`, `copy`, `find`, `rfind`, `count`, `startswith`, `endswith`, `hex` and `decode`. It is printed as `bytearray(b'...')`. It never mixes with bytes by itself (`ba == b'x'` is an error, std functions take `bytes(ba)`), and it is not hashable. `ba += x` makes a new bytearray; `ba.extend(x)` changes the buffer in place. The module name `bytearray` is now a std name instead of a planned one.
- **The small gaps of `bytes` closed (D128a)**: `const MAGIC = b'\x89PNG'` works (a constant may be bytes), `sorted(xs, key=f)` and `xs.sort(key=f)` take a key function that returns bytes, and `B'abc'` and `b'''abc'''` give an error that says what to write instead of "expected the end of the line".
- **A module's own definitions shadow the built-ins** (D108a): `def len(x: int) -> int` makes `len(3)` a call of the module's `len` (it was silently ignored: the built-in `len` won and `len(3)` was E324), and the same for `print`, `open`, `range`, `zip` and `enumerate` in `for`, the error classes and every other built-in function or class, for a function, class, interface or constant the module defines and a name it brings in with `from m import name`. Only that module is affected: another module, and the standard library, still see the built-in. f-strings, `assert`, unpacking, `enumerate` and `zip` loops and comprehensions keep using the built-ins in a module that shadows them. A built-in added in a later release therefore cannot break a program that has a function of that name. The names of the built-in types (`int`, `uint`, `float`, `bool`, `str`, `File`, `list`, `dict`, `set`, `tuple`) are reserved: defining one is a compile error (E608). A constant that is called is E609. A class of a program with the name of a class of the built-ins (`range`, `ValueError`) works now (it gave a confusing error). Local variables are as before.
- **Error classes are easier to write** (D93b): a class that declares no fields inherits its parent's `@init`, so `class NotFound(Error): pass` takes `NotFound('message')` (and an optional id), and `print(e)`, `str(e)` and `f'{e}'` give an error's message alone. An uncaught error still prints its class name (`error: NotFound: message (raised on line N)`).
- **Floats of any size** (D77a-e): `float` keeps a 53-bit significand but its exponent has no limit, so nothing
  overflows or underflows (`1e300 * 1e300` is `1.0000000000000001e+600`, `float(10 ** 400)` is `1e+400`). `int` and
  `float` compare exactly. `std/math`, `round`, f-strings and the `f`/`e`/`g` formats take them. Results whose
  exponent needs more than 2^16 bits (`exp`, `expm1`, `sinh`, `cosh`, `**`) and `f` formats with more than 100,000
  digits before the point are an `OverflowError` (E528, E529; D77f); a `[limits]` table in `tomato.toml` or
  `~/.tomato/config.toml` sets both numbers (`exp_bits`, `format_digits`), and `tomato config` shows what is in effect
  (D77g). `float[length=64]` is not a type (D77c).
- **`int | None`, `float | None` and `bool | None`** (D94a) work like `str | None`: declarations, parameters, returns, fields,
  collections, generics, printing, and `d.get(key)` for a dict of any value type (it was a compile error for `int`,
  `float` and `bool` values). A `None` used as a number stops with a catchable "None where a value is needed".
- **Optionals are narrowed by assignment** (D102b): `if x is None: x = default` leaves `x` a `T` (`str`, `int`, an object ...)
  for the rest of the block, and so does any plain `x = value` of a value that is not `None`. After an `if` the variable is
  narrowed when every branch that does not leave has it narrowed (assigned a non-`None` value, or narrowed before and not
  ended): `if c: s = 'a' else: s = 'b'`, `if s is None: s = ''`, `if c: s = s + '+'` after a test. A branch that assigns `None`
  or an optional, an `if` without that branch, a loop that assigns the variable and a `try` leave it an optional as before.
  `x: T | None = value` (a declaration) does not narrow. A copy `y = x` of a narrowed variable is a `T`, so more programs
  that assign `None` to such a copy fail to compile. Also fixed: in release mode a loop nest that narrowed an `int`, `float`
  or `bool` optional between its loops could read 0 for its number after leaving the fast copy.
- **Optionals are narrowed by `is None` and `is not None`** (D102a): a local variable or parameter of type `T | None`
  (text, lists, objects, `int`, `float`, `bool` and the rest) is a `T` where a test shows it is not `None`: in the true
  branch of `x is not None`, in the `else` of `x is None`, in the right side of `and` / `or`, in a conditional
  expression, in a `while` body, and to the end of the block after `if x is None: return` (or `raise`, `break`,
  `continue`, or `assert x is not None`). So `s + '!'` and `abs(x)` need no check and cannot stop there. An assignment
  to the variable ends the narrowing; fields (`self.x`) are never narrowed. A variable copied from a narrowed one
  has the type `T`, so assigning `None` to the copy later is now a compile error.
- **Dict keys and set elements of any hashable type** (D78a): `int`, `bool`, `float`, `str`, tuples of those,
  optionals, unions, and objects of classes with an `@hash` method; the builtin `hash(x)`.
- **Bitwise `&`, `|`, `^`, `~` on integers of any size** with Python's two's-complement rules; shifts, `2 ** n` and
  single-limb division of big integers are now linear time.
- **A `File` opened in a `for` loop header is closed when the loop is left** (D82a).
- **Dotted entry markers** (D96a): every `@` entry marker marks exactly one function and may be
  dotted: `@test.parse_empty` marks one test, `tomato test FILE` runs every `@test.*`, and `tomato test FILE
  test.parse_empty` (or `tomato run FILE test.parse_empty`) runs one; `tomato run FILE greet` runs every
  `@greet.*` and `greet.loud` runs one. The same marker on two functions is an error (E583).
- **`assert`, `tomato test` and `testing`** (D81a, D97a): a file in `tests/` is one test (a program that passes when it ends with status 0); `tomato test` runs every `tests/*.tom`, each file as a process of its own, so a `sys.exit`, crash or hang ends only that file; one line for each file and a summary line for CI; `tomato test [OPTIONS] FILE ENTRY INPUTS...` (options only before the first file; every word after the file or entry is an input, even `--filter`), `--filter`, `--timeout`, `-v`; `assert_equal` shows where the first difference is in long text, lists and dicts; `assert_less` and friends; `@test` functions in one file still work. See `docs/testing.md`.
- **`@neg` and `@rmul`** (D85a): `-x` and `number * x` on objects of any class. `math.Angle` uses them (`-deg(30)` is
  `-30 deg`, `3 * deg(30)` is `90 deg`) and has an `@hash`, so angles are dict keys and set elements.
- `sum`, `min`, `max`, `sorted` and `list.sort()` take a list of objects whose class has `@add` (`sum`) or `@lt` (the
  others), so they work on lists of angles (D85b).
- `tuple[A, B]` parses in expression position; mixed tuples, lists and objects inside unions print properly.
- `set.discard(x)` compiles correctly.
- **The compatibility promise (D109a, D117a, D126a).** The language (syntax and rules) is frozen in 1.x, among them that a block starts no scope, conditions must be `bool`, a name declared again with the same type is accepted (another type is E292) and a subclass may not redeclare a field. The standard library follows Python's rule: a module or function may be removed in a minor release, but only after an earlier minor release deprecated it with a compile-time warning; otherwise std only adds (the warning does not exist yet, so nothing is removed before it is built). `docs/provisional.md` was triaged: 61 of its 91 rows are decided, 26 removed, and the *unstable list* that the promise does not cover has 6 features, any of which can change in a 1.x release (error message wording, the host input protocol, the text `progress_bar` draws, `random.choice`/`shuffle`/`sample`, the operator and protocol marker names beyond `@add`, the order async tasks run in). The edge cases of the number-theory helpers (`is_prime` above 3.3 * 10^24, `prev_prime`, `nth_prime`, `totient`, `is_coprime`, `lcm`) and the Unicode version are not promised, and neither are the debug-mode leak report and `TOMATO_GC_STATS`. Also adopted: an error id never changes its meaning, the class an operation raises does not change within a minor version, and message text may be reworded in a patch release (`docs/releasing.md`). `docs/errors.md` says how two branches that each add an error resolve the id clash.

### Faster big integers

- Multiplication uses Karatsuba, then a three-prime NTT for huge operands; division of big divisors uses
  Burnikel-Ziegler; `str(int)` and `int(text)` of long integers are divide and conquer. Big integers are divided 64
  bits at a time.

### Standard library

- **New and unstable (U8, D161a): `math.golden`**, the golden ratio 1.618033988749895, beside `pi`, `tau` and `e`; its name and value may change or go in any release.
- `sys.run`, `sys.run_async` and `os.utime` take a whole number where they take `float | None`: `sys.run(args, timeout=5)`, `os.utime(path, 5)` (D149a). The rule is for the parameters of std that are typed exactly `float | None` and for an `int` argument; a union still cannot hold `None` with two other types (E458), and everywhere else an `int` for a `float` is still E324.
- **New and unstable (U7, D139a): the processes-and-files std of the shell-to-Tomato plan, stage 1.** `os.copy`, `chmod`, `symlink`, `readlink`, `realpath`, `utime`, `mkdtemp`, `mkstemp`, `walk`, `glob`, `rmtree`, `copytree`, `which`, `exchange` (an atomic swap of two names where the system has one), `cpu_count`, `loadavg`, `uname`, `cache_dir`; `sys.arch`; `sys.executable`; the new module `signal` (`watch` makes INT, TERM and HUP raise `sys.Interrupted` where the program looks, so `finally` blocks clean up; `sys.run`, `run_async` and `Process.wait` look); `PipeReader.tee`; `hashlib.sha256_file` (100 MB in about half a second); `requests.download(url, path, https_only=True, ...)`, which streams to a file and refuses http and a redirect to http; `gzip` (`compress`, `decompress`, written in C, no library) and `tarfile` (`create`, `entries`, `extract` for `.tar` and `.tar.gz`, with the path rules of a careful extractor), so that no system `tar` or `gzip` is needed. The compiler warns once for them (`unstable`, silenced with `# allow: unstable`), and any of them may change or go in a minor or patch release.
- `random.Random.randbytes(n)`, and a `requests` body may be `bytes` (`data=b'...'`), sent as it is (D17e).
New modules: `asyncio` (`gather`, `wait_all`, `wait_for`, `Queue`, `Lock`, `Semaphore`, `Event`), `socket` (TCP, UDP,
asynchronous address lookup), `re` (regular expressions, D79a), `datetime` (`date`, `time`, `datetime`, `timedelta`
with fixed offsets), `csv`, `textwrap`, `statistics`, `random`, `secrets`, `uuid`, `hashlib`, `hmac`, `base64`,
`hex`, `html`, `urlparse`, `struct`, `zlib`, `utf8`, `os`, `ospath`, `io`, `sys`, `testing`. More builtins: `round`,
`divmod`, `any`, `all`, more text methods, f-string format specs (D75a-d). `Cache[K1, ..., Kn, R]` takes multi-part
keys and `memoize` handles functions of several arguments. The builtin names moved from `std/builtin.tom` into
`std/builtin/`.

`sys.run(args, ...)` starts a program (no shell) and returns its exit status and what it wrote to standard output and
error (D98a). It takes `capture`, `cwd`, `env`, `stdin`, `check` and `timeout`, raises `ProcessError` and
`ProcessTimeout`, and works natively only (the browser playground raises `RuntimeError`).
The program it starts gets only its standard streams (every other open file and socket of the parent is closed in it).
`await sys.run_async(args, ...)` is `run` that lets the other tasks go on while the program runs, and `sys.spawn(args, ...)` starts a
program and returns a `Process` with `write`, `close_stdin`, `wait`, `done`, `kill` and `stdout` / `stderr` readers (`read_line`,
`read`, `read_available`) (D98b). The debug link no longer fails on a program whose strings contain text such as `@tomato_retain(`.

`terminal` (D86a, native only): raw keys, window size and resize, colors and styles, and the width of characters, for programs that
draw on a terminal; the first part of the repl line editor. See `docs/terminal-api.md`.

`lineedit` (D88a): a line and block editor for terminal programs, with history, the keys of Python's repl and readline, and hooks
for when Enter submits, the indent of a new line and colors (`Validator`, `Indenter`, `Highlighter`). See `docs/lineedit-api.md`.

### Runtime and async

- The scheduler waits on descriptors with epoll (Linux) or kqueue (macOS), with `poll` as a fallback.
- Other tasks keep running while a program waits for input.
- Async exception and scheduling fixes; cancelling a task reaches into the call it awaits (D76b).
- Failed text-file writes are reported; clearer E318 unsupported-type errors.
- Threads are designed, not built (D179a, `docs/threads-design.md`): async tasks are to run on a pool of threads through "islands", so that tasks that share a mutable object still run one at a time; nothing changes in 1.0.

### Tools

- `tomato doctor` checks that this machine can build and run programs: the C compiler, that a program links, link-time optimization
  (a warning), and the install and cache folders, and says exactly what to install (`xcode-select --install`, `sudo apt install clang`, ...).
  A `tomato run` or `build` whose link fails because even a one-line program does not link says the same (D145a).
- `tomato build` and `tomato run` have a fast non-LTO debug build path, and the compiled C runtime is cached
  (`~/.cache/tomato`, `TOMATO_CACHE_DIR`, `TOMATO_CACHE=off`).
- `tomato update` (and `tomato install`, which replaces `install-native.sh`) builds the new install beside the old one, starts the new
  program to check it (`version`, a compile, `doctor`, a run of a small program) and swaps it in in one step: a failure, a program
  that does not work or Ctrl-C part way leaves the old install as it was, and a `tomato run` at that moment sees one whole
  install. Ctrl-C no longer leaves temporary folders behind. The install that was replaced is kept as `~/.tomato/previous`:
  `tomato update --rollback` goes back to it (D145a). The update downloads and unpacks with std (`requests.download`, gzip and
  tar), so it needs the system libcurl, not the `curl` program.
- `tomato build --jobs N` compiles a program in N parts at the same time and links them (for a large program: the `tomato` program's
  35 MB of IR builds in about 7 s with 8 parts instead of 30 s; in release mode the parts are linked without link-time optimization), and
  `tomato build` and `tomato run` take a FILE that ends in `.ll`, LLVM IR such as `tomato compile` prints, and link it as it is. A
  program that `tomato run` starts finds the `tomato` that started it in `TOMATO_EXE` (D147a).
- `sys.run`, `sys.run_async` and `sys.spawn` send a program's standard streams to files (`stdin_file`, `stdout_file`, `stderr_file`,
  `append`) and join standard error to standard output in order (`stderr_to_stdout`), with no shell; `RunResult.cpu` and `Process.cpu`
  give the CPU time the program used (new and unstable, U7; D147a).
- The bootstrap file is `compiler/bootstrap/tomato.ll` (it was `tomatoc.ll`): one `clang` command builds a working `tomato` from a checkout
  or a release archive on any system with clang, and nothing else is needed (D147a).
- `tomato config` shows the settings in effect and the files they come from.
- `~/.tomato/config.toml` may hold `[build] mode = "release"` (or `"debug"`), the default of every build on the machine; a project's
  `[build]` and the `--mode` flag win (D99a). `tomato seed check` warns about a `[build.ENTRY]` that names no entry (`[build.mian]`).
- Clearer compile errors for unpacking a value that is not a tuple, a `Cache` key class without `@str`, a union as a
  type argument, and a byte order mark at the start of a file.
- The repl accepts a function, class or interface that is defined again (it was E120 "defined twice"): the new one replaces the old
  everywhere in the session, so earlier lines and the objects they made use it; it is refused, and the old one kept, when an earlier
  line no longer works with it. A recalled and edited `def`, or `:load` of a changed file, now just works.
- A variable declared again in the repl (`x: int = 2`) replaces the earlier declaration where it stood, as a redefined function does, so
  an earlier line that used it (`print(x)`) uses the new one (it was moved to the end, and that line failed). It may have another type;
  it is refused, and the old variable kept, when an earlier line no longer works with it (D104a).
- The parts of `datetime.replace` (`year` ... `microsecond`) are `int | None = None` (they were `int | bool = False`); leave a part
  out or pass `None` to keep it. `False` is a compile error now (D104a).
- The repl reports precise import errors; the site editor, repl and VS Code auto-indent after a colon line.
- The repl edits whole blocks (D88a, replacing D59a's `[Enter] run  [e] edit`): Up and Down recall a block as its real lines, the
  arrows move between them, Enter runs a complete piece and continues on an open bracket (`x = (1,`), paste and resize work,
  Ctrl-C cancels the input. The history file keeps its format. The installer builds the editor (`tomato-repl-edit`); without it
  the repl says so and uses plain input.
- The repl colors the code as you type it and in recalled blocks (D90a): keywords red, texts green (the brand colors), numbers, comments
  (dim), built-ins and decorators, and what is wrong underlined; 24-bit, 256, 16 or 8 colors by the terminal; `--color=auto|always|never`,
  `TOMATO_COLOR` and `NO_COLOR` decide, and with no color the repl looks as before. It is built on a tolerant mode of the compiler's own
  lexer (`lex_spans`), which also shares its scanners with `lex`.
- The repl completes names with Tab (D91a): keywords, built-ins, the names your session uses, standard modules after `import`, and
  `:commands`; several candidates are listed under the line. (Tab after other text no longer inserts four spaces; it still indents at the start of a line.)
- `std/lineedit` is finished for other programs (D91a): a single-line mode and `lineedit.read_line`, a `Completer` hook with Tab completion,
  an optional kill ring (Alt-Y), and a worked example, `examples/todo_shell.tom`.
- The bootstrap IR is compiled in parallel, so installs and builds are quicker.
- Project layout and `tomato init` (D94b, `docs/manifest.md`): code in `src/` (the program is `src/main.tom`), tests in `tests/`, what a
  build writes in `builds/` (never part of a build, left out of git by `tomato init`'s `.gitignore`, left out of a seed's hash).
  `tomato init [NAME] [--seed]` makes it; `tomato run` with no word runs `src/main.tom`; `tomato build` with no word builds it; a test in
  `tests/` imports the modules of `src/` by name. Entry inputs are raw (`*args: tuple[str]`), and an entry parameter typed `File`
  is opened for reading from its word (`-` is standard input) before the entry runs, with a message that names the input when it cannot be.
  A seed's modules may use `!name(...)` foreign declarations (nothing rejects them; `tomato seed add` lists them and asks to accept them).
- `tomato.toml` is a manifest (D95a, `docs/manifest.md`): `[project]` or `[seed]` with `name`, `version` and `tomato` (the oldest
  compiler that builds it, checked against `tomato version`), `[seeds]` and `[test-seeds]`, `[build]` and
  `[build.ENTRY]` (`mode`, `output`), `[limits]`. Unknown tables and keys are errors, so a typo is caught; a project's
  `tomato.toml` is now checked by every command. `[build]` gives `--mode` and `-o` their defaults (the flags win).
- Local seeds: `tomato seed install` locks `{ path = "../folder" }` seeds into `tomato.lock` with a sha256 content hash, and a program
  can import their modules (found between the program's folder and `std/`); `tomato seed check` and `tomato seed hash` check a seed
  and print its hash. Version seeds (a registry) are not built yet and say so.
- Seeds from git and the seed commands (D101a, `docs/manifest.md`): `{ git = "URL", rev = "COMMIT" }` seeds are fetched into a
  content-addressed store (`~/.tomato/seeds`) and locked with their hash; `tomato seed add --path DIR | --git URL --rev COMMIT [--test]`
  lists a seed and locks it, `tomato seed remove NAME` drops it, `tomato seed vendor` copies the locked seeds into `vendor/`, and
  `install`, `add` and `vendor` take `--offline` (never run git). `seed add` lists the `!name(...)` foreign symbols a seed declares
  and asks to accept them (`--yes` does not ask).
- Host shortcuts and the `# seeds:` line (D124a, `docs/manifest.md`): `tomato seed add gh:USER/REPO --rev COMMIT` (also `gitlab:`, `codeberg:`
  and `srht:~USER/REPO`; `--tag`, `--branch`, `--subdir`, `--test` work as for `--git`) adds a git seed from that host and writes only the full https URL.
  A registry name such as `dave/thing` (a handle) or `acme.example/json5` is recognised and reported as not available yet (E571: there is no registry).
  A program may name the seeds it needs in a comment at the top, `# seeds: dave/thing>=1.2`, which `tomato run`, `build` and `compile` check against the
  project's `tomato.toml` and `tomato.lock` (E622) without ever fetching; a program outside every project with such a line is an error for now.
- The registry is a service with its own accounts (D157a, D158a, `docs/registry.md`, `docs/package-registry-design.md`): the owner of `dave/thing` is the registry username `dave`; the index is a signed `head.toml` and hash-named pieces read over https
  (`tomato seed registry add NAME URL --key KEY`, `registry update [NAME] [--allow-older]`; the built-in registry is `https://seeds.tomatolang.com/index` and has no key until the service exists). The git-repository index, domain owners, handles
  granted on a pull request, owner and maintainer keys and the owner's own server of D141a to D148a are gone (`request-handle` and `maintain` too; E688 and E689 are retired), and `tomato.lock` pins the owner's `pin` instead of a key. **A seed the
  registry does not list needs `--unlisted`**: `tomato seed add --unlisted --git URL --rev COMMIT`; `--git` alone is E621, a bare `owner/name` the registry does not have is refused with one line, and a host shortcut (`gh:USER/REPO`) names a **listed**
  seed by its repository. A program outside every project locks the registry seeds of its `# seeds:` line into `PROGRAM.tom.lock` with `tomato seed install PROGRAM.tom` (D148a, unchanged).

### Performance

Generated code and the runtime are faster on floats, fields, text indexing, list loops and function values; for loops
borrow their item when the body cannot change the list; float loop nests get a fast copy. 15 more benchmark programs
and eight more comparison languages; Linux x86-64 results are published next to the Mac ones (see
`docs/performance.md`).

### Fixes

- The seed registry service is designed, not built (D165a to D169a, `docs/seed-registry-architecture.md`): nothing requires GitHub and seed code stays on any git host (the registry stores a pointer); a seed is listed once and **versions come from git tags** that the registry reads itself (no Action, CI or webhook), with the rule that a recorded version never changes, a moved tag is flagged and a deleted tag removes nothing; abuse is met by Turnstile or a proof of work behind one function, a cap of 25 seeds per account and manual verification beyond it (the registry never stores ID images); every limit is a server setting, not part of the 1.x promise. The author's commands `login`, `publish`, `refresh` and `verify-request` are still not built.
- The seed registry design grew seven more decisions the same day (D170a to D176a, `docs/seed-registry-architecture.md` sections 24 to 28): optional sign-in with GitHub, GitLab, Google, Apple and Microsoft (the username stays the owner and no provider token is stored), hard security rules for every build stage with a final audit stage and a second human's review, an append-only Merkle transparency log with inclusion and consistency proofs (`tomato seed verify OWNER/NAME@VERSION`, not built), mail through Cloudflare Email Service, owner notifications by email, a daily poll floor with refresh on view, and the seed page (`SEED.md` or else `README.md`, no download counts). Documents only; nothing is built or deployed.
- `os.exchange` (and so `tomato install`, `update` and `--rollback`) never loses a name on a FAT volume on macOS: macOS 27's `msdos` answered `renamex_np(RENAME_SWAP)` with success and did a plain rename, so one of the two files was gone and `os.exchange` said `True`; only APFS is asked for a one-step swap now, every other file system takes the three renames, and both names are checked after a swap (D153a).
- A program ended by INT, TERM or HUP writes its standard output out first, so `prog | tee log` and `prog > out.txt` keep what was printed (D153a). SIGKILL and a crash still cannot; `sys.flush()` writes out when it matters.
- `os.copytree('cc', 'cc/x/new')` is refused before anything is written (it copied itself until the path was too long); `os.glob('**')` gives no empty path, a pattern ending in `/` gives only folders, and `[^a]` is the characters `^` and `a`, as in Python (D153a).
- The repl ends on TERM and HUP wherever it is (D151a): at a plain prompt or the line editor's, while a piece runs, and when its terminal closes (a piece used to go on at 100% CPU); status 143 and 129, and its folder in the temporary folder is removed (also when `tomato repl | head` ends it, 141). `:save` writes a program that `tomato run` runs, and `:load` puts it back as the session's own lines (it was E120 and an endless recursion); an error in a file given to the repl names the file and its own line; `sys.exit(N)` in a piece leaves with status N; a bare expression whose value changes between runs (the time) is not shown again by the next piece; `:load` with no file says its usage.
- `tomato seed registry update` says the statements the new index ignores that the old one did not (an edited yank), and warns when the index went back to an older commit; `tomato seed info` lists the ignored statements of a seed; `tomato seed verify` skips a missing store copy when a good vendor copy serves the build; `tomato seed add` says when a higher minimum stays and that neither the registry nor the owner's server has a seed, and its errors about a word of the command line have no `tomato.toml` path (D151a).
- `tomatoc FILE ENTRY` finds the standard library by itself, and takes `STD` with or without its closing slash (D151a).
- `tomato build -o /tmp/x/app` run in `/tmp/x` says `wrote app` on macOS, as `-o app` does, where it said `wrote /private/tmp/x/app` (`/tmp` is a link there; D150a).
- `index out of range` says which index and how long: `error[E04]: index 10 is out of range for a list of 3 items` (also for a text, in characters, for bytes and for a range; `insert` and `pop(i)` too). The id is still E04 (D143a).
- A `value.ValueTypeError` says where in the document the value is: `expected an int, but this is a str (at ['a'][0])` (D143a).
- In the repl, a use of a class or function whose definition was refused says why it was refused, instead of only `'A' is not defined` (D143a).
- A union type test narrows the two values of a conditional expression and the body of a `while` (`size = x + 1 if x is int else len(x)`), as it does an `if` (D143a).
- `Cache`, `Memo` (`ttl`), `Terminal.read_key` (`timeout`), `testing.assert_close` and `requests.download` (`timeout`) take a whole number of seconds or a tolerance as well as a float (D143a). A class that implements `lineedit.TermIO` has to write `read_key(self, timeout: int | float = -1.0)`.
- `os.exchange` falls back to three renames where a sandbox filters the system call (EPERM), as it did for a file system without the swap (D143a).
- Using the value of a call that gives none (`def nothing(xs: list[int])` then `print(nothing(xs))`, `str(...)`, an f-string, `nothing(xs) + 1`, an argument, a condition, `x = nothing(xs)`, `await` of an async function that returns nothing) is one error, E652 "'nothing' gives no value, so it cannot be used inside an expression" with the caret under the name; it was a raw clang error in the first three, E190 with an empty type name in the operator, "cannot be guessed from None" in `x = nothing(xs)`, and E170 "a list item needs a value" in `[nothing(xs)]` (D132a).
- `tomato test --filter TEXT` that keeps no file is an error (status 1), not a warning with status 0, and the summary says `1 file` (D133a).
- A failed `tomato build` removes the old program it would have replaced, so it cannot run old code; `-o` into a folder that is not there is a clear error; `wrote` shows a path below the current folder without it (D133a).
- A `tomato.toml` that is not TOML shows its line and a caret, once for a whole `tomato test`; seed errors about a word of the command line no longer start with the manifest's path, `tomato seed remove sd` takes the short name, E622 names the file and line of the `# seeds:` line, a `[build.ENTRY]` naming no entry is a warning and `tomato config` lists the `[build.ENTRY]` tables (D133a).
- `tomato repl`: Ctrl-C stops only the piece that runs; an open bracket continues in piped input; defining `print` no longer shows earlier output again; `:save` into a missing folder says so; `x: str = ...` replaces `x = 4`. The website repl replaces a redefined function and names the typed piece in an error (D133a).
- Docs: the guide's TOML example runs, the JSON and requests paragraphs are right, and the guide documents `sys.run`, `run_async`, `spawn` and `Process`; the specification says binary data is `bytes`; the README's first project steps use `main`.
- An interface value is shown by its own class's `@str`: `def shown(n: Named): print(n)` printed an empty line, `str(m)` and `f'{m}'` with `m: Named | None` were a raw clang error, and `n: Named | int` printed `<object>`; they print `TAG` now, in `print`, `str()`, f-strings, texts joined with `+` and inside lists, tuples and dicts, in debug, release and the browser. A class that implements the interface but has no `@str` shows as `<object>`, as it does inside any union. `print(f)` and `str(f)` of a `File` and of a task are a Tomato error (they printed an empty line or were a raw clang error) (D132a).
- On macOS `tomato repl` runs the session as a native program, like Linux (D138a). It ran every session in the website's WebAssembly build through `jsc`, which has an in-memory file system, no environment and no processes: `open('/tmp/x.txt', 'w')` was E25, `os.listdir` E505, `os.getenv('HOME')` `None`, `sys.run` E514, `sleep` did not wait, and a `progress_bar` never drew. Now files, the environment, processes, sleeping and progress bars work. A session costs about 0.2 s more per line on a Mac (the first run of each new program is checked by macOS); starting the repl is faster, because it keeps the compiled runtime in the cache `tomato run` uses. Only a machine where clang cannot be used still gets the WebAssembly build, and the repl then says so.
- A union is narrowed in the `else` and the later `elif` bodies of an `if` chain whose first condition is not the type test: `if flag: ... elif data is bytes: ... else: len(data)` no longer gives E190 or E221 there (D127a).
- An optional of an interface takes the values of that interface: `def f(n: Named | None)` accepts a `Named` value and an instance of a class that implements `Named`, and `tag: Named | None = Tag()` is accepted (they were E324, D118a).
- `@str` is found through the object's own class: a subclass's `@str` under another name is used when the value is typed as the
  parent (`class Own(Error)` with `@str def show`, then `catch Error as e: print(e)` printed the message alone, not `own:x`), as
  `print`, `str()`, f-strings and printed lists all do now (D111a).
- `(t * 2) + o.n * 3` with `o: Box | None` was the error "the class 'Box?' does not exist"; it compiles, and a `None` stops the
  program with "None where a value is needed", as `t + o.n` does (D111a).
- Clearer errors for optionals and unions: a field that can be None in `+` says fields are not narrowed and to copy it to a variable;
  `[1, None]` says how to write `list[int | None]`; the errors for `int | str | None`, `int | None | None` (new E610) and `x: None` point at
  the type; `module.f()` for a function that is not `export`ed says so (E225) instead of "not defined" (D111a).
- `xs.extend(f())`, `xs.pop(f())` and `xs.insert(f(), v)` on a list read from a field no longer leak that list when the argument raises.
- In release mode, a loop nest that narrowed a union with `x in T` (`if k in str: continue` between the loops, then a use of `k`
  as an `int`, `float`, text or object) could read an empty slot for the member after the fast copy handed over to the general
  copy: a 0 for a number, a wrong float, a null text. Debug mode was right. The slot is filled again where the other copy comes
  in, as it already was for narrowed optionals (D106a).
- `t += a` (and `-=`, `*=`, and `t = a + t`, `t = 2 * t + a`, ...) with a big `t` and an `a` of type `int | None` that is `None`
  inside a `try` freed `t`'s number while `t` still held it (a use after free). A statement hands the old number of the variable
  to the operation only when every other variable it reads is an `int` or a fixed-width integer (D106a).
- `tomato init 'a\b'` writes the name as `a\\b` in tomato.toml (the backslash was lost, and `\b` read as a backspace). `tomato config` with a wrong settings
  file prints only the error. `tomato seed install --locked` says when the files of a path seed changed since the lock (the seed and both hashes).
  `--mode ""` is an error (E282) in `run`, `build` and `compile`.
- Fetching a seed from git keeps a bare clone for each repository in `~/.tomato/seeds/git/` (a cache, safe to delete): a second fetch adds only new
  objects, and a commit already there needs no network (D104a).
- Converting an `int` to `int[length=64]` used to give a wrong number (`int[length=64](5)` printed `11`, and a value
  beyond the range was not caught); it now checks the range and raises `OverflowError`, and passing an `int` where an
  `int[length=64]` is expected is a compile error, as it already was for the narrower widths. `int[length=64]` mixed
  with `int` is now `int` arithmetic (`x + 10 ** 20` is exact).
- `%` of a fixed-width integer's least value by `-1` (`int[length=8]`: `-128 % -1`) gave garbage; it is `0`.
- `tomato build FILE` of a file without the `.tom` suffix (or with `-o` naming the source) overwrote the source with
  the program; it now refuses.
- The repl links its pieces with `-pthread` (and `-ldl` on Linux) like `tomato run`, so it works with older glibc.
- `sin`, `cos` and `tan` of a radian angle lost digits: `sin(rad(10.0))` was 14 units in the last place off and
  `sin(rad(1e10))` right to only 6 digits; they are now the C library's answer (D83a).
- `sin`, `cos` and `tan` of a large angle in degrees, turns or gradians lost digits (`sin(deg(1e22))` was `0.0`, it is now
  `sin(deg(280))`; next to a quarter turn `cos(deg(89.99999999999999))` was 30% off), and of a radian angle beyond a double's range gave a made-up `0.0`; that is now an `OverflowError`.
- Unpacking a dict or a set (`a, b = d`) compiled and read `d[0]` and `d[1]`; it is a compile error now. A class with two
  methods marked with the same operator marker (two `@add`) is a compile error (the second was silently ignored).
- A program that leaves a terminal in raw mode and then fails prints its error after the terminal is restored; two
  `Terminal`s on one device no longer leave it raw, whichever is left first.
- `tomato build a.tom x -o` (an option with its value missing at the end) took an earlier word as the value and wrote `x`;
  it is a usage error. `tomato update` refuses to run from a source checkout.
- `set.discard(x)` compiled wrongly; async exceptions and scheduling had several bugs; `wasi.js` `path_rename`
  lost file times under renamed folders; regex `{m,n}` repeats around empty-matching groups now match Python.
- `progress_bar` opened `/dev/stderr` for each redraw and ended the program with `could not open '/dev/stderr'` where that path
  is not there (in the repl on macOS, with standard error closed); it writes through the standard error stream now (D105a).
- `tomato.toml` and `config.toml` mistakes (E555 to E560, E565, E568, E590, E562) name the line of the key (`tomato.toml:6: build.mode must be ...`); a bad
  `[build] mode` in your own `config.toml` is reported even when `--mode` or the project's `[build]` decides the mode. An option with its value missing
  at the end (`tomato build -o`, `tomato test --filter`, `tomato seed remove`) is a one-line usage error (status 2), not the whole help.
  `tomato test` with no word finds the project's `tests/` from a folder below it, as `run` and `build` find `src/main.tom`. `tomato init ../x` is
  refused and `tomato init -- -x` makes a project named `-x`. `[seed-store] vendor` of `.`, `src`, `tests`, `builds` or `""` is refused (E604), and a file
  there is an error that says so. A `!name(...)` symbol added to a locked path seed is asked about by the next build (E602, accepted by `tomato seed
  install`); a module `src/X.tom` (or next to the program) with the name of a seed's module is a compile error (E607), as a clash with `std/` is (E581).
  `tomato seed check` warns about the `TODO:` placeholders and the `yourdomain.example` owner of `tomato init --seed`, and `tomato seed install` fetches a
  seed again when its store copy was damaged (a build still says E601, and the message now says to run `install`) (D107a).
- `itertools`: `combinations`, `combinations_with_replacement`, `product_repeat` and `repeat` with a negative count, and `permutations` with an `r`
  below -1 (-1 still means all), raise `ValueError` (E39), as `batched` does; a `break` or `return` out of `for x in progress_bar(...)` ends the bar's line
  on a terminal; `sys.run` of a script whose `#!` interpreter is missing says `its interpreter '/x/y' was not found` (D107a).
- A big number as an `int | None` or `float | None` dict key, set element or `hash()` argument (`d[10 ** 40] = 1` on a
  `dict[int | None, int]`) was freed twice and crashed the program; it works now.
- `await p.wait()` on a `sys.spawn` program that wrote more than a pipe holds (about 64 KB) before anything read it waited
  forever; `wait()` (and `done()`) now take what the program wrote as they wait.
- `tomato test --timeout` stopped a test that ran too long but not the programs it had started with `sys.run` or `sys.spawn`;
  they are stopped too. A test reads no input: its standard input is empty, with or without `--timeout` (before, without it a test
  that asked for input waited on the terminal).
- A big number given to an entry input that has a default (`tomato run f.tom main 99999999999999999999999` for `main(n: int = 3)`)
  printed `warning: 1 big number(s) were never freed`.
- `@greet . loud` (spaces around the dot) was taken as `@greet.loud`; a dotted entry marker is one word (E335 otherwise).
- Compile errors put the caret under the expression at fault, not under the whole statement or the first of several calls; a `catch` clause is diagnosed on its own line, a `catch` after one for the same class or a parent warns (`catch-order`), and `catch A, B` says to write one clause for each (D135a).
- A union type test narrows the right side of `and` and `or`, and the body of an `if` with several tests (`if x is int and y is int: return x + y`) (D135a).
- A list or dict whose items can be `None` prints (`[a, None]`) (D135a).
- An error raised inside the standard library is reported at the line of your call into it, in debug and release mode, and the call trace names the module of each frame (`at os.listdir (line 130)`) (D136a).
- An entry can take `*files: tuple[File]`, so a tool over several files can be written (D136a); an error's own id (`Error('words', 'MYID')`) is shown, and an error with no message prints no dangling colon.
- The website repl and `tomato repl` show what a piece prints while it runs, not when it ends. The website has a Stop button and stops a run after 10 minutes (it was 5 seconds, error E369); in `tomato repl` Ctrl-C stops a piece as before and the WebAssembly build that runs it without a C compiler has the same 10 minutes. On the website a `progress_bar` is one line that redraws in place, and a `\r` in a program's output goes back to the start of the line. The repl no longer draws the bars of earlier pieces again (the session runs again from the top for every piece) and shows only the new standard error of a piece, with an error too; a piece's own standard error is shown (D163a).

### Known issues

See `TODO.md`, and `docs/language-design-review.md` for the language questions still open before 1.0.
