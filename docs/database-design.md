# Databases for Tomato: a `sqlite3` driver and a `db` seed

Status: **a design for Davis to review. Nothing here is built or decided.** Written against `main` at `a7ef1b3c` (2026-11-30).
Every example was checked with the compiler built from that commit; Appendix B says how, and which examples needed what.

Two layers:

1. **`sqlite3`**, a small std module: the driver. Connections, a pool with one writer and several readers, SQL text with bound
   parameters, typed errors. Every call is `async` and runs on a thread of its own, so a slow query never holds up the scheduler.
2. **`db`**, a seed: a typed way to use a database without writing SQL. A table is a plain class; a query is built from column
   objects and operators (`users.age > 18`); one verb runs it (`await q.all(db)`). The verbs are the only database calls, and each one
   sends exactly one statement.

The main requirement is that it is easy to understand. So the seed has one way to do each thing, no sessions, no identity map, no lazy
loading, no hidden queries, no objects that expire after a commit, and no class magic. A row you get back is a plain object that the
library never touches again.

One language change makes the operator form possible: today a method marked `@gt` (and `@eq`, `@lt`, ...) must return `bool`
(error E253), so `users.age > 18` cannot build a condition. Section 3.1 explains it, proposes the change (**L1**) and gives the
form that works without it. Everything else in this document is ordinary Tomato as it is today.

---

## 1. The whole thing in examples

A table is three small pieces: the row class, how a row is read (`load`), and how it is written (`dump`). The keyword
arguments in `dump` are the schema, so migrations come from there. A fourth piece, the `Users` class, holds column objects for
building conditions, and the `Table` that runs statements.

<!-- check: models.tom -->
```tomato
from db import Row, Writer, Table, Col, int_col, str_col

# A row of the table: a plain class. Every field has a value, so User() makes a blank one.
export class User:
    id: int = 0
    name: str = ''
    email: str = ''
    age: int = 0
    note: str | None = None
    version: int = 0

# How a row is read...
export def load_user(r: Row) -> User:
    u = User()
    u.id = r.int('id')
    u.name = r.str('name')
    u.email = r.str('email')
    u.age = r.int('age')
    u.note = r.opt_str('note')
    u.version = r.int('version')
    return u

# ...and written. The keyword arguments are the schema: migrations come from here.
export def dump_user(u: User, w: Writer):
    w.int('id', u.id, key=True, auto=True)
    w.str('name', u.name)
    w.str('email', u.email, unique='email')
    w.int('age', u.age, index='age')
    w.opt_str('note', u.note)
    w.version('version', u.version)

# The table: its columns (only the ones you filter or sort by) and the Table object that runs the statements.
export class Users:
    name: Col[str] = str_col('name')
    email: Col[str] = str_col('email')
    age: Col[int] = int_col('age')
    table: Table[User] = Table[User]('users', load_user, dump_user)
```

Using it. Every database call is an `await` (`migrate`, `insert`, `all`, `first`, `count`, `update`, `begin`, `delete`, `commit`).
Building a query (`select`, `where`, `order_by`) never touches the database.

<!-- check: app.tom -->
```tomato
from db import Database, StaleError, UniqueError, connect, any_of, startswith
from value import Int
from models import User, Users

async def demo(db: Database):
    users = Users()

    # make the database match the models (creates tables, adds columns and indexes; never drops anything)
    await db.migrate([users.table])

    # insert: one statement; it gives back the new id
    ann = User()
    ann.name = 'Ann'
    ann.email = 'ann@example.com'
    ann.age = 31
    ann.id = await users.table.insert(db, ann)

    # query: build it from columns and operators, then run it with a verb
    adults = await users.table.select().where(users.age >= 18).order_by(users.name.asc()).all(db)
    for u in adults:
        print(u.name, u.age)

    one = await users.table.select().where(users.email == 'ann@example.com').first(db)
    if one is not None:
        print(one.id)

    n = await users.table.select().where(any_of(users.age < 13, startswith(users.name, 'Z'))).count(db)
    print(n)

    # update one row; the version column makes it fail instead of overwriting someone else's change
    ann.age = 32
    try:
        ann.version = await users.table.update(db, ann)
    catch StaleError:
        print('someone else changed Ann first: read her again and retry')

    # a transaction: explicit and short; close() rolls back unless commit() ran
    tx = await db.begin()
    try:
        bob = User()
        bob.name = 'Bob'
        bob.email = 'bob@example.com'
        bob.id = await users.table.insert(tx, bob)
        await users.table.select().where(users.age > 100).delete(tx)
        await tx.commit()
    catch UniqueError as e:
        print('email taken:', e.message)
    finally:
        tx.close()

    # the escape hatch: SQL text, still with bound parameters
    rows = await db.raw_rows('select count(*) as n from users where age > ?', [Int(40)])
    print(rows[0].int('n'))

@main
async def main():
    db = await connect('app.db')
    try:
        await demo(db)
    finally:
        await db.close()
```

What those calls send, word for word (from running the example against the seed's recording driver, Appendix B):

```text
insert into "users" ("name", "email", "age", "note", "version") values (?, ?, ?, ?, ?)   ["Ann", "ann@example.com", 31, null, 0]
select "id", "name", "email", "age", "note", "version" from "users" where ("age" >= ?) order by "name" asc   [18]
select "id", "name", "email", "age", "note", "version" from "users" where ("email" = ?) limit ?   ["ann@example.com", 1]
select count(*) as n from "users" where (("age" < ?) or ("name" like ? escape '\'))   [13, "Z%"]
update "users" set "name" = ?, "email" = ?, "age" = ?, "note" = ?, "version" = "version" + 1 where "id" = ? and "version" = ?   ["Ann", "ann@example.com", 32, null, 1, 0]
BEGIN IMMEDIATE
insert into "users" ("name", "email", "age", "note", "version") values (?, ?, ?, ?, ?)   ["Bob", "bob@example.com", 0, null, 0]
delete from "users" where ("age" > ?)   [100]
COMMIT
select count(*) as n from users where age > ?   [40]
```

The same transaction in 1.1, once the `with` statement exists (D159a: a class marks `@open` and `@close` methods; its grammar is
not decided, so this is a sketch that no compiler can check yet):

```tomato
# 1.1 sketch: not valid in 1.0
with await db.begin() as tx:          # @close is Tx.close(): it rolls back unless commit() ran
    bob.id = await users.table.insert(tx, bob)
    await tx.commit()
```

That is the whole model. The rules to remember:

- **A verb is one statement.** `insert`, `update`, `upsert`, `delete`, `all`, `first`, `one`, `count`, `exists` each send one
  statement and nothing else. There is no session that flushes later, and no attribute that loads on access.
- **The first argument of a verb says where it runs.** Pass the `Database` to run it on its own (a write goes to the one writer, a
  read to a reader), or a transaction to run it inside that transaction.
- **Queries are values.** `where`, `order_by`, `limit` and `offset` return a new query and never change the one you had, so a
  query can be kept, reused and shared between tasks.
- **Rows are plain objects.** What `all` returns is yours: changing it does nothing until you pass it to `update`. After a commit it
  is still exactly what it was.
- **Values are always bound.** A value never becomes part of the SQL text, in the seed or in the escape hatch, so SQL injection
  cannot happen through a value. Names (tables, columns) come only from the program's own code.

---

## 2. The driver: std `sqlite3`

### 2.1 What it is for

A small, honest SQLite driver: SQL text in, rows out, with the safe defaults built in. The `db` seed is written on it, and a
program can use it directly (a script, a tool, a report the seed cannot express). It loads the system `libsqlite3` when the first
connection opens, the way `requests` loads libcurl (`runtime/tomato_rt.c`, `curl_load`), so a program that never opens a database
needs nothing installed.

It has to be in std, not a seed: it needs C in the runtime (the thread that runs each connection and the `dlopen` of libsqlite3), only
std may call the runtime's `tomato_*` functions (E611; E612 in a seed, D112a), and seeds are Tomato source only.

### 2.2 The API

All of it. Names follow Python's `sqlite3` where there is one (`connect`, `execute`, `commit`).

| Name | What it does |
| --- | --- |
| `await connect(path, readonly=False, wal=True, busy_timeout=5.0, foreign_keys=True, pragmas={})` | Opens one `Connection`. `path` may be `':memory:'`. |
| `await connect_pool(path, readers=4, wal=True, busy_timeout=5.0, foreign_keys=True, pragmas={})` | Opens a `Pool`: one writer connection and `readers` read-only connections. |
| `await conn.query(sql, params=[])` | Runs a statement that gives rows; returns `Rows` (`columns: list[str]`, `rows: list[list[Value]]`). |
| `await conn.execute(sql, params=[])` | Runs a statement that changes things; returns `Changes` (`count`, `last_id`). |
| `await conn.execute_many(sql, rows)` | Runs one statement once for each list of parameters in `rows` (a bulk insert); returns the total `Changes`. |
| `await conn.begin(write=True)` | `BEGIN IMMEDIATE` (takes the write lock now), or with `write=False` a plain `BEGIN` (a read snapshot). |
| `await conn.commit()`, `await conn.rollback()` | End the transaction. |
| `conn.in_transaction()` | Whether a transaction is open. Does not wait. |
| `conn.close()` | Gives the connection back to its pool, or closes it if it has none. Does not wait (2.5). |
| `await pool.reader()` | Waits (first come, first served) for a free read connection and gives it to you until you `close()` it. |
| `await pool.writer()` | The same for the one writer connection. |
| `await pool.close()` | Waits for the connections in use to come back, then closes them all. |

The parameters and results use `value.Value`, the std's one dynamic value (D122a), whose kinds match SQLite's five types exactly: `Int`
is INTEGER, `Float` is REAL, `Str` is TEXT, `Bin` is BLOB and `Null` is NULL. A `Bool` parameter is stored as 0 or 1. Any other kind
(`List`, `Dict`, `Moment`, ...) is a `ValueError`, and an `Int` outside 64 bits or a `Float` outside a double's range is an
`OverflowError`. So the
driver adds no new value type. It adds two small result classes (`Rows`, `Changes`), two classes for the objects (`Connection`,
`Pool`) and the errors.

Placeholders are `?` only. There is no `:name` form and no string formatting: the parameters always travel separately from the text.

Using it directly:

<!-- check: driver.tom -->
```tomato
import sqlite3
from value import Int, Str

async def report(pool: sqlite3.Pool, min_age: int):
    conn = await pool.reader()
    try:
        r = await conn.query('select name, age from users where age >= ? order by name', [Int(min_age)])
        for row in r.rows:
            print(row[0].as_str(), row[1].as_int())
    finally:
        conn.close()

async def rename(pool: sqlite3.Pool, id: int, name: str):
    conn = await pool.writer()
    try:
        await conn.begin()
        ch = await conn.execute('update users set name = ? where id = ?', [Str(name), Int(id)])
        if ch.count != 1:
            raise ValueError(f'no user {id}')
        await conn.commit()
    catch sqlite3.BusyError:
        print('another program held the database for longer than busy_timeout')
    finally:
        conn.close()

@main
async def main():
    pool = await sqlite3.connect_pool('app.db', readers=2)
    try:
        await rename(pool, 1, 'Ann')
        await report(pool, 18)
    finally:
        await pool.close()
```

### 2.3 The defaults, and why

| Default | Why |
| --- | --- |
| `wal=True`: `journal_mode=WAL` | Readers and the writer do not block each other. Required for "many connectors write while the HTTP server reads". It falls back with an error, not silently, on a file system that cannot do it. |
| `busy_timeout=5.0` seconds | SQLite waits this long for a lock held by another program before `BusyError`. The pool uses the same number for "no connection free" (4.3), so one setting means "how long may a call wait for the database". |
| `BEGIN IMMEDIATE` for `begin()` | A deferred transaction that reads and then writes can fail at once with `SQLITE_BUSY` and no wait (its snapshot is stale). Taking the write lock at `BEGIN` makes `busy_timeout` apply and the failure impossible. |
| `foreign_keys=True` | SQLite has them off by default for old compatibility, which surprises everyone. It is set on every connection, since the setting is per connection. |
| Readers open read-only, with `query_only` | A write sent to a reader fails at once (`SqliteError`, code `SQLITE_READONLY`) instead of quietly taking the write lock beside the writer. |
| `synchronous` left at SQLite's default (FULL) | No surprise about durability; `pragmas={'synchronous': 'NORMAL'}` is the faster choice WAL allows (open question 6). |
| `pragmas={}` | Anything else (`cache_size`, `mmap_size`), set on each new connection. It is an escape hatch for tuning, not a second way to do the defaults above. |

### 2.4 Typed errors

| Class | Raised for | SQLite result codes |
| --- | --- | --- |
| `SqliteError(IOError)` | Any failure; has `code` (SQLite's extended result code) and `sql` (the statement) | everything not below (`READONLY`, `IOERR`, `CORRUPT`, `FULL`, `CANTOPEN`, `NOTADB`, ...) |
| `BusyError(SqliteError)` | The lock or a pool connection was not free within `busy_timeout` | `BUSY`, `LOCKED` |
| `ConstraintError(SqliteError)` | A constraint failed; `kind` is `'unique'`, `'primary_key'`, `'foreign_key'`, `'not_null'`, `'check'` or `'other'`, and `detail` is SQLite's text (`users.email`) | the `CONSTRAINT_*` family |
| `SqlError(SqliteError)` | The SQL is wrong: it does not parse, names no such table or column, or has the wrong number of parameters | `ERROR` while preparing, `RANGE` |
| `ClosedError(SqliteError)` | The connection was used after `close()` | `MISUSE` |

They are `IOError`s, like every `requests` failure, so `catch IOError` handles any database trouble along with the others. A cancelled
call raises `CancelledError` as any cancelled `await` does (4.4).

### 2.5 How it works (for whoever builds it)

- **One thread per connection.** Each `Connection` owns an OS thread that owns the `sqlite3*`. Calls are jobs on the
  connection's first-in-first-out queue, so two tasks that use one connection are served one after the other, and SQLite never sees two
  threads in one connection. The scheduler thread only queues the job and parks the task. When the job is done the worker posts the
  completion, and the scheduler wakes the task, the way `socket`'s address lookup already works (`sk_lookup_worker` in
  `runtime/tomato_rt.c`: a detached pthread and a locked result). A query that runs for ten seconds holds its own thread and
  nothing else.
- **Worker threads never touch Tomato values.** The SQL and the parameters are packed into one `bytes` on the task's side (a tag and
  the payload per value) and copied into C memory before the job is queued. The rows come back as one C buffer, which is turned into
  `Value`s on the task's side after it wakes. The worker therefore never retains or releases a reference-counted object, and the driver
  is correct whatever the threads design does to reference counts (atomic, biased or per-thread heaps).
