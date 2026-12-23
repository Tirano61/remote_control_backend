# Production database: first creation of the schema

Creating, **once**, the tables of the backend in an **empty** production database (the
Neon project of production). Before the first deployment of
[GITHUB_ACTIONS_DEPLOYMENT.md](GITHUB_ACTIONS_DEPLOYMENT.md), whose backend never changes
the schema.

```bash
npm run db:bootstrap:production -- --check                       # read only: checks, plan, token
npm run db:bootstrap:production -- --execute --confirm <token>   # creates the schema, then verifies it
npm run db:bootstrap:production -- --verify                      # read only: schema against the entities
```

It is **not** a migration tool: in a database that is not empty it does nothing. Later
changes of the schema are [migrations](GITHUB_ACTIONS_DEPLOYMENT.md#migrations).

Code: `src/database/schema-bootstrap/`, `scripts/bootstrap-production-schema.ts`. Tests:
`schema-bootstrap.spec.ts` (no database) and `test/schema-bootstrap.db-spec.ts`.

---

## Requirements

| | |
|---|---|
| Where | The development computer, with the repository and `npm ci`. Like `bootstrap:admin`, it needs the development tools: the VPS package has no `scripts/` and no `ts-node` |
| `.env.production` | In the root of the repository, with the `DATABASE_URL` of production. The role in it must own the database (in Neon, `<database>_owner`) |
| `.env` | The development one. Only to prove that production is another database |
| The terminal | Without `DATABASE_URL` or `PG*` variables (`PGHOST`, `PGPASSWORD`, `PGOPTIONS`...). With one, it stops |
| The database | Empty: nothing in `public` (tables, views, sequences, types or functions), no application table in another schema |
| Network | To both databases |

---

## Environment files

* Read **only** from the files, with the same parser as the backend, into memory.
  `process.env` is neither read for the connection nor modified, and the variables
  already in the process are never replaced.
* Only `DATABASE_URL` is used from each file.
* By default, the root of the repository (not the current folder). Others with
  `--env-file <path>` and `--dev-env-file <path>`. A symbolic link, a folder or a file
  over 64 KiB is refused. The path is printed; the content never is.
* `.env.production` is in `.gitignore`. It must not be copied into worktrees, CI or the
  VPS.

The production URL:

* `postgresql://` or `postgres://`, with the name of the database. Not `postgres`,
  `template0` or `template1`.
* Parameters: only `sslmode`, `channel_binding`, `sslrootcert`, `connect_timeout`. The
  others can change the server (`host`), the schema (`options`) or the certificate check
  (`uselibpqcompat`).
* The TLS rule of the production backend: outside this computer, encrypted and validating
  the certificate. Then, on the open connection, the socket has to be TLS with the
  certificate validated.
* Pooled (`-pooler`) or direct, both work: everything runs in explicit transactions, the
  lock is per transaction and settings are `SET LOCAL`, which is what PgBouncer in
  transaction mode supports.

`pg` prints a `SECURITY WARNING` about `sslmode=require`: today it already validates the
certificate (the command checks it). `sslmode=verify-full` says the same and removes the
warning.

---

## Separation from development

Production must not be the development database, whatever the file names say:

1. **Without connecting.** The same URL, or the same endpoint (pooled and direct are the
   same endpoint), port and database: it stops.
2. **According to the server.** It reads, from both databases, the system identifier
   (`pg_control_system()`), the OID of the database and the Neon branch
   (`neon.timeline_id`). The same database through any address (an alias, the pooler,
   another port) stops it; so does not being able to tell them apart. The development
   database is opened in a `READ ONLY` transaction for that query only.
3. **The token** contains the identity of production (see [Confirmation](#confirmation)).

What it prints about a database: its name, the Neon region and cell, the first 3 and last
4 characters of the endpoint, pooled or direct, and SHA-256 fingerprints (12 hex) of the
endpoint and of the server identifiers. Never the URL, the user, the password or the full
host: every line goes through a filter that hides them (also encoded, and in the errors
of the driver).

---

## Inspection: `--check`

Changes nothing. Every statement it sends is a `SELECT`, inside a `READ ONLY`
transaction, and a guard in the TypeORM logger refuses anything else **before** sending
it. Checked against the log of PostgreSQL (`log_statement = 'all'`).

In this order, and the first failure stops it:

1. Arguments, the terminal, the two files, the two URLs and the TLS rule.
2. The entities: `User`, `Device`, `DeviceCredential`, `DeviceEnrollment`,
   `SupportRequest`, `RemoteSession`, the ones the modules register. A test fails if one
   is added to the application and not here.
3. Development: its identity.
4. Production: the socket, the identity, the database the server reports, the schema
   (`current_schema()` has to be `public`), and the comparison with development.
5. The state: objects in `public`, application tables elsewhere, `uuid-ossp`, other
   connections, the bootstrap lock, event triggers.
6. The plan: what TypeORM would create, plus the extension. It is validated: only
   `CREATE TABLE`, `CREATE [UNIQUE] INDEX`, `ALTER TABLE ... ADD CONSTRAINT ... FOREIGN
   KEY` and `CREATE EXTENSION IF NOT EXISTS "uuid-ossp"`; exactly the six tables, each
   once; indexes and keys only on them; no parameters, no `;`, no `DROP`, `TRUNCATE`,
   `INSERT`, `UPDATE`, `DELETE`, `RENAME`, `GRANT`...
7. Prints the plan, every statement, and the command with the token.

| It stops with | When | Exit |
|---|---|---|
| `Stopped: ...` | An argument, a file, a URL, TLS, the connection, development is the same database or cannot be told apart | 1 |
| `BLOCKED: ...` | Another connection is in a transaction or running, a connection of another role (PostgreSQL does not show what it is doing), the lock is taken, the role cannot create in `public`, `uuid-ossp` is missing or in another schema, a read-only replica | 1 |
| `The schema already exists` / `The database is not empty` | Anything in `public` | 3 |

Idle connections do not stop it: the Neon pooler keeps some open.

---

## Validation on a disposable PostgreSQL

Before production, the same command against a throwaway local PostgreSQL. Never against
the development Neon.

```bash
DATABASE_URL=postgres://postgres@127.0.0.1:<port>/postgres npm run test:db -- schema-bootstrap
```

`test/schema-bootstrap.db-spec.ts` creates one database per case, owned by a role without
superuser (like the owner in Neon), with a password in every URL that must not appear in
any output. It runs the real command for: `--check`; confirmation missing, wrong or from
another database; development reached through another address; creation, indexes,
partial conditions, foreign keys and constraints that act; no rows; `--verify`;
repetition; the same schema as `synchronize`; the production backend ready and without
DDL; databases that are not empty left intact; the lock, open transactions, connections
of another role; changes inside the transaction; two at once; a real server error halfway;
TLS; the real process. After every case no connection of the command is left.

By hand, with any empty local database: the same three commands with
`--env-file <file with its DATABASE_URL>`.

---

## Confirmation

`--check` ends with:

```text
npm run db:bootstrap:production -- --execute --confirm neondb-943b66631440
```

The token is `<database>-<12 hex>`: SHA-256 of the fingerprint of the endpoint, the name,
OID, system identifier and Neon branch of the database, the schema, and **every statement
of the plan**. With another database, or a different plan, it does not match and nothing
is applied. It is the confirmation: read the plan before using it.

`--execute` without `--confirm` stops before reading any file.

---

## Creation: `--execute --confirm <token>`

1. **Repeats every check** of `--check` and computes the token again. If something
   changed, it stops.
2. **One transaction**, with `lock_timeout` 10 s, `statement_timeout` 120 s and
   `idle_in_transaction_session_timeout` 60 s:
   * `pg_try_advisory_xact_lock(1380143938, 1)`. Taken: another process is doing it, stop;
   * inspects again, under the lock: still empty, nobody working;
   * runs **exactly** the statements of the plan; the guard refuses any other;
   * checks that the six tables exist, and `COMMIT`.
3. **Any error: `ROLLBACK`.** Nothing is left, not even the extension. If the process is
   killed or the network drops, PostgreSQL rolls it back.
4. **Verification**, as `--verify`.

It never uses `dropSchema`, `DROP`, `TRUNCATE`, data from development, seeds or default
users. The connection is closed also after an error.

Then: the first administrator, with `npm run bootstrap:admin:production`, which takes the
connection from `.env.production` in the same way:
[PRODUCTION_ENVIRONMENT.md](PRODUCTION_ENVIRONMENT.md#the-first-administrator). Not
`npm run bootstrap:admin`, the development one, which loads `.env`.

---

## Verification: `--verify`

Read only. The catalog against the entities, and the diff of TypeORM:

| | |
|---|---|
| Tables | The six, and no other |
| Columns | All, none extra; nullability; `uuid_generate_v4()` as default of the `uuid` keys |
| Primary keys | One per table |
| Indexes | By name; unique or not; the **condition** of the partial ones (`synchronize` does not compare it) |
| Unique and check constraints | By name |
| Foreign keys | By name, referenced table and `ON DELETE` |
| Enum types | None: statuses are `text` columns |
| `uuid-ossp` | Installed |
| Rows | 0 in every table: no users, devices, requests or sessions |
| TypeORM | 0 statements pending |

Exit 0 when everything matches, 4 when not. It is meant for right after the creation:
once the backend is in use, the rows are not 0.

---

## The plan

The one `--check` printed for production on 2026-12-17, identical to the one of a local
PostgreSQL 17.12 and 18.7. 25 statements:

| | |
|---|---|
| Extension | `uuid-ossp` |
| Tables | `users`, `devices`, `device_credentials`, `device_enrollments`, `support_requests`, `remote_sessions`, with their primary keys, `UQ` on `users.email` and `devices.publicId`, `CHECK` of `diagnosticsBatteryLevel` |
| Indexes | 11: 5 unique (`IDX_device_credentials_active`, `IDX_support_requests_device_active`, `IDX_remote_sessions_device_active`, `IDX_remote_sessions_technician_active`, `IDX_remote_sessions_support_request`), 5 partial, 3 of history |
| Foreign keys | 7: to `devices` `ON DELETE CASCADE` (credentials, enrollments, requests, sessions), `remote_sessions` to `support_requests` `CASCADE`, to `users` `SET NULL` from requests and `RESTRICT` from sessions |

**Since 2026-12-22** (administrative deletion of users and devices) the plan for an empty
database has 26 statements: `deletedAt` in `users` and `devices`, a `CHECK` on each
(`CHK_users_deleted_inactive`, `CHK_devices_deleted_inactive`), and the email unique only
among accounts that are not deleted (`IDX_users_email_live`, unique and partial, instead
of the `UQ` on `users.email`): 12 indexes, 6 unique and 6 partial. The production
database created on 2026-12-17 does not get it from this command: it needs
[migrations/20261222_admin_deletion.up.sql](../migrations/20261222_admin_deletion.up.sql).

---

## Risks

| | |
|---|---|
| The plan is what `synchronize` would do, not a written migration | It is printed and validated, and it was compared with `synchronize`: the same catalog. TypeORM does not compare the condition of a partial index; `--verify` does |
| `uuid-ossp` | The command installs it. The production backend never does (`installExtensions: false`) |
| Dates | `timestamp without time zone`, as in development. The VPS runs with `TZ=UTC` |
| Owner | The tables belong to the role in `DATABASE_URL`. A future role for the backend without permission to change tables needs its own grants |
| Event triggers | They run on every `CREATE`. Reported, not blocking: review them if there are any |
| Development | `--check` opens one read-only connection to the development database |
| The compiled code | `dist/database/schema-bootstrap/` goes into the package of the VPS. Nothing imports it and it has no entry point |

---

## Recovery

| Situation | What to do |
|---|---|
| `--check` or `--execute` stopped | Nothing changed. Fix the cause and run `--check` again |
| `--execute` failed halfway (`Not committed: ...`) | The transaction was rolled back: the database is as it was. `--check` again |
| The connection dropped during `COMMIT` itself, or the output was lost | `--check`: exit 0 means nothing was created; exit 3 with `The schema already exists`, run `--verify` |
| `--verify` ends with exit 4 right after the creation | Nothing undoes it automatically, and this command never drops anything. With no data in it, recreate the database (or restore the Neon branch to before the creation) from the Neon console, find the cause, and start again |

---

## Bootstrap and migrations

| | Bootstrap | Migration |
|---|---|---|
| When | Once, on an empty database | Every later change of the schema |
| What | The whole schema of the entities | The difference, reviewed |
| How | This command | [GITHUB_ACTIONS_DEPLOYMENT.md](GITHUB_ACTIONS_DEPLOYMENT.md#migrations): `schema:diff`, review, rehearse on a Neon branch, back up, then `npm run db:migrate:production` ([migrations/README.md](../migrations/README.md#applying-them-to-production)) |

Once the schema exists, `--check` and `--execute` end with exit 3. The bootstrap does not
replace migrations.

A database created by this command already has every migration of its code:
`npm run db:migrate:production -- --check` reports them `applied`. `--verify` here counts
the rows as a problem (a new schema starts empty); once the database is in use,
`npm run db:migrate:production -- --verify` is the one that compares it with the entities.

---

## No synchronization afterwards

* With `NODE_ENV=production`, `synchronize` and `installExtensions` are `false`, and
  `DATABASE_SYNCHRONIZE=true` stops the backend (`src/config/database.config.ts`).
* systemd sets `NODE_ENV=production` in the start line itself.
* The workflow, `rc-backend-deploy`, the rollback and the package do not run the bootstrap,
  `schema:diff` or any synchronization: `schema-bootstrap.spec.ts` checks it.
* Nothing in `src/` imports the bootstrap, so starting NestJS never runs it (also
  checked).
* `npm run start:prod` is `node dist/main`: `synchronize` depends on `NODE_ENV`. On the
  development computer, without it, it would synchronize the database of `.env`, never the
  one of `.env.production`, which nothing else reads. Never put the production URL in
  `.env`.

---

## What was validated

2026-12-17, branch `feature/backend-production-schema-bootstrap`.

* Disposable PostgreSQL 17.12 (the one of CI) and 18.7 (the one of production), on
  Windows: `test/schema-bootstrap.db-spec.ts` 25/25 on each, and the whole `test:db`.
* `--check` against production, twice: exit 0, empty database, development on another
  server, TLS 1.3 with the certificate validated, 0 other connections, the same token, no
  secret in the output.
* Nine mutations of the protections (lock, checks under the lock, other connections,
  filter of secrets, token, transaction, server identity, emptiness, separation without
  connecting): each one makes its tests fail.

**The creation in production was not run.** It waits for the owner's approval.
