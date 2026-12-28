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
| `20261223_device_application_inventory.up.sql` | Two new tables for the application inventory of each device (`PUT /device/applications`, `GET /devices/:id/applications`): `device_application_inventories` and `device_applications`, with their foreign keys. Changes nothing that exists | `20261223_device_application_inventory.down.sql`, always; it deletes the inventories received (the tablets send them again) |
| `20261228_device_alias.up.sql` | One nullable column, `devices.alias` (`PUT /device/alias`). Changes nothing that exists; every device starts without alias | `20261228_device_alias.down.sql`, always; it **deletes the aliases**, and they do not come back on their own |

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
  of the role that **owns the tables** (in Neon, `<database>_owner`) and, when a pending
  migration creates a table, can **create** in the schema (the owner of the database
  can). Pooled or direct, both work: everything runs in explicit transactions and the
  lock is per transaction.
* `.env`, the development one (or `--dev-env-file <path>`), only to prove that production
  is another database. It opens one `READ ONLY` transaction there.
* A terminal without `DATABASE_URL` or `PG*` variables. With one, it stops.
* It prints the name of the database, the Neon region and fingerprints; never the URL, the
  user, the password or the full host.

### The state of each migration

It does not keep a table of applied migrations. Each migration declares, in
`src/database/schema-migrations/schema-migrations.registry.ts`, the tables, columns,
indexes and constraints it creates or removes, and the catalog says where the database
is:

| State | Meaning | What the command does |
|---|---|---|
| `pending` | everything as **before** the migration | applies it |
| `applied` | everything as **after** it | nothing. Also for a database created with `db:bootstrap:production` after the migration existed |
| `PARTIAL` | anything else | stops, lists each object, and changes nothing. Somebody changed the schema by hand: `npm run db:bootstrap:production -- --verify` shows the differences |

### `--check`

Changes nothing: every statement is a read, inside a `READ ONLY` transaction, and a guard
refuses anything else before sending it. It prints:

* the target: database, server, PostgreSQL version, TLS, and that it is not development;
* the tables the migrations touch, whether this role owns them (or, for a table a
  migration creates, that it is not created yet), and how many other sessions hold a lock
  on them right now (normal with the backend running);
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
| `55P03` ... `lock_timeout` | Another transaction held a lock on a table longer than the file waits (5 s in all of them). Requests to that table waited at most that long | Nothing changed. `--check` and try again in a moment |
| `PARTIAL: neither before nor after` | The schema was changed by hand | Nothing changed. Find out what with `db:bootstrap:production -- --verify`; do not force it |
| `does not own` | The URL is not the one of the owner | Nothing changed. The owner's URL |
| `cannot create tables in schema` | A pending migration creates a table, and this role cannot create in the schema | Nothing changed. The URL of the owner of the database |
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

### `20261223_device_application_inventory`, step by step

Before deploying the release that brings `PUT /device/applications` and
`GET /devices/:id/applications`. It is already applied to production: these were the steps
to review and follow.