- **The one compiler change.** Waiting for a job needs a wait the compiler knows, as `await _http_wait(id)` is for `requests`
  (`compiler/src/compiler.tom`, the `_http_wait` case). A general `await _job_wait(id)` would serve `sqlite3` and later blocking
  calls (files, DNS) alike; its name is internal to std and frozen nowhere.
- **`close()` never waits.** It queues "roll back if a transaction is open, then hand back (or `sqlite3_close_v2`)" on the
  connection's own queue and returns. Because the queue is ordered, the next user of the connection runs after the rollback. That is
  what lets `finally: tx.close()` (and the 1.1 `@close` method) be a plain call that cannot fail.
- **Cancellation.** Cancelling a task that waits on a job calls `sqlite3_interrupt` on that connection; the statement stops with
  `SQLITE_INTERRUPT`, the task gets its `CancelledError` (D76b), and the connection is marked to be reset (rolled back) before its next
  use, since the cancelled code cannot finish its transaction.
- **Prepared statements** are cached per connection (about 64, least recently used, keyed by the SQL text). The seed writes the same
  text for the same query shape, so its statements are prepared once. The cache belongs to the connection's thread.
- **Loading.** `dlopen` of `libsqlite3.so.0`, `libsqlite3.so` or `libsqlite3.dylib` (macOS ships one; Linux needs the package), then
  `dlsym` of the roughly 25 functions used (`sqlite3_open_v2`, `prepare_v3`, `bind_*`, `step`, `column_*`, `finalize`, `reset`,
  `busy_timeout`, `interrupt`, `extended_errcode`, `errmsg`, `changes`, `last_insert_rowid`, `get_autocommit`, `close_v2`,
  `libversion_number`, `threadsafe`). It refuses a library older than 3.24 (2018, the first with upsert) or one built without thread
  support (`sqlite3_threadsafe() == 0`), with a message that says which. Connections open with `SQLITE_OPEN_NOMUTEX`: the queue already
  guarantees one thread at a time.
- **The browser.** The playground has no `libsqlite3`, so `connect` raises `SqliteError` there, as `requests` raises
  `ConnectionError`. An in-browser SQLite (the official WebAssembly build) is possible later and changes no API.

---

## 3. The seed: `db`

### 3.1 What the language allows, and the one change it needs

Checked against the compiler from `main`. These facts shaped the design:

