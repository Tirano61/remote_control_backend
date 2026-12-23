# Migrations

SQL that changes the schema of a database that already has data. In production the
backend never changes the schema itself (`synchronize` is off there): a person applies
these files, **before** deploying the release that needs them, with
`npm run db:migrate:production`, following
[docs/GITHUB_ACTIONS_DEPLOYMENT.md](../docs/GITHUB_ACTIONS_DEPLOYMENT.md#migrations).

Development databases with `synchronize` (the default outside production) get the same
change on their own when the backend starts.

| File | What | Reversible |
|---|---|---|
| `20261222_admin_deletion.up.sql` | `deletedAt` in `users` and `devices` (logical deletion), the email unique only among accounts that are not deleted, and a CHECK so that something deleted is never active | `20261222_admin_deletion.down.sql`, only while nothing has been deleted |

---

## Applying them to production

From the development computer, with the repository and `npm ci`:

```bash
npm run db:migrate:production -- --check                       # read only: state, pending SQL, token
npm run db:migrate:production -- --execute --confirm <token>   # applies, then verifies
npm run db:migrate:production -- --verify                      # read only: state, and the schema against the entities
```

Nothing runs it on its own: not the backend, not the deployment, not the rollback.

### Requirements

The same as `npm run db:bootstrap:production`
([PRODUCTION_DATABASE_BOOTSTRAP.md](../docs/PRODUCTION_DATABASE_BOOTSTRAP.md#requirements)),
and the same handling of the connection:

* `.env.production` in the root of the repository (or `--env-file <path>`), with the URL
  of the role that **owns the tables** (in Neon, `<database>_owner`). Pooled or direct,
  both work: everything runs in explicit transactions and the lock is per transaction.
* `.env`, the development one (or `--dev-env-file <path>`), only to prove that production
  is another database. It opens one `READ ONLY` transaction there.
* A terminal without `DATABASE_URL` or `PG*` variables. With one, it stops.
* It prints the name of the database, the Neon region and fingerprints; never the URL, the
  user, the password or the full host.

### The state of each migration

It does not keep a table of applied migrations. Each migration declares, in
`src/database/schema-migrations/schema-migrations.registry.ts`, the columns, indexes and
constraints it creates or removes, and the catalog says where the database is:

| State | Meaning | What the command does |
|---|---|---|
| `pending` | everything as **before** the migration | applies it |
| `applied` | everything as **after** it | nothing. Also for a database created with `db:bootstrap:production` after the migration existed |
| `PARTIAL` | anything else | stops, lists each object, and changes nothing. Somebody changed the schema by hand: `npm run db:bootstrap:production -- --verify` shows the differences |

### `--check`

Changes nothing: every statement is a read, inside a `READ ONLY` transaction, and a guard
refuses anything else before sending it. It prints:

* the target: database, server, PostgreSQL version, TLS, and that it is not development;
* the tables the migrations touch, whether this role owns them, and how many other sessions
  hold a lock on them right now (normal with the backend running);
* the state of each migration;
* for each pending one: its file, the SHA-256 of the file, and every line it will run;
* the command with the token.

The token covers this database (by the identity the server reports), the pending
migrations and the exact content of their files. With another database, another state or
a changed file, it does not match and nothing is applied.

### `--execute --confirm <token>`

Repeats every check of `--check`, compares the token, and then, **for each pending
migration, in order, in its own transaction**:

1. `statement_timeout` 120 s, `idle_in_transaction_session_timeout` 60 s;
2. `pg_try_advisory_xact_lock(1380142407, 1)`: if another run holds it, it stops;
3. reads the state again, under the lock: still `pending`;
4. runs the file between its `BEGIN;` and its `COMMIT;`, exactly as written, with its own
   `lock_timeout`;
5. reads the state again: it has to be `applied`, or **`ROLLBACK`**;
6. `COMMIT`.

Any error: `ROLLBACK`, and that migration changed nothing. The ones committed before it
stay applied, and the output says which. Then the same verification as `--verify`.

### `--verify`

Read only. The state of each migration, and the catalog of the database against the
entities of this code: tables, columns, indexes (with the condition of the partial ones),
constraints, foreign keys, and what TypeORM would still change. The rows are listed but are
not a problem: it is a database in use (`db:bootstrap:production -- --verify` counts them
as one, because it is meant for a database that was just created).

### Exit codes

| Exit | `--check` | `--execute` | `--verify` |
|---|---|---|---|
| 0 | nothing pending, or ready to apply (with a token) | applied and verified | every migration applied, the schema is the one of the entities |
| 1 | a check failed: nothing was changed | a check failed or the migration was rolled back | a check failed |
| 4 | — | applied, but the verification found differences | something pending or different |

### When it stops

| It says | What happened | What to do |
|---|---|---|
| `55P03` ... `lock_timeout` | Another transaction held a lock on a table longer than the file waits (`20261222`: 5 s). Requests to that table waited at most that long | Nothing changed. `--check` and try again in a moment |
| `PARTIAL: neither before nor after` | The schema was changed by hand | Nothing changed. Find out what with `db:bootstrap:production -- --verify`; do not force it |
| `does not own` | The URL is not the one of the owner | Nothing changed. The owner's URL |
| `The confirmation does not match` | Another database, or something changed since `--check` | Nothing changed. `--check` again |
| `Another run of this command is applying` | Two at once | Nothing changed by this one. Wait, then `--check` |
| `Not committed: ...` | An error inside the migration | It was rolled back. Read the PostgreSQL code |
| The connection dropped during `COMMIT` itself, or the output was lost | Unknown | `--check` says whether it is `applied` |

### What it never does

`synchronize`, `dropSchema`, creating the schema (that is `db:bootstrap:production`),
applying a `down` file, `CREATE INDEX CONCURRENTLY`, or any statement that is not a read,
the control of its transaction, or the body of a reviewed file.

Its compiled code (`dist/database/schema-migrations/`) goes into the package of the VPS,
like the bootstrap's: nothing imports it, it has no entry point there, and the package has
no `migrations/` folder. Tests check that no script of the deployment mentions it.

---

## Writing a migration

1. The schema change of the entities, and `npm run schema:diff` against a copy of
   production to see what is missing. Review it: TypeORM proposes deleting what it does not
   know.
2. `migrations/<yyyymmdd>_<what>.up.sql`, compatible with the release that is running (it
   runs with the new schema until the deployment ends, and again after a rollback):
   * a line `BEGIN;`, the statements, a line `COMMIT;`, and `--` comments around them;
   * `SET LOCAL lock_timeout = '5s';` first: a long wait for a lock would stop the requests
     to that table;
   * no other transaction control (`COMMIT`, `ROLLBACK`, `SAVEPOINT`...) and no
     `CONCURRENTLY` inside. An index that needs `CONCURRENTLY` is applied by hand, on its own.
3. Its way back, `<...>.down.sql`, when there is one, with the condition under which it is
   safe.
4. Its entry at the end of `schema-migrations.registry.ts`: every column, index and
   constraint it creates or removes.
5. Tests: `schema-migrations.cli.spec.ts` checks the file against its entry; a db-spec like
   `test/admin-deletion-migration.db-spec.ts` checks that `up` leaves exactly the schema of
   the entities and keeps the rows.

`down` files are not applied by the command. One is applied by hand, only in the situation
its header describes, with the role that owns the tables:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f migrations/20261222_admin_deletion.down.sql
```

---

## What was validated

`test/schema-migrations.db-spec.ts`, against a throwaway PostgreSQL, one database per case,
owned by a role without superuser (like the owner in Neon), with a password in every URL
that must not appear in any output: `--check` and `--verify` without writing; `--execute`
running exactly the body of the file once, the rows unchanged and the schema the one of the
entities; nothing pending afterwards; a wrong or old token, or the one of another
database; a lock held on `users` (waits 5 s, changes nothing, then applies); two runs at
once; a partial state; a role that does not own the tables; a database created with the
schema of the entities; a file that does not leave what it declares, and one that fails
halfway (both rolled back); the real process; errors of the server that name the user.
After every case no connection of the command is left. Six mutations of the protections
(state after applying, the lock, the token, partial states, the owner, the filter of
secrets) each make a test fail.