What it does: creates two **empty** tables and their two foreign keys, in one transaction
of a few milliseconds. It changes no existing column, constraint, index or row. While that
transaction is open, PostgreSQL holds a `SHARE ROW EXCLUSIVE` lock on `devices` (to create
the foreign key towards it): **writes** to `devices` (presence timestamps, diagnostics, an
admin's edits) wait for it; reads, and the row locks the backend takes
(`SELECT ... FOR NO KEY UPDATE`), do not. If a transaction is writing to `devices` for more
than 5 s, the migration gives up with `55P03` and changes nothing.

1. **Back up.** In Neon, create a branch of the production branch at the current point in
   time, and write down its name and the time. (`pg_dump` of the database works too.)
   Nothing is deleted by this migration, but it is the point to go back to.
2. **Rehearse** (recommended) on another Neon branch of production: the same three
   commands with `--env-file` pointing to a file with that branch's owner URL; then start
   the running release and this one against it (both must answer `GET /health/ready`
   with `200`).
3. **Check** production:

   ```bash
   npm run db:migrate:production -- --check
   ```

   Read before going on:
   * `Target: production`, the expected database, `vs development: another server`;
   * `Tables touched:` with `devices` and `users` `(owned by this role)`, and
     `device_application_inventories` and `device_applications`
     `(not created yet: a migration creates it)`;
   * `20261223_device_application_inventory  pending`, with its SQL: two `CREATE TABLE`
     and two `ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY`, exactly as in the file;
   * `20261222_admin_deletion`: `applied` if it was already applied in production; if it
     says `pending`, both are applied, in order and each in its own transaction, and the
     token covers both (the release with `DELETE /devices/:id` needs it anyway).

   Stop, and change nothing, on `PARTIAL`, `does not own`, `cannot create tables` or any
   database that is not the expected one.
4. **Apply**, with the token `--check` printed:

   ```bash
   npm run db:migrate:production -- --execute --confirm <token>
   ```

   Expected: `Committed: 20261223_device_application_inventory.`, then the verification
   with `Pending (TypeORM):   0 statement(s)`, `device_application_inventories 0,
   device_applications 0` among the rows, `Result: every migration is applied and the
   schema is the one of this code.` and exit `0`. On `55P03`: nothing changed; `--check`
   and try again in a moment.
5. **Verify**, as many times as wanted (read only):

   ```bash
   npm run db:migrate:production -- --verify
   ```

   Exit `0`.
6. **Deploy** the release. Without the tables it would not become ready (`Not ready: the
   database schema lacks device_application_inventories.deviceId, ...`) and the
   deployment would return to the previous release.
7. **After deploying**, `GET /devices/:id/applications` of any device answers
   `NEVER_REPORTED` until its tablet, with a version of Asistencia remota that reports,
   logs in.

Going back:

* **The release.** The previous release works on the new schema: it does not know the
  two tables, and its readiness only looks for columns it lacks (validated in
  `test/device-application-inventory-migration.db-spec.ts`). Activate it as usual
  ([Rollback](../docs/GITHUB_ACTIONS_DEPLOYMENT.md#rollback)); the schema stays, and so do
  the inventories received, which show again when the new release comes back.
* **The schema**, only to remove the feature entirely and only once no running release
  uses it: `20261223_device_application_inventory.down.sql`, with the owner's URL
  (see [Writing a migration](#writing-a-migration)). It drops the two tables and with them
  the inventories received; tablets send theirs again when a release that uses them is
  back. Afterwards `--check` shows the migration as `pending` again.

### `20261228_device_alias`, step by step

**Before the merge**, not after: with `BACKEND_AUTO_DEPLOY` the merge deploys. The
command and the file come with the branch, so it runs from the branch. Nobody has applied
it to production: these are the steps.

What it does: `ALTER TABLE "devices" ADD "alias" text`. A nullable column without default:
PostgreSQL does not rewrite the table nor read its rows. It holds an `ACCESS EXCLUSIVE`
lock on `devices` for a few milliseconds, so reads and writes of that table wait for it.
If a transaction is using `devices`, the migration waits at most 5 s (and the requests
that arrive meanwhile wait behind it), gives up with `55P03` and changes nothing.

1. **Branch**, on the development computer, without `DATABASE_URL` or `PG*` in the
   terminal:

   ```bash
   git switch feature/backend-device-alias
   npm ci
   ```

2. **Back up.** In Neon, create a branch of the production branch at the current point in
   time; write down its name and the time.
3. **Check** (read only):

   ```bash
   npm run db:migrate:production -- --check
   ```

   Go on only with all of this:
   * `Target: production`, the expected database, `vs development: another server`;
   * `20261222_admin_deletion  applied` and
     `20261223_device_application_inventory  applied` (both were applied to production
     before this one; the command does not take it for granted, it looks);
   * `20261228_device_alias  pending`, `1 migration(s) to apply`, and as its SQL only the
     `lock_timeout` and the `ALTER TABLE` above;
   * `devices (owned by this role)`.

   Stop if an earlier one says `pending`, if any says `PARTIAL`, or if the database is not
   the expected one.
4. **Apply**, with the token `--check` printed:

   ```bash
   npm run db:migrate:production -- --execute --confirm <token>
   ```

   Expected: `Committed: 20261228_device_alias.`, `Pending (TypeORM):   0 statement(s)` and
   exit `0`. On `55P03` nothing changed: `--check` again and retry in a moment.
5. **Verify** (read only): `npm run db:migrate:production -- --verify`, exit `0`; and that
   production still works: `GET /health/ready` answers `200` and the console lists the
   devices. The running release does not know the column.
6. **Merge and deploy**, only now.
7. **After deploying**: `GET /health/ready` is `200`, and `GET /devices` carries
   `alias: null` in every device.

Going back:

* **The release.** Activate the previous one as usual. It works on the new schema, ignores
  the column and keeps the aliases, which show again when the new release returns.
* **The schema**, only to remove the feature for good and with no running release that uses
  it: `20261228_device_alias.down.sql`, with the owner's URL. It deletes the aliases; its
  header has the query to save them first.
* **If it was deployed without the migration**: the release does not become ready
  (`Not ready: the database schema lacks devices.alias`) and the deployment returns to the
  previous one, but until then (up to 90 s) every request that reads a device answers `500`
  and live assistances may be closed as `SYSTEM`. Apply the migration and deploy again.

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
   constraint it creates or removes, and every table it creates (`kind: 'table'`, with
   the table as `name` too) or drops.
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

With `20261223_device_application_inventory` (validated on PostgreSQL 18.7, the version of
production): both migrations pending, applied in order; only the inventory pending (the
admin deletion already applied), applying only its body; one of its tables created by
hand (`PARTIAL`, nothing touched); a role that owns the tables but cannot create in the
schema (stops before applying). `test/device-application-inventory-migration.db-spec.ts`
applies its `down` and `up` as psql would, on a schema with rows in every existing table:
`up` leaves exactly the schema of the entities and no row of the existing tables changes;
applied twice it fails on its first statement; with a transaction writing to `devices` it
waits 5 s, fails with `55P03` and changes nothing, and with a row of `devices` locked
`FOR NO KEY UPDATE` it applies; the previous release is ready on the new schema and the
new one is not ready on the previous schema.

With `20261228_device_alias` (PostgreSQL 18.7): the three pending, applied in order; only
the alias pending (production as it is now), applying only its body with the rows
unchanged. `test/device-alias-migration.db-spec.ts`: `down` and `up` leave exactly the
schema of the entities and the same rows, a second `up` fails with `42701`, and with a
transaction using `devices` it waits 5 s, fails with `55P03` and changes nothing. In a
lab with both releases compiled and in production mode: applied with the previous one
serving requests, none failed; the previous one works on the new schema and after a
rollback, keeping the aliases; the new one is not ready without the column.