| Fact | What it rules out | What the design does instead |
| --- | --- | --- |
| A method marked `@eq`, `@lt`, `@le`, `@gt` or `@ge` must return `bool` (E253, `check_marker_shape` in `compiler/src/compiler.tom`) | `users.age > 18` building a condition | **Proposal L1** below; until then, methods (`users.age.gt(18)`) |
| No class-level fields, no module-level values, no class values (D12t, D47a; a constant is a literal, D49b) | `User.age` as a column; `db.select(User)` | Columns are fields of an object you make: `users = Users()`, then `users.age` |
| A class cannot extend `Table[User]` (a parent is a plain class name: the parser stops at the `[`) | `class Users(Table[User])` | `Users` *has* a `Table[User]` (`users.table`) |
| No generic methods (D60a, P91) | `db.all(q)` returning `list[User]` | The verb is a method of the generic `Query[R]` and takes the database: `await q.all(db)` |
| A union cannot be a type argument (E537) | `Col[str \| None]` | A column of a nullable field is `Col[str]`; `is_null()` tests for NULL |
| No reflection: a class's fields cannot be listed by a program | Finding the columns from the class | `load` and `dump` list them, by hand (3.7) |
| Lambdas do not capture; no closures, no bound methods as values (D63a) | Callbacks such as `transaction(lambda: ...)` | Named functions as values (`load_user`); transactions are `try`/`finally` |
| A constructor takes no keyword arguments (E219) | `Table[...](..., append_only=True)` | `.append_only()` on the table |
| `and`, `or`, `not` cannot be overloaded; `&` and `\|` can, but bind tighter than `>` (Python's precedence, D23h) | `a > 1 and b < 2` as SQL; `a > 1 & b < 2` would mean `a > (1 & b) < 2` | Several `where` calls are joined with AND; `any_of(...)`, `all_of(...)` and `not_(...)` are functions |
| No `with` before 1.1 (D159a) | `with db.begin() as tx:` | `try`/`finally` around `tx.close()` |

**Proposal L1: comparison markers may return another type.**

1. A method marked `@eq`, `@lt`, `@le`, `@gt` or `@ge` may return any type. When it returns `bool`, everything stays as it is today.
2. A new marker `@ne` gives `!=`. Without it, `!=` keeps meaning "not `@eq`", which needs a `bool` result, so `!=` on a class whose
   `@eq` returns something else is a compile error that says to add `@ne`.
3. A class whose `@eq` or `@lt` does not return `bool` cannot be used where the language itself needs equality or order: a dict
   key, a set item, `in` on a list, `sorted`, `min`, `max`, `assert_equal`. Each is a compile error that says why.

This is Python's "rich comparison", which SQLAlchemy, Peewee and pandas rely on. It breaks no program, since it only accepts code
that is an error today, so it can land in any 1.x release. The marker names are already on the unstable list (U5). I removed the
`bool` check in a scratch copy of the compiler (the two places in `compiler/src/compiler.tom` that raise "must return bool"; nothing
committed), and that compiler compiles **and runs** the examples of this document. Points 2 and 3 were not prototyped. Open question 1
asks for the decision; one part of it should happen before 1.0: reserving the marker name `ne` (D113a reserves marker names, and
the list changes only before 1.0 or with a Breaking changes entry).

Without L1 the seed works the same with methods: `users.age.ge(18)`, `users.email.eq('ann@example.com')`, `users.age.lt(13)`. Every
example of this document has been compiled in that form too (Appendix B). If Davis prefers not to change the language, the seed ships
with methods only, and the method form is the one way.

### 3.2 Defining a table

Section 1 shows all four pieces. In words:

- **The row class** (`User`) is an ordinary class whose fields all have a default, so `User()` works (D12af). The seed never sees its
  fields directly.
- **`load(r: Row) -> User`** reads a row by column name: `r.int`, `r.float`, `r.str`, `r.bool`, `r.bytes`, and for a column that may
  be NULL `r.opt_int`, `r.opt_float`, `r.opt_str`, `r.opt_bool`, `r.opt_bytes`, which return `T | None`. One method per type,
  because a method cannot be generic today (the `random.choice` situation, U4). Once generic methods exist, `r.get[int]('id')` can
  replace them.
- **`dump(u: User, w: Writer)`** writes the same columns with the same methods (`w.int('age', u.age)`). Its keyword arguments are the
  schema:

  | Keyword | Meaning |
  | --- | --- |
  | `key=True` | Part of the primary key (several columns with `key=True` make a composite key). |
  | `auto=True` | (with `key`, on an `int`) SQLite picks the value when the row is inserted with 0. |
  | `unique='name'` | A unique index; columns with the same name share one index (a composite unique key). |
  | `index='name'` | An ordinary index, grouped the same way. |
  | `refs='table.column'` | A foreign key. |
  | `default=value` | The column's default, needed to add a NOT NULL column to a table that has rows. |

  `w.version('version', u.version)` marks the optimistic-locking column (3.5).
- **The table class** (`Users`) holds a `Col` for each column you filter or sort by (`int_col`, `float_col`, `str_col`, `bool_col`,
  `bytes_col`), and the `Table[User]` made from the name, `load` and `dump`. A column that is only stored needs no `Col`.

`load` and `dump` must only copy fields: the table calls them once on a blank row when it is made, to learn the column list and to
check that `load` reads exactly the columns `dump` writes. A mismatch (a column read but not written, or written and not read) is a
`SchemaError` the first time the table is made, so a forgotten line is found at once, not in production.

Make the table classes once and pass them around: they never change, so one object can serve every task (section 8 has a
`Schema` class that holds them all).

### 3.3 Queries

`table.select()` starts a query on every row. These return a new query:

| Method | Adds |
| --- | --- |
| `where(cond)` | A condition. Several `where` calls are joined with AND. |
| `order_by(col.asc())`, `order_by(col.desc())` | A sort key; call it again for the next key. |
| `limit(n)`, `offset(n)` | Paging. |

Conditions come from columns:

| Written | SQL |
| --- | --- |
| `c == v`, `c != v`, `c < v`, `c <= v`, `c > v`, `c >= v` | `=`, `<>`, `<`, `<=`, `>`, `>=` (with L1; otherwise `c.eq(v)`, `c.ne(v)`, `c.lt(v)`, `c.le(v)`, `c.gt(v)`, `c.ge(v)`) |
| `c.between(lo, hi)` | `between ? and ?` |
| `c.is_in([a, b])` | `in (?, ?)`; an empty list matches nothing, and the verb then sends no statement |
| `c.is_null()`, `c.not_null()` | `is null`, `is not null` |
| `startswith(c, text)`, `endswith(c, text)`, `contains(c, text)` | `like ? escape '\'`, with `%` and `_` in `text` escaped, so they match themselves |
| `any_of(a, b, ...)`, `all_of(a, b, ...)`, `not_(a)` | `or`, `and`, `not` |

The value is checked against the column's type: `users.age > 'x'` is a compile error, and so is `users.note == None` (write
`users.note.is_null()`). The text functions take only a `Col[str]`.

The verbs run a query. Each sends one statement:

| Verb | Gives | Statement |
| --- | --- | --- |
| `await q.all(db)` | `list[R]` | `select ... where ... order by ... limit ...` |
| `await q.first(db)` | `R \| None` | the same with `limit 1` |
| `await q.one(db)` | `R`, or `NotFound` / `TooManyRows` | the same with `limit 2` |
| `await q.count(db)` | `int` | `select count(*) ...` |
| `await q.exists(db)` | `bool` | `select 1 ... limit 1` |
| `await q.delete(db)` | `int` (rows deleted) | `delete from ... where ...` |
| `await q.update(db, c.to(v), ...)` | `int` (rows changed) | `update ... set c = ? ... where ...` |

A whole table is `table.select()` with no `where`: `await users.table.select().delete(db)` deletes every row, written out in full on
purpose.

Not in the first version: joins, `group by`, aggregates other than `count`, and comparing two columns. Related rows are loaded with a
second query and `is_in` (the departures board in section 8 does it), which is also what avoids the "N+1 queries" of lazy loading. A
report that needs a join uses the escape hatch (3.6). Open question 8 asks whether that is enough.

### 3.4 Writing rows

| Verb | Statement | Notes |
| --- | --- | --- |
| `await t.insert(db, r)` | `insert into ...` | Gives the new row's id (SQLite's rowid, which is the key of an `auto` key). It does not change `r`: assign it yourself, `u.id = await ...`. |
| `await t.insert_many(db, rows)` | one prepared `insert`, run for each row | In one transaction when `db` is the `Database`. Gives the count. |
| `await t.update(db, r)` | `update ... set <every column but the key> where <key>` | Gives the new version (3.5); 0 for a table without a version column. `StaleError` when no row matched. |
| `await t.upsert(db, r)` | `insert ... on conflict (<key>) do update set ...` | Insert, or replace the row with the same key. |
| `await t.delete(db, r)` | `delete from ... where <key>` | `NotFound` when no row matched. |

A table made with `.append_only()` refuses `update`, `upsert` and `delete` (a `QueryError` before anything is sent). The flight
tracker's observation log is one.

### 3.5 Optimistic locking

A table whose `dump` writes `w.version('version', u.version)` gets it:

- `update(db, u)` sends `... set ..., "version" = "version" + 1 where "id" = ? and "version" = ?` with the version `u` was read
  with. If someone changed the row since, no row matches and it raises `StaleError`; nothing was written.
- On success it gives the new version. Assign it (`u.version = await users.table.update(db, u)`) before updating the same object
  again; the next update would otherwise be refused as stale. That is deliberate: the library never changes your objects.
- `delete(db, u)` checks the version the same way.

The usual reaction to `StaleError` is to read the row again, redo the change and retry.

### 3.6 The escape hatch: SQL text

`Database` and `Tx` both have:

| Method | Gives |
| --- | --- |
| `await db.raw_rows(sql, params)` | `list[Row]` (read with `r.int('n')`, as in `load`) |
| `await db.raw_exec(sql, params)` | `Changes` (`count`, `last_id`) |
| `await db.raw_exec_many(sql, rows)` | `Changes` |

The verbs are built on exactly these three, so there is no other door to the database. The parameters are still bound; the only rule
to keep is the one every driver has: never put a value into the text with an f-string. On the `Database`, `raw_rows` runs on a reader
and `raw_exec` on the writer. In a transaction, both run on the transaction's connection.

### 3.7 Why `load` and `dump` are written by hand

Each column is written three or four times: the field, the line in `load`, the line in `dump`, and its `Col` if you query by it.
It is the cost of having no reflection, no decorators and no macros, and it is the same trade Go's `database/sql` makes with `Scan`. What
it buys: nothing is generated or hidden, every mapping is plain code you can read and step through, and a mistake is a compile error
(the wrong type) or a `SchemaError` when the table is made (a missing column). Open question 2 offers two ways to remove the
repetition later without changing anything else: a generator that writes these functions, or a language feature that lists a
class's fields.

### 3.8 The `Database`

| Name | What it does |
| --- | --- |
| `await connect(path, readers=4, busy_timeout=5.0)` | A `Database` on a SQLite file (a `sqlite3` pool underneath). `':memory:'` is one connection for everything (4.2), which suits tests. |
| `use(driver)` | A `Database` on any `Driver` (3.10): another database, or the `RecordingDriver` for tests. |
| `await db.begin()` | A write transaction (`Tx`): waits for the writer, then `BEGIN IMMEDIATE`. |
| `await db.begin_read()` | A read transaction: a reader in `BEGIN`, so every query in it sees the same moment. |
| `await tx.commit()` | Commits. |
| `tx.close()` | Gives the connection back; if `commit` did not run, rolls back first. Never waits, never raises. |
| `await db.migrate(tables, steps=[])`, `await db.plan(tables, steps=[])` | Section 5. |
| `await db.close()` | Waits for connections in use, then closes everything. |

Inside a write transaction, read through the transaction (`q.first(tx)`), not the `Database`: reads through `tx` see the
transaction's own writes, and they do not need a second connection (4.3 explains the deadlock this avoids).

No savepoints or nested transactions: a transaction is one short block of work.

### 3.9 Testing

`use(RecordingDriver())` is a `Database` that sends nothing and writes down every statement with its parameters, which is how the
SQL listings of this document were made. A test checks the statements a function sends without a database; a test that needs
real behaviour uses `await connect(':memory:')`, which is fast and starts empty.

### 3.10 Other databases: the driver interface

The seed talks to a database only through two interfaces it defines, so a Postgres or MySQL driver can be another seed. SQLite's
comes with `db`: a small adapter on `sqlite3.Pool`.

```text
interface Driver                                        interface Link   (one connection, checked out)
    async reader() -> Link                                  async query(sql, params) -> Rows
    async writer() -> Link                                  async execute(sql, params) -> Changes
    async close()                                           async execute_many(sql, rows) -> Changes
    dialect() -> Dialect                                    async begin(write: bool)
                                                            async commit(), async rollback()
                                                            close()
```

(An outline, not Tomato. The stub of Appendix B has `Driver` and `Link` as Tomato interfaces, without `dialect()`, since it only
speaks SQLite.) `Dialect` is a class with SQLite's answers that a driver
overrides where it differs: the placeholder (`?`, or `$1` for Postgres), the type names of the five kinds, how an `auto` key is
written, how `migrate` reads the existing schema, and whether a failed statement ends the transaction (it does in Postgres, not in
SQLite). Rows travel as `value.Value`, so the interface needs no type of its own beyond `Rows` and `Changes`.

A Postgres driver can be pure Tomato over `socket`: the wire protocol is plain messages, and SCRAM-SHA-256 sign-in needs only
`hashlib`, `hmac` and PBKDF2, which std has. What it lacks today is TLS (`socket` has none, D76c), so until then it suits a database on
the same machine or a private network.

---

## 4. Concurrency and pooling

### 4.1 The rule that makes it correct now and later

Today one OS thread runs every task, and tasks switch only at an `await`. `docs/threads-design.md` (in progress) moves to the
Go/tokio model: tasks on a pool of threads, an `await` may resume on another core. This design is built to be correct under both, by
three rules:

1. **Shared objects are immutable.** `Table`, `Query`, `Col`, `Cond` and the table classes never change after they are made (every
   builder method returns a new query). Any number of tasks on any number of cores can use them.
2. **Mutable shared state is only in `asyncio` primitives.** The pool's free lists and the writer's queue are an `asyncio.Queue`
   and an `asyncio.Lock`, never plain fields that rely on "no `await` in between, so no other task can run". Making those
   primitives thread-safe is the threads design's job, and the pool inherits it.
3. **A connection belongs to one task at a time.** Between `reader()`/`writer()`/`begin()` and `close()` it is that task's. The queue
   handoff orders everything, so a connection that moves to a task on another core needs no lock of its own. Its OS thread is the same
   throughout.

Rows returned by a verb are new objects owned by the caller (there is no identity map, so nothing is shared behind your back), and
worker threads never touch a Tomato value (2.5).

### 4.2 The shape of a pool

```text
                      ┌───────────── writer (1) ─────────────┐
   task ─ begin() ──► │ queue (FIFO, busy_timeout) ► conn W  │ ── its own OS thread ── SQLite file
   task ─ insert() ─► │                                       │          (WAL)
                      └───────────────────────────────────────┘
                      ┌───────────── readers (N) ────────────┐
   task ─ all()   ──► │ queue (FIFO, busy_timeout) ► conn R1 │ ── its own OS thread ──┘
   task ─ first() ──► │                            ► conn R2 │ ── its own OS thread
                      └───────────────────────────────────────┘
```

- **One writer.** SQLite allows one writer at a time per file anyway. Doing the queueing in the program instead of in SQLite's lock
  makes it fair (first come, first served), cheap (no busy retries), and visible. Writes from other *programs* still meet SQLite's
  lock, where `busy_timeout` applies.
- **N readers** (default 4). In WAL mode they never wait for the writer and see the last committed state. A read that starts after a
  commit has returned sees that commit, so a task that writes and then reads through `db` reads its own write.
- **`':memory:'`** is one connection that serves reads and writes (each connection would otherwise have its own empty database).
- **How `Database` chooses:** a read verb on the `Database` takes a reader for one statement, a write verb takes the writer for one
  statement (autocommit), and `begin()` holds the writer until `close()`.

### 4.3 Waiting, timeouts and the one deadlock

- Waiting for a connection is first come, first served, and limited by `busy_timeout`: a task that cannot get the writer (or a reader)
  within that time gets `BusyError`, as it would from SQLite's own lock. A program that holds the writer for long shows up as
  `BusyError`s elsewhere, not as a silent stall.
- **Write transactions must be short**, because every other write in the program waits behind them. Do the slow work (fetching,
  parsing, deciding) before `begin()`, and only the statements inside.
- **The deadlock to know:** a task holding a write transaction that then reads through `db` (not `tx`) needs a reader. If every
  reader is held by tasks that are themselves waiting for the writer, nothing moves. The rule in 3.8 (read through `tx` inside a
  transaction) avoids it, and `busy_timeout` turns it into a `BusyError` instead of a hang if it happens anyway.
- A timeout for a whole operation is `asyncio.wait_for` (D76a): `await asyncio.wait_for(start record(db, s, batch), 10.0)` cancels it
  after ten seconds.

### 4.4 Cancellation

Cancelling a task that waits in a verb cancels the statement (`sqlite3_interrupt`, 2.5) and raises `CancelledError` in the task. Its
`finally` runs `tx.close()`, which rolls back. A task cancelled while waiting for the writer leaves the queue without taking it
(the `Lock` behaviour of D76e).

### 4.5 What changes when tasks run on many cores

Nothing in the API. Things the implementation must keep true:

- The completion of a job wakes its task through the scheduler's ready queue, whichever thread posts it. That is the same need
  `requests` and `socket` have, and the threads design provides it once for all of them.
- Worker threads belong to connections, not to the scheduler's pool, so a statement stuck in `busy_timeout` never takes a core away
  from tasks. Open question 7 compares this with the threads design's possible "blocking-call pool".
- The per-connection statement cache stays confined to the connection's thread.
- Nothing in std `sqlite3` or the seed keeps per-module state (there is none in Tomato anyway), so there is nothing global to protect.

---

## 5. Migrations

Migrations come from the models: `dump` already says every column, its type, its key, its indexes and its references.

```text
await db.migrate(tables, steps=[])     makes the database match the models, or raises SchemaError and changes nothing
await db.plan(tables, steps=[])        the same check, returning the statements it would run, changing nothing
```

What `migrate` does, in one `BEGIN IMMEDIATE` transaction (SQLite's schema changes are transactional, and the write lock makes two
programs that start at once take turns):

1. Creates the bookkeeping table `_db_migrations (id, applied_at)` if it is missing.
2. **Shape steps.** Runs the pending `rename_table`, `rename_column`, `drop_column` and `drop_table` steps (those whose `id` is not
   in `_db_migrations`), in the order given, and records each.
3. **Additive changes.** Compares the models with the database (`PRAGMA table_xinfo`, `index_list`, `foreign_key_list`) and makes
   the additive changes on its own: a missing table, a missing column (nullable, or with a `default`), a missing index or unique index.
4. **Data steps.** Runs the pending `run_sql` and `rebuild` steps, in the order given, and records each. They come after step 3, so
   every table and column of the models exists when they run: a backfill can fill a column that this release adds.
5. **Check.** Compares again. Anything that still differs is a `SchemaError` that lists every difference and the step that would fix
   it, and the transaction is rolled back: a column whose type, NOT NULL or key changed (a `rebuild` in step 4 fixes that); a NOT NULL
   column with no `default` added to a table that has rows; a foreign key that changed.
6. Gives back the statements it ran, for the program's log.

The order is fixed, whatever the order of the list: renames and drops, then the additive changes, then the data steps. The order of
the list matters only within each kind.

A column the database has and the models do not is left alone and reported, never dropped: the old version of a program and the new
one can both run against the same file during an upgrade, because every select names its columns.

The steps for what cannot be guessed (a rename looks like a drop and an add):

| Step | Does |
| --- | --- |
| `rename_table(id, old, new)` | `alter table ... rename to ...` |
| `rename_column(id, table, old, new)` | `alter table ... rename column ...` |
| `drop_column(id, table, column)` | `alter table ... drop column ...` (SQLite 3.35 or newer) |
| `drop_table(id, table)` | `drop table ...` |
| `rebuild(id, table)` | SQLite's documented twelve-step rebuild: a new table from the model, the common columns copied, the old one dropped, the new one renamed. For a changed type, key or constraint. |
| `run_sql(id, sql)` | Anything else (a backfill), as SQL text. The escape hatch, as in 3.6. |

<!-- check: migrate.tom -->
```tomato
from db import Database, SchemaError, rename_column, run_sql
from models import Users

async def upgrade(db: Database):
    users = Users()
    steps = [
        rename_column('2026-12-01-full-name', 'users', 'fullname', 'name'),
        run_sql('2026-12-02-no-negative-ages', 'update users set age = 0 where age < 0'),
    ]
    for line in await db.plan([users.table], steps):
        print('would run:', line)
    try:
        await db.migrate([users.table], steps)
    catch SchemaError as e:
        print(e.message)       # every difference it will not guess, with the step that fixes each
```

What the models of section 1 create on an empty database:

```text
create table "users" ("id" integer not null, "name" text not null, "email" text not null, "age" integer not null, "note" text, "version" integer not null default 0, primary key ("id"))
create unique index "users_email" on "users" ("email")
create index "users_age" on "users" ("age")
```

A step's `id` is a name you choose; a date prefix keeps them readable and in order. Steps stay in the program's source for good, so a
fresh database meets them all in its first `migrate`, and each kind has a rule for that:

- A **shape step** is recorded without running when the database already has the shape the step would produce, or when the table it
  names does not exist (a fresh database, or a table this release creates; step 3 then makes it from the model, already in its final
  shape). That covers a database that was created after the change the step describes:

  | Step | Recorded without running when | `SchemaError` when |
  | --- | --- | --- |
  | `rename_table(id, old, new)` | `old` is missing (whether or not `new` exists) | both `old` and `new` exist |
  | `rename_column(id, table, old, new)` | the table is missing, or `old` is missing and `new` exists | the table exists and has neither `old` nor `new`, or has both |
  | `drop_column(id, table, column)` | the table or the column is missing | never |
  | `drop_table(id, table)` | the table is missing | never |

  So the usual two-release drop works everywhere: release N removes a field from the model (the column stays, unused), and release N+1
  adds `drop_column`, which drops it from old databases and is simply recorded on one that release N created without it.
- A **`rebuild`** of a table that step 3 created in this same `migrate` is recorded without running: the table already matches the model.
- A **`run_sql`** always runs. On a fresh database it runs on the empty tables that step 3 just made, so the example's
  `update users set age = 0 where age < 0` changes nothing and succeeds. Write a data step so that it is harmless on empty tables;
  an `update` or `delete` with a `where` always is.

`rebuild` runs with foreign keys off around the transaction and checks them (`PRAGMA foreign_key_check`) before it commits.

---

## 6. Errors

The seed's errors do not depend on the driver: a Postgres driver maps its errors to the same classes, so a program catches
`UniqueError` whatever the database is.

| Class (all in `db`) | When | Typical reaction |
| --- | --- | --- |
| `DbError(IOError)` | The base of all of them; also any driver failure not listed below | Log and give up |
| `BusyError(DbError)` | No connection or lock within `busy_timeout` | Retry later; or a write transaction somewhere is too long |
| `ConstraintError(DbError)` | A constraint failed; `kind`, `table`, `column` | Its subclasses: |
| `UniqueError(ConstraintError)` | A unique or primary key is taken | Tell the user ("email taken") |
| `ForeignKeyError(ConstraintError)` | A reference to a missing row, or deleting a row still referred to | A bug, or a race with a delete |
| `NotNullError(ConstraintError)`, `CheckError(ConstraintError)` | The value broke the column's rule | A bug |
| `NotFound(DbError)` | `one()` found no row; `delete(db, r)` matched no row | 404 |
| `TooManyRows(DbError)` | `one()` found more than one | A bug in the condition |
| `StaleError(DbError)` | Optimistic locking: the row changed (or went) since it was read | Read again and retry |
| `QueryError(DbError)` | The statement is wrong: no such column (a `Col` of another table), bad SQL in the escape hatch, writing in a read transaction or to an append-only table | A bug |
| `SchemaError(DbError)` | `migrate` will not guess; `load` and `dump` disagree | Write a step; fix the model |
| `ClosedError(DbError)` | The `Database` or a `Tx` was used after `close()` | A bug |

Every one is an `IOError`, as the driver's are (2.4), and `CancelledError` passes through untouched. `ConstraintError` gets `table` and
`column` from SQLite's message (`UNIQUE constraint failed: users.email`), so a program can tell which unique key it hit.

<!-- check: errors.tom -->
```tomato
from db import Database, UniqueError, BusyError, NotFound
from models import User, Users

async def sign_up(db: Database, name: str, email: str) -> str:
    users = Users()
    u = User()
    u.name = name
    u.email = email
    try:
        u.id = await users.table.insert(db, u)
        return 'welcome'
    catch UniqueError as e:
        if e.column == 'email':
            return 'that email is taken'
        raise
    catch BusyError:
        return 'busy, try again'

async def profile(db: Database, email: str) -> str:
    users = Users()
    try:
        u = await users.table.select().where(users.email == email).one(db)
        return u.name
    catch NotFound:
        return 'no such user'
```

---

## 7. What is std and what is a seed; what 1.0 freezes

| Piece | Where | Frozen at 1.0? | Why |
| --- | --- | --- | --- |
| `sqlite3` (connect, pool, connection, errors) | std | **No.** It is not built yet; it should arrive in a 1.x release on the unstable list (a new row next to U7) | "Freeze less than more": the API should be used by the flight tracker before it is promised. Std only grows in 1.x, so adding it later breaks nothing. |
| The name `sqlite3` | `std/reserved.txt` | **Yes, add it now** as `planned` | Only `sqlite` is reserved today. Reserving the exact name stops a seed from taking it before std does. It costs one line. |
| `_job_wait`, `tomato_sql_*` in the runtime | runtime and compiler | No (internal) | Only std calls them. |
| `value.Value` as the parameter and row type | std | Already frozen (D122a) | Nothing new to freeze: the driver reuses it. |
| L1 (comparison markers returning other types, `@ne`) | language | **Reserve `ne` before 1.0**; the rest can land in any 1.x | Relaxing a check breaks nothing; a new reserved marker name does (D113a). The marker names are unstable already (U5). |
| `with` (D159a) | language, 1.1 | Its own decision | This design only needs a `@close` that is a plain method; `Tx.close()` is one. |
| `db` (tables, queries, `Database`, migrations, errors) | seed | **No**, never by the 1.x promise | A seed has its own versions (`owner/db 0.x`), so it can change while the flight tracker teaches what is missing. |
| `Driver`, `Link`, `Dialect` | seed `db` | No | In the seed so that std freezes no interface. A Postgres seed depends on `db` for them (open question 3). |

So the only 1.0 actions are two lines: reserve the module name `sqlite3` and the marker name `ne`. Open question 1 adds `open` and
`close` for the `with` markers, if the `with` design has not reserved them.

---

## 8. The worked example: the flight tracker

The tables of `flight-model.md`, and the queries its connectors and its HTTP server run. Times are whole seconds since 1970 in UTC
(`int`), and a flight date is the local date at the origin as text (`'2026-12-30'`), which sorts correctly. An observed value is stored
as JSON text (std `json.dumps` of a `Value`), since a field can be a time, a gate or a number.

### 8.1 The tables

| Table | Key | What it is |
| --- | --- | --- |
| `sources` | `id` | Who reports values: an airline, an airport, ADS-B. `enabled` is the kill switch. |
| `patterns` | `id` (unique: airline, number, origin, valid_from) | The timetable: what repeats, on which days (`days`, a bit per weekday), between which dates. |
| `legs` | `id` (unique: airline, flight_date, origin, sched_out) | One real flight, the main row. Optimistic locking on `version`. |
| `leg_aliases` | (`leg_id`, `kind`, `value`) | Flight numbers (several for a codeshare), callsigns and every source's own id, pointing at a leg. |
| `observations` | `id`, append-only | Everything every source ever said: field, value, source, measurement or claim, times, confidence. |
| `current_values` | (`leg_id`, `field`) | The chosen value of each field, its confidence, the observation it came from, the runner-up. |
| `field_changes` | `id`, append-only | One row each time a chosen value changes: old and new value and confidence, which observation caused it, when. |

Three of the tables, whole (the other four have the same shape; the full module is below):

<!-- excerpt: flight_models.tom (shown in part; the block below has all of it) -->
```tomato
# from flight_models.tom
export class Leg:
    id: int = 0
    airline: str = ''
    flight_date: str = ''
    origin: str = ''
    dest: str = ''
    sched_out: int = 0
    sched_in: int = 0
    pattern_id: int | None = None
    version: int = 0

export def load_leg(r: Row) -> Leg:
    g = Leg()
    g.id = r.int('id')
    g.airline = r.str('airline')
    g.flight_date = r.str('flight_date')
    g.origin = r.str('origin')
    g.dest = r.str('dest')
    g.sched_out = r.int('sched_out')
    g.sched_in = r.int('sched_in')
    g.pattern_id = r.opt_int('pattern_id')
    g.version = r.int('version')
    return g

export def dump_leg(g: Leg, w: Writer):
    w.int('id', g.id, key=True, auto=True)
    w.str('airline', g.airline, unique='identity')
    w.str('flight_date', g.flight_date, unique='identity')
    w.str('origin', g.origin, unique='identity', index='board')
    w.str('dest', g.dest)
    w.int('sched_out', g.sched_out, unique='identity', index='board')
    w.int('sched_in', g.sched_in)
    w.opt_int('pattern_id', g.pattern_id, refs='patterns.id')
    w.version('version', g.version)

export class Legs:
    id: Col[int] = int_col('id')
    airline: Col[str] = str_col('airline')
    flight_date: Col[str] = str_col('flight_date')
    origin: Col[str] = str_col('origin')
    sched_out: Col[int] = int_col('sched_out')
    table: Table[Leg] = Table[Leg]('legs', load_leg, dump_leg)

export class Observation:
    id: int = 0
    leg_id: int = 0
    field: str = ''
    value: str = ''
    source_id: int = 0
    kind: str = ''
    observed_at: int = 0
    fetched_at: int = 0
    confidence: float = 0.0
    rejected: bool = False

export def dump_observation(o: Observation, w: Writer):
    w.int('id', o.id, key=True, auto=True)
    w.int('leg_id', o.leg_id, refs='legs.id', index='leg_field')
    w.str('field', o.field, index='leg_field')
    w.str('value', o.value)
    w.int('source_id', o.source_id, refs='sources.id')
    w.str('kind', o.kind)
    w.int('observed_at', o.observed_at, index='leg_field')
    w.int('fetched_at', o.fetched_at)
    w.float('confidence', o.confidence)
    w.bool('rejected', o.rejected)

export class Observations:
    leg_id: Col[int] = int_col('leg_id')
    field: Col[str] = str_col('field')
    observed_at: Col[int] = int_col('observed_at')
    fetched_at: Col[int] = int_col('fetched_at')
    rejected: Col[bool] = bool_col('rejected')
    table: Table[Observation] = Table[Observation]('observations', load_observation, dump_observation).append_only()

export class Current:
    leg_id: int = 0
    field: str = ''
    value: str = ''
    confidence: float = 0.0
    observation_id: int = 0
    observed_at: int = 0
    disagree: bool = False
    runner_up: str | None = None
    runner_up_confidence: float | None = None

export def dump_current(c: Current, w: Writer):
    w.int('leg_id', c.leg_id, key=True, refs='legs.id')
    w.str('field', c.field, key=True)
    w.str('value', c.value)
    w.float('confidence', c.confidence)
    w.int('observation_id', c.observation_id, refs='observations.id')
    w.int('observed_at', c.observed_at)
    w.bool('disagree', c.disagree)
    w.opt_str('runner_up', c.runner_up)
    w.opt_float('runner_up_confidence', c.runner_up_confidence)

# all the tables, made once and shared by every task (they never change)
export class Schema:
    sources: Sources = Sources()
    patterns: Patterns = Patterns()
    legs: Legs = Legs()
    aliases: Aliases = Aliases()
    observations: Observations = Observations()
    currents: Currents = Currents()
    changes: Changes = Changes()

    def tables(self) -> list[TableBase]:
        return [self.sources.table, self.patterns.table, self.legs.table, self.aliases.table,
                self.observations.table, self.currents.table, self.changes.table]
```

<details><summary>The whole <code>flight_models.tom</code> (all seven tables)</summary>

<!-- check: flight_models.tom -->
```tomato
from db import Row, Writer, Table, TableBase, Col, int_col, str_col, bool_col, float_col

# ---- sources: who reports values (an airline, an airport, ADS-B, ...) ----
export class Source:
    id: int = 0
    name: str = ''
    kind: str = ''
    enabled: bool = True

export def load_source(r: Row) -> Source:
    s = Source()
    s.id = r.int('id')
    s.name = r.str('name')
    s.kind = r.str('kind')
    s.enabled = r.bool('enabled')
    return s

export def dump_source(s: Source, w: Writer):
    w.int('id', s.id, key=True, auto=True)
    w.str('name', s.name, unique='name')
    w.str('kind', s.kind)
    w.bool('enabled', s.enabled, default=True)

export class Sources:
    id: Col[int] = int_col('id')
    name: Col[str] = str_col('name')
    enabled: Col[bool] = bool_col('enabled')
    table: Table[Source] = Table[Source]('sources', load_source, dump_source)

# ---- patterns: what the timetable says repeats ----
export class Pattern:
    id: int = 0
    airline: str = ''
    number: str = ''
    origin: str = ''
    dest: str = ''
    dep_local: str = ''
    arr_local: str = ''
    arr_day_offset: int = 0
    days: int = 0
    valid_from: str = ''
    valid_to: str = ''
    aircraft_type: str | None = None
    last_seen: int = 0

export def load_pattern(r: Row) -> Pattern:
    p = Pattern()
    p.id = r.int('id')
    p.airline = r.str('airline')
    p.number = r.str('number')
    p.origin = r.str('origin')
    p.dest = r.str('dest')
    p.dep_local = r.str('dep_local')
    p.arr_local = r.str('arr_local')
    p.arr_day_offset = r.int('arr_day_offset')
    p.days = r.int('days')
    p.valid_from = r.str('valid_from')
    p.valid_to = r.str('valid_to')
    p.aircraft_type = r.opt_str('aircraft_type')
    p.last_seen = r.int('last_seen')
    return p

export def dump_pattern(p: Pattern, w: Writer):
    w.int('id', p.id, key=True, auto=True)
    w.str('airline', p.airline, unique='flight')
    w.str('number', p.number, unique='flight')
    w.str('origin', p.origin, unique='flight')
    w.str('dest', p.dest)
    w.str('dep_local', p.dep_local)
    w.str('arr_local', p.arr_local)
    w.int('arr_day_offset', p.arr_day_offset)
    w.int('days', p.days)
    w.str('valid_from', p.valid_from, unique='flight')
    w.str('valid_to', p.valid_to)
    w.opt_str('aircraft_type', p.aircraft_type)
    w.int('last_seen', p.last_seen)

export class Patterns:
    valid_from: Col[str] = str_col('valid_from')
    valid_to: Col[str] = str_col('valid_to')
    table: Table[Pattern] = Table[Pattern]('patterns', load_pattern, dump_pattern)

# ---- legs: one real flight, the main row ----
export class Leg:
    id: int = 0
    airline: str = ''
    flight_date: str = ''
    origin: str = ''
    dest: str = ''
    sched_out: int = 0
    sched_in: int = 0
    pattern_id: int | None = None
    version: int = 0

export def load_leg(r: Row) -> Leg:
    g = Leg()
    g.id = r.int('id')
    g.airline = r.str('airline')
    g.flight_date = r.str('flight_date')
    g.origin = r.str('origin')
    g.dest = r.str('dest')
    g.sched_out = r.int('sched_out')
    g.sched_in = r.int('sched_in')
    g.pattern_id = r.opt_int('pattern_id')
    g.version = r.int('version')
    return g

export def dump_leg(g: Leg, w: Writer):
    w.int('id', g.id, key=True, auto=True)
    w.str('airline', g.airline, unique='identity')
    w.str('flight_date', g.flight_date, unique='identity')
    w.str('origin', g.origin, unique='identity', index='board')
    w.str('dest', g.dest)
    w.int('sched_out', g.sched_out, unique='identity', index='board')
    w.int('sched_in', g.sched_in)
    w.opt_int('pattern_id', g.pattern_id, refs='patterns.id')
    w.version('version', g.version)

export class Legs:
    id: Col[int] = int_col('id')
    airline: Col[str] = str_col('airline')
    flight_date: Col[str] = str_col('flight_date')
    origin: Col[str] = str_col('origin')
    sched_out: Col[int] = int_col('sched_out')
    table: Table[Leg] = Table[Leg]('legs', load_leg, dump_leg)

# ---- leg aliases: flight numbers, callsigns and every source's own id, pointing at our leg ----
export class Alias:
    leg_id: int = 0
    kind: str = ''
    value: str = ''

export def load_alias(r: Row) -> Alias:
    a = Alias()
    a.leg_id = r.int('leg_id')
    a.kind = r.str('kind')
    a.value = r.str('value')
    return a

export def dump_alias(a: Alias, w: Writer):
    w.int('leg_id', a.leg_id, key=True, refs='legs.id')
    w.str('kind', a.kind, key=True, index='lookup')
    w.str('value', a.value, key=True, index='lookup')

export class Aliases:
    leg_id: Col[int] = int_col('leg_id')
    kind: Col[str] = str_col('kind')
    value: Col[str] = str_col('value')
    table: Table[Alias] = Table[Alias]('leg_aliases', load_alias, dump_alias)

# ---- observations: everything every source ever said (append-only) ----
export class Observation:
    id: int = 0
    leg_id: int = 0
    field: str = ''
    value: str = ''
    source_id: int = 0
    kind: str = ''
    observed_at: int = 0
    fetched_at: int = 0
    confidence: float = 0.0
    rejected: bool = False

export def load_observation(r: Row) -> Observation:
    o = Observation()
    o.id = r.int('id')
    o.leg_id = r.int('leg_id')
    o.field = r.str('field')
    o.value = r.str('value')
    o.source_id = r.int('source_id')
    o.kind = r.str('kind')
    o.observed_at = r.int('observed_at')
    o.fetched_at = r.int('fetched_at')
    o.confidence = r.float('confidence')
    o.rejected = r.bool('rejected')
    return o

export def dump_observation(o: Observation, w: Writer):
    w.int('id', o.id, key=True, auto=True)
    w.int('leg_id', o.leg_id, refs='legs.id', index='leg_field')
    w.str('field', o.field, index='leg_field')
    w.str('value', o.value)
    w.int('source_id', o.source_id, refs='sources.id')
    w.str('kind', o.kind)
    w.int('observed_at', o.observed_at, index='leg_field')
    w.int('fetched_at', o.fetched_at)
    w.float('confidence', o.confidence)
    w.bool('rejected', o.rejected)

export class Observations:
    leg_id: Col[int] = int_col('leg_id')
    field: Col[str] = str_col('field')
    observed_at: Col[int] = int_col('observed_at')
    fetched_at: Col[int] = int_col('fetched_at')
    rejected: Col[bool] = bool_col('rejected')
    table: Table[Observation] = Table[Observation]('observations', load_observation, dump_observation).append_only()

# ---- current value per field: the chosen observation, with its confidence ----
export class Current:
    leg_id: int = 0
    field: str = ''
    value: str = ''
    confidence: float = 0.0
    observation_id: int = 0
    observed_at: int = 0
    disagree: bool = False
    runner_up: str | None = None
    runner_up_confidence: float | None = None

export def load_current(r: Row) -> Current:
    c = Current()
    c.leg_id = r.int('leg_id')
    c.field = r.str('field')
    c.value = r.str('value')
    c.confidence = r.float('confidence')
    c.observation_id = r.int('observation_id')
    c.observed_at = r.int('observed_at')
    c.disagree = r.bool('disagree')
    c.runner_up = r.opt_str('runner_up')
    c.runner_up_confidence = r.opt_float('runner_up_confidence')
    return c

export def dump_current(c: Current, w: Writer):
    w.int('leg_id', c.leg_id, key=True, refs='legs.id')
    w.str('field', c.field, key=True)
    w.str('value', c.value)
    w.float('confidence', c.confidence)
    w.int('observation_id', c.observation_id, refs='observations.id')
    w.int('observed_at', c.observed_at)
    w.bool('disagree', c.disagree)
    w.opt_str('runner_up', c.runner_up)
    w.opt_float('runner_up_confidence', c.runner_up_confidence)

export class Currents:
    leg_id: Col[int] = int_col('leg_id')
    field: Col[str] = str_col('field')
    table: Table[Current] = Table[Current]('current_values', load_current, dump_current)

# ---- change history per field: one row each time the chosen value changes (append-only) ----
export class Change:
    id: int = 0
    leg_id: int = 0
    field: str = ''
    old_value: str | None = None
    new_value: str = ''
    old_confidence: float | None = None
    new_confidence: float = 0.0
    observation_id: int = 0
    changed_at: int = 0

export def load_change(r: Row) -> Change:
    c = Change()
    c.id = r.int('id')
    c.leg_id = r.int('leg_id')
    c.field = r.str('field')
    c.old_value = r.opt_str('old_value')
    c.new_value = r.str('new_value')
    c.old_confidence = r.opt_float('old_confidence')
    c.new_confidence = r.float('new_confidence')
    c.observation_id = r.int('observation_id')
    c.changed_at = r.int('changed_at')
    return c

export def dump_change(c: Change, w: Writer):
    w.int('id', c.id, key=True, auto=True)
    w.int('leg_id', c.leg_id, refs='legs.id', index='leg_field')
    w.str('field', c.field, index='leg_field')
    w.opt_str('old_value', c.old_value)
    w.str('new_value', c.new_value)
    w.opt_float('old_confidence', c.old_confidence)
    w.float('new_confidence', c.new_confidence)
    w.int('observation_id', c.observation_id, refs='observations.id')
    w.int('changed_at', c.changed_at, index='leg_field')

export class Changes:
    leg_id: Col[int] = int_col('leg_id')
    field: Col[str] = str_col('field')
    changed_at: Col[int] = int_col('changed_at')
    table: Table[Change] = Table[Change]('field_changes', load_change, dump_change).append_only()

# ---- all the tables, made once and shared by every task (they never change) ----
export class Schema:
    sources: Sources = Sources()
    patterns: Patterns = Patterns()
    legs: Legs = Legs()
    aliases: Aliases = Aliases()
    observations: Observations = Observations()
    currents: Currents = Currents()
    changes: Changes = Changes()

    def tables(self) -> list[TableBase]:
        return [self.sources.table, self.patterns.table, self.legs.table, self.aliases.table,
                self.observations.table, self.currents.table, self.changes.table]
```

</details>

### 8.2 Writing: the connectors

Each connector fetches, parses and scores on its own, then hands a batch to `record`. All the database work of a batch is one short
write transaction: log every observation, then choose the field's current value again by the rule of flight-model.md 5b. The
confidence of each recent observation is worked out anew for its age, rejected observations never take part, the best one wins (a
tie goes to the fresher), and the best one with another value is kept as the runner-up. A change row is written when the chosen value
changes. Because the transaction holds the one writer, this read-then-write needs no other locking, and the HTTP server's readers never
see a half-applied batch.

<!-- check: flight_app.tom -->
```tomato
from db import Database, Tx, BusyError, connect
from flight_models import Schema, Leg, Observation, Current, Change
from time import time
import asyncio

# One short write transaction per batch: every observation is logged, then each field it touched is chosen again.
# Nothing else can write meanwhile, so read-then-write here needs no extra locking.
export async def record(db: Database, s: Schema, batch: list[Observation]):
    tx = await db.begin()
    try:
        now = int(time())
        for o in batch:
            o.fetched_at = now
            o.id = await s.observations.table.insert(tx, o)
            if not o.rejected:
                await choose(tx, s, o.leg_id, o.field, now)
        await tx.commit()
    finally:
        tx.close()

# flight-model.md 5b: score the field's recent observations as of now, leave out rejected ones, keep the best (newest first, so a
# tie goes to the fresher) and the best one with another value as the runner-up, and log a change when the chosen value changes
async def choose(tx: Tx, s: Schema, leg_id: int, field: str, now: int):
    obs = await s.observations.table.select().where(s.observations.leg_id == leg_id).where(s.observations.field == field).where(s.observations.rejected == False).order_by(s.observations.observed_at.desc()).limit(50).all(tx)
    scores: list[float] = []
    for o in obs:
        scores.append(score(o, now))
    w = -1
    for i in range(len(obs)):
        if w < 0 or scores[i] > scores[w]:
            w = i
    if w < 0:
        return
    r = -1
    for i in range(len(obs)):
        if obs[i].value != obs[w].value and (r < 0 or scores[i] > scores[r]):
            r = i
    c = Current()
    c.leg_id = leg_id
    c.field = field
    c.value = obs[w].value
    c.confidence = scores[w]
    c.observation_id = obs[w].id
    c.observed_at = obs[w].observed_at
    if r >= 0:
        c.disagree = True
        c.runner_up = obs[r].value
        c.runner_up_confidence = scores[r]
    cur = await s.currents.table.select().where(s.currents.leg_id == leg_id).where(s.currents.field == field).first(tx)
    if cur is None or cur.value != c.value:
        await s.changes.table.insert(tx, change_from(cur, c, now))
    await s.currents.table.upsert(tx, c)

# The confidence an observation has now: the confidence it was stored with, halved for each hour of age. 5b's other parts
# (each source's trust per field and each field's allowed age, which are settings, and the rise when independent
# measurements agree) belong here too; they are left out to keep the example short.
def score(o: Observation, now: int) -> float:
    return o.confidence * 0.5 ** ((now - o.observed_at) / 3600)

def change_from(cur: Current | None, c: Current, now: int) -> Change:
    h = Change()
    h.leg_id = c.leg_id
    h.field = c.field
    if cur is not None:
        h.old_value = cur.value
        h.old_confidence = cur.confidence
    h.new_value = c.value
    h.new_confidence = c.confidence
    h.observation_id = c.observation_id
    h.changed_at = now
    return h
```

What one batch sends when the airport says gate C5 (confidence 0.85, ten minutes ago) and the log already has the airline's C1
(confidence 0.9, five hours older). The recording driver was told to answer the observations query with those two rows. C1 has aged to
0.03, so C5 is chosen and C1 is kept as the runner-up:

```text
BEGIN IMMEDIATE
insert into "observations" ("leg_id", "field", "value", "source_id", "kind", "observed_at", "fetched_at", "confidence", "rejected") values (?, ?, ?, ?, ?, ?, ?, ?, ?)   [1, "gate", "\"C5\"", 2, "claim", 1796032918, 1796033518, 0.85, 0]
select "id", "leg_id", "field", "value", "source_id", "kind", "observed_at", "fetched_at", "confidence", "rejected" from "observations" where ("leg_id" = ?) and ("field" = ?) and ("rejected" = ?) order by "observed_at" desc limit ?   [1, "gate", 0, 50]
select "leg_id", "field", "value", "confidence", "observation_id", "observed_at", "disagree", "runner_up", "runner_up_confidence" from "current_values" where ("leg_id" = ?) and ("field" = ?) limit ?   [1, "gate", 1]
insert into "field_changes" ("leg_id", "field", "old_value", "new_value", "old_confidence", "new_confidence", "observation_id", "changed_at") values (?, ?, ?, ?, ?, ?, ?, ?)   [1, "gate", null, "\"C5\"", null, 0.7572639104192883, 7, 1796033518]
insert into "current_values" ("leg_id", "field", "value", "confidence", "observation_id", "observed_at", "disagree", "runner_up", "runner_up_confidence") values (?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict ("leg_id", "field") do update set "value" = excluded."value", "confidence" = excluded."confidence", "observation_id" = excluded."observation_id", "observed_at" = excluded."observed_at", "disagree" = excluded."disagree", "runner_up" = excluded."runner_up", "runner_up_confidence" = excluded."runner_up_confidence"   [1, "gate", "\"C5\"", 0.7572639104192883, 7, 1796032918, 1, "\"C1\"", 0.02505652644769704]
COMMIT
```

Choosing reads at most the field's 50 newest observations: one indexed query (`leg_field`), and the query API was enough for the
whole rule. The scoring itself is plain Tomato, which is where a rule that depends on settings belongs.

### 8.3 Reading: what the HTTP server asks

<!-- check: flight_app.tom -->
```tomato
export class BoardRow:
    leg: Leg = Leg()
    values: dict[str, str] = {}

# the departures board of an airport between two times: two queries in one read transaction, so both see the same moment
export async def departures(db: Database, s: Schema, airport: str, start: int, end: int) -> list[BoardRow]:
    snap = await db.begin_read()
    try:
        legs = await s.legs.table.select().where(s.legs.origin == airport).where(s.legs.sched_out.between(start, end)).order_by(s.legs.sched_out.asc()).all(snap)
        ids: list[int] = []
        for g in legs:
            ids.append(g.id)
        wanted = ['status', 'gate', 'est_out', 'tail']
        values = await s.currents.table.select().where(s.currents.leg_id.is_in(ids)).where(s.currents.field.is_in(wanted)).all(snap)
        rows: dict[int, BoardRow] = {}
        out: list[BoardRow] = []
        for g in legs:
            b = BoardRow()
            b.leg = g
            rows[g.id] = b
            out.append(b)
        for v in values:
            rows[v.leg_id].values[v.field] = v.value
        return out
    finally:
        snap.close()

# a leg by its flight number on a date: aliases point at legs (a codeshare is several aliases on one leg)
export async def find_legs(db: Database, s: Schema, number: str, date: str) -> list[Leg]:
    hits = await s.aliases.table.select().where(s.aliases.kind == 'number').where(s.aliases.value == number).all(db)
    ids: list[int] = []
    for a in hits:
        ids.append(a.leg_id)
    return await s.legs.table.select().where(s.legs.id.is_in(ids)).where(s.legs.flight_date == date).all(db)

# "when did the gate change": the change history of one field, oldest first
export async def history(db: Database, s: Schema, leg_id: int, field: str) -> list[Change]:
    return await s.changes.table.select().where(s.changes.leg_id == leg_id).where(s.changes.field == field).order_by(s.changes.changed_at.asc()).all(db)

# "what did we believe at 3:15 PM": the last change at or before that moment
export async def believed_at(db: Database, s: Schema, leg_id: int, field: str, at: int) -> str | None:
    c = await s.changes.table.select().where(s.changes.leg_id == leg_id).where(s.changes.field == field).where(s.changes.changed_at <= at).order_by(s.changes.changed_at.desc()).first(db)
    if c is None:
        return None
    return c.new_value

# the kill switch of a source: one set-based update
export async def disable_source(db: Database, s: Schema, name: str) -> bool:
    n = await s.sources.table.select().where(s.sources.name == name).update(db, s.sources.enabled.to(False))
    return n == 1
```

The board is two statements, whatever the number of legs (no lazy loading, so no "N+1"), and the read transaction makes both see one
moment even while connectors commit in between. With three legs on the board (`snap.close()` then ends the read transaction):

```text
BEGIN
select "id", "airline", "flight_date", "origin", "dest", "sched_out", "sched_in", "pattern_id", "version" from "legs" where ("origin" = ?) and ("sched_out" between ? and ?) order by "sched_out" asc   ["EWR", 0, 2000000000]
select "leg_id", "field", "value", "confidence", "observation_id", "observed_at", "disagree", "runner_up", "runner_up_confidence" from "current_values" where ("leg_id" in (?, ?, ?)) and ("field" in (?, ?, ?, ?))   [11, 12, 13, "status", "gate", "est_out", "tail"]
```

"As known at time T" for a field the change history does not cover (a rule changed, and the log is replayed) reads the log itself:
`s.observations.table.select().where(...).where(s.observations.fetched_at <= t).all(db)`, then the scoring of `choose` with `t` as now.

### 8.4 The program: connectors write while the server reads

The HTTP server's API is not designed yet (`docs/next-features.md`, item 10), so its handlers appear here as the functions above,
which take `db` and the `Schema` as arguments. With no closures and no module-level values, that is how any handler will reach them:
as fields of a handler object, or as arguments.

<!-- check: flight_app.tom -->
```tomato
async def connector(db: Database, s: Schema, name: str):
    while True:
        batch = await fetch_batch(name)          # the slow part: network, parsing, scoring; no connection is held
        try:
            await asyncio.wait_for(start record(db, s, batch), 10.0)
        catch BusyError:
            print(name, 'the database stayed busy; the batch is retried next round')
        await sleep(30.0)

async def fetch_batch(name: str) -> list[Observation]:
    out: list[Observation] = []
    return out

@main
async def main():
    db = await connect('/data/flights/flights.db', readers=8)
    s = Schema()
    await db.migrate(s.tables())
    ual = start connector(db, s, 'united')
    adsb = start connector(db, s, 'adsb')
    board = await departures(db, s, 'EWR', int(time()), int(time()) + 3 * 3600)
    print(len(board), 'legs on the board')
    await ual
    await adsb
```

How it behaves:

- Each connector holds no connection while it fetches; it takes the writer only for `record`'s short transaction. Two connectors that
  finish at once take turns, first come, first served.
- The server's reads go to the 8 readers and never wait for a connector (WAL). A board can show a value at most one batch old.
- A connector stuck behind a long transaction gets `BusyError` after `busy_timeout` and retries next round, so no connector can stall
  the others for long. `wait_for` puts a ceiling on a whole batch.
- Under the threads design the same program uses several cores with no change: the connectors and the handlers are tasks, the
  `Schema` is immutable, and the pool's waiting lines are `asyncio` primitives (4.1).

What it does not do yet: position tracks ("one compressed blob per leg", flight-model section 6) fit a `bytes` column
(`w.bytes('track', g.track)`) in a table of their own, so the legs table stays small.

---

## 9. Open questions for Davis

1. **L1: may `@eq`, `@lt`, `@le`, `@gt`, `@ge` return something other than `bool`, with a new `@ne`?** (3.1). It is what makes
   `users.age > 18` work; it breaks no program, and the scratch compiler shows the check is the only obstacle. *Recommendation:* yes.
   Reserve the marker name `ne` before 1.0 (and `open` and `close` for the `with` markers if that design has not), and build the rest
   with the seed in 1.x. If no: the seed uses methods (`users.age.gt(18)`) as its one way.
2. **The hand-written `load` and `dump`.** Each column is written three or four times (3.7). Options: (a) accept it; (b) a generator in
   the seed (`tomato run` of a seed tool) that reads the row class and writes `load`, `dump` and the `Col`s into a file you commit,
   as sqlc and Prisma do; (c) a language feature that lists a class's fields at compile time. *Recommendation:* (a) for the first
   version, then count the lines once the flight tracker's tables are written. If it hurts, (b): it produces exactly the code a person
   would write, so it changes nothing else. (c) is the largest and should wait for a second use.
3. **Where the `Driver` interface lives.** In the `db` seed (a Postgres seed depends on `db`), in a tiny seed of its own, or in std.
   *Recommendation:* in `db` for now. Moving it later into its own seed is cheap; putting it in std would freeze it.
4. **When `sqlite3` ships, and frozen or not.** *Recommendation:* reserve the name in `std/reserved.txt` before 1.0, and ship the module
   in a 1.x release on the unstable list (a row next to U7). Promote it once the flight tracker has run on it for a while.
5. **The pool defaults:** 4 readers, `busy_timeout` 5 seconds, WAL on, foreign keys on. *Recommendation:* as listed; the flight tracker
   sets `readers=8`.
6. **`synchronous`.** SQLite's default (FULL) syncs on every commit; NORMAL, safe with WAL against a program crash but not a power cut,
   is several times faster for small transactions. *Recommendation:* keep FULL as the default (no surprise) and document
   `pragmas={'synchronous': 'NORMAL'}`. The flight tracker, which can re-fetch, could use NORMAL.
7. **One OS thread per connection, or the threads design's blocking-call pool?** *Recommendation:* one per connection (a pool of 9
   connections is 9 threads). It never starves other work, keeps each SQLite handle on one thread, and needs nothing from the threads
   design except waking a task from another thread. Revisit if that design builds a general blocking pool with per-key ordering.
8. **No joins, `group by` or aggregates beyond `count` in the first version.** Related rows come from a second query with `is_in`;
   reports use `raw_rows`. *Recommendation:* yes, and add a typed join only if the flight tracker's real pages need one often.
9. **Verbs give values back instead of changing your object** (`u.id = await t.insert(db, u)`, `u.version = await t.update(db, u)`).
   *Recommendation:* yes. It is one more assignment, and it keeps the rule "the library never changes your objects" with no exception.
10. **Times as `int` seconds (UTC) in the first version,** with no `datetime` column type. *Recommendation:* yes; a `datetime_col` can
    come later without changing anything here.
11. **Whole results in memory.** `all()` returns a list; there is no streaming cursor. *Recommendation:* yes for the first version
    (page with `limit`, or by key: `where(t.id > last_id).limit(500)`); a streaming `each()` can be added later.
12. **`tx.close()` is a plain call that rolls back if needed** (queued on the connection, never waits). The alternative is
    `await tx.rollback()` in a `catch`. *Recommendation:* the plain `close()`. It is what a `finally` and a 1.1 `@close` method want,
    and the statements you ask for are still all `await`s.
13. **The seed's name.** `db` (module `db`, seed `owner/db`), or `orm`, or `table`. *Recommendation:* `db`. It reads well (`from db
    import Table`), and it is not a reserved std name.

---

## 10. Compared with other libraries

| Library | Borrowed | Rejected, and why |
| --- | --- | --- |
| **SQLAlchemy** | Column objects with operators that build SQL (Core); `Table` as an object | The session, engine and connection split, the unit of work, the identity map, lazy loading, expiring objects after commit, two query styles (1.x and 2.0), and the declarative base. Each is a place where something happens that the code does not show. |
| **Django ORM** | Chained `where` joined with AND; migrations from the models | The global connection, querysets that run lazily when you iterate, attribute access that runs queries (`book.author`), and model classes that inherit their power from a metaclass. |
| **Peewee** | A small API; operators on fields; one way to do things | Module-level database objects and thread-local connection state: Tomato has no module state, and a task may move between threads. |
| **Prisma** | One typed method per action; results are plain objects; generated, readable mapping code (open question 2b) | A separate schema language and a query engine process beside the program. |
| **Drizzle** | Tables as plain objects, conditions as plain functions (`gt(users.age, 18)` is our fallback form); "if you know SQL you know it" | Nothing major; its typing leans on TypeScript inference that Tomato does not have, which is why `load` and `dump` are explicit. |
| **Go `database/sql` and sqlc** | `Pool` and `Conn` as objects; explicit `Scan` into fields (our `load`); a transaction you pass to the queries | Go's pool hides which connection a statement uses, which makes SQLite's one-writer rule invisible; ours names `reader` and `writer`. sqlc's SQL-first generation is the opposite of "no SQL text". |
| **Rust sqlx** | Async everywhere; bound parameters only; the escape hatch is plain SQL with binds | Compile-time checking of SQL against a live database: too heavy for a seed with no macros. |
| **Rust Diesel** | The query is built, then run by a verb that takes the connection (`query.load(&mut conn)` is our `q.all(db)`); migrations as numbered steps | The `table!` macro and its type machinery, which Tomato cannot express (no macros, no generic methods). |

The one-sentence summary: SQLAlchemy Core's column operators, Diesel's "build, then run with a connection", Go's explicit mapping,
and nothing that runs behind the program's back.

---

## Appendix A: where this touches other work

- **Threads (`docs/threads-design.md`, in progress).** The driver needs one thing from it: a task parked on a job must be wakeable
  from another OS thread. `requests` (libcurl) and `socket` (address lookup) need the same. Section 4.1's three rules keep the seed
  correct whichever reference-count scheme that design picks.
- **`with` (D159a, 1.1).** The design needs only that `@close` can be a plain method, which `Tx.close()` and `Connection.close()`
  are. Whether `with` takes an `await` expression (`with await db.begin() as tx`) is that design's question.
- **The HTTP server (next-features item 10).** It needs a way to give handlers shared objects (the `Database`, the `Schema`) without
  closures. A handler object with fields is enough.
- **Generic methods (D60a, P91).** If they come, `Row.int`/`Row.opt_int` and their siblings can become `r.get[int]`, and a
  `db.all(q)` form becomes possible. Neither is needed.

## Appendix B: how the examples were checked

Built `tomato` from `compiler/bootstrap/tomato.ll` at `a7ef1b3c` (clang 21), and a second one from `compiler/src/` with the two
"must return bool" checks of `@eq`/`@lt`/`@le`/`@gt`/`@ge` removed (proposal L1; scratch, not committed). In a scratch folder (not
committed): a stub `sqlite3.tom` with the API of section 2 (bodies that raise), and a stub `db.tom` with the API of section 3, real SQL
generation, and the `RecordingDriver`. Each block above marked with a `check:` comment in the source of this file was extracted
by that label (blocks with one label are one file, in order) and compiled with `tomato compile`. The block marked `excerpt:` was checked
to be, line for line, part of the full file it comes from.

| Example | As written, with L1 | As written, today's compiler | Method form, today's compiler |
| --- | --- | --- | --- |
| §1 `models.tom` | compiles | E253 | compiles |
| §1 `app.tom` | compiles, and runs (the listing in §1) | E253 | compiles |
| §2 `driver.tom` | compiles | compiles | compiles |
| §5 `migrate.tom` | compiles | E253 | compiles |
| §6 `errors.tom` | compiles | E253 | compiles |
| §8 `flight_models.tom` | compiles | E253 | compiles |
| §8 `flight_app.tom` | compiles, and runs (the listings in §8) | E253 | compiles |
| §1 the 1.1 `with` sketch | not checkable: no compiler has `with` | | |

"E253" in the middle column is the stub's own `Col` (its `@gt` returns a condition), so every file that imports `db` stops there; that
column is what L1 changes. "Method form" is the same text with each comparison inside `where`, `any_of` and `all_of` rewritten from
`a == b`, `a < b`, ... to `a.eq(b)`, `a.lt(b)`, ..., against the same stub with those methods instead of the markers: the fallback if L1
is declined. The runs used a `main` that passes `use(RecordingDriver())` instead of `connect(...)`; for the board, the recording driver
was told to answer the legs query with three legs (ids 11, 12, 13), and for a connector batch to answer the observations query with two observations. The `text` blocks are outlines and outputs, not Tomato.

What this cannot show: that the stub's SQL is what the real seed would send (it is the design's intent, written once, and it has never
met SQLite), and anything about threads, which nothing here exercises. The stubs and the extraction script are in the task's scratch
folder, not in the repository.
