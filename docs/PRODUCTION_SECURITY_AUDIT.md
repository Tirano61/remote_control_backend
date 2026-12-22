# Security audit before the first public deployment

2026-12-16, on `main` at `940c6f0`. Branch `feature/backend-production-security`.

Nothing was run on the VPS, on GitHub or against Neon. Every result comes from a
throwaway PostgreSQL and a throwaway Ubuntu 24.04.

**Result.** No known vulnerability is left in what is deployed, and every finding in the
code is fixed. What was left as it is, on purpose, is in
[Accepted risks](#accepted-risks). Before opening the server there are
[four things only the owner can do](#before-opening-the-server).

* What was wrong and is fixed: [Findings](#findings).
* What is left, and why: [Accepted risks](#accepted-risks).

---

## Findings

| | Severity | What could happen | Now |
|---|---|---|---|
| 1 | **High** | One anonymous `POST /auth/login` with a 60 KB password stopped the whole backend for 3 s, tablets included; with the 100 KB the server accepts, 9 s. `npm audit` does not see it: it was our regular expression | 17 ms |
| 2 | **High** | 27 known vulnerabilities in the production dependencies, several exploitable from the Internet without a token | [0](#dependencies) |
| 3 | Medium | Unlimited attempts on the three public endpoints that check a secret | [Limits](#attempt-and-message-limits) |
| 4 | Medium | The root namespace of Socket.IO accepted anybody, and any connection could hold 1 MB before authenticating: a few hundred exhaust the memory of the service | Refused; 128 KB |
| 5 | Medium | Production started with development CORS origins, with the secrets published in `.env.template`, or with PostgreSQL unencrypted | [Does not start](#production-configuration) |
| 6 | Medium | Resetting a stolen administrator password did not expel whoever was already in: they could renew their token forever | Previous tokens stop working |
| 7 | Medium | One tablet could take the whole PostgreSQL pool with signaling messages (three queries each) | [Limits](#attempt-and-message-limits) |
| 8 | Medium | `.env.template` proposed an administrator with a known email and password | Empty |
| 9 | Low | A query rejected by PostgreSQL left emails and password hashes in the log | Only code, table, constraint and trace |
| 10 | Low | The time of a login told which emails exist (40 ms against 1) | Same time |
| 11 | Low | `GET /auth/check-status` could leave the token in the browser's disk cache | `no-store` |
| 12 | Low | `"@nestjs/mapped-types": "*"` would have installed an incompatible major version | Bounded |
| 13 | Low | `POST /device/diagnostics` without a body answered `500` | `400`, as documented |
| 14 | Info | `X-Powered-By`, and the Socket.IO client served to anybody | Removed |

What was already right: registration, roles, ownership of sessions, revocation, the
separation between users and devices, the schema in production and the deployment key.

---

## Dependencies

| | Before | After |
|---|---|---|
| `npm audit --omit=dev` | 27: 3 critical, 16 high, 7 moderate, 1 low | **0** |
| `npm audit` | 80: 6 critical, 26 high, 42 moderate, 6 low | 29: 2 high, 27 moderate |

### Which ones mattered

| Package | Before → after | Reachable here |
|---|---|---|
| `ws`, `engine.io`, `socket.io-parser`, `socket.io-adapter` | 8.17.1 → 8.23.1, 6.6.4 → 6.6.13, 4.2.4 → 4.2.7, 2.5.5 → 2.5.9 | **Yes, without a token**: memory exhaustion and crashes through `/socket.io` |
| `body-parser`, `qs` | 2.2.0 → 2.4.0, 6.14.0 → 6.17.1 | **Yes, without a token**: the body of any request |
| `validator` | 13.15.15 → 13.15.35 | Partly: length checks. `isURL` is not used |
| `proxy-addr` | 2.0.7 → 2.0.8 | Not before. It would be now: the limits trust the proxy |
| `multer`, `file-type`, `path-to-regexp` | 2.0.1 → 2.5.0, 21.0.0 → 21.3.4, 8.2.0 → 8.4.2 | No: no file uploads, and the route patterns are ours |
| `jws`, `lodash`, `uuid`, `semver`, `sha.js` | 3.2.2 → 4.0.1, 4.17.21 → 4.18.1, 11.1.0 → 11.1.1, 7.7.2 → 7.8.6, 2.4.11 → 2.4.12 | No: the vulnerable functions are not called with client data |
| `typeorm` | 0.3.25 → 0.3.31 | No: MySQL, or development commands |
| `cross-spawn`, `diff`, `fflate`, `glob`, `minimatch`, `brace-expansion` | updated or gone | No: tools, or code that never runs |

### What changed

* Everything stays in the same major version: NestJS 11.1.3 → 11.2.12, `pg` 8.16.3 →
  8.23.1, `socket.io` 4.8.1 → 4.8.3 (the one NestJS fixes).
* No version published less than a week before. NestJS 11.2.14 and `ws` 8.23.3 came out
  on the day of the audit and were left out.
* `openai` and `pgvector` removed, and `@swc/cli` and `@swc/core` in development: nothing
  used them.
* **One override.** TypeORM 0.3 depends on `glob` 10, which has no fix. The application
  never calls it (entities are passed as classes); `npm run schema:diff` does, and was
  run with the replacement. Remove it when moving to TypeORM 1.
* The only code the updates required was a type in `device-auth.module.ts`.

### What is left

29 advisories, **only in development tools**: `jest`, `@nestjs/cli` and
`typescript-eslint` (`glob`, `minimatch`), and `socket.io-client`, used by the tests
(`ws`). None is in the package that is deployed, and none receives data from a client.
Fixing them means a major version of Jest or of the NestJS CLI, or a version of
`engine.io-client` that was five days old.

---

## User registration

`POST /auth/register` was **already closed**: it needs an `admin` token. Anonymous,
`401`; a technician, `403`; a tablet, `401`. Who can call it has not changed.

* **No token.** The answer carried a JWT of the created account: the administrator held a
  credential of somebody else, and what was done with it looked like done by that person.
  Since Prompt 50 a user token only comes out of `POST /auth/login` and
  `GET /auth/check-status`, always for its owner. Neither application used it.
* **A repeated email** is `400` with `code: USER_EMAIL_TAKEN` (Prompt 50). It only tells
  an `admin`, who can list the accounts anyway.
* **Roles.** No endpoint changes the roles of an account, and they are read from
  PostgreSQL in every request: writing them in a token does nothing.
* **The first administrator** is created from the console with `npm run bootstrap:admin`,
  and only if there is none. There is no default account and no public moment during the
  deployment. Steps:
  [GITHUB_ACTIONS_DEPLOYMENT.md](GITHUB_ACTIONS_DEPLOYMENT.md#5-the-first-deployment).

---

## Authentication and authorization

37 routes (34 when this audit was written; Prompts 50 to 52 added the administration ones). **Five are public on purpose**: the two logins, the activation of a tablet and
the two health checks. The rest answer `401` without a token, or with one that is
expired, unsigned, or signed with another secret.

`test/security.db-spec.ts` does not list the routes: it reads them from the server. A new
one without `@Auth()` or `@DeviceAuth()` makes it fail.

| | |
|---|---|
| Users and devices | No route accepts both tokens, and neither opens the namespace of the other |
| Administration | Only `admin` creates, edits, disables, enrolls and deletes devices, and creates, lists, deactivates and deletes users. A technician gets `403` |
| An account without the technician role | Only `GET /auth/check-status` |
| Somebody else's session | `404` to read, activate, close or ask for ICE/TURN. Also for an `admin` |
| Somebody else's request, from a tablet | `404` |
| History | A technician sees only their own; asking for another's is `403` |
| `:id` | Always a validated UUID |
| SQL | All parameters are bound. No client text reaches a query or an `ORDER BY` |
| Revocation | Deactivated or deleted technicians and re-enrolled, deactivated or deleted tablets lose REST, sockets, the live session and new TURN credentials at once. Covered by the existing suites and `test/admin-deletion.db-spec.ts` |

---

### Administration (Prompt 50)

| Operation | Before | Now |
|---|---|---|
| `POST /devices`, `PATCH /devices/:id`, `POST /devices/:id/enrollment` | admin, tecnico | **admin** |
| `GET /auth/users` | did not exist | **admin** |
| `POST /auth/register`, `PATCH /auth/users/:id` | admin | admin |
| `GET /devices`, `GET /devices/:id`, support requests, sessions, history, signaling | admin, tecnico | admin, tecnico |

* The console of WEB Prompt 39 hid the administration from technicians, but the backend
  obeyed them. Hiding is navigation; this is the permission.
* `test/security.db-spec.ts` reads the routes from the server and compares the ones a
  technician is refused with a written list. A new administrative route that forgets
  `@Auth(ValidRoles.admin)`, or one that takes something away from technicians, makes it
  fail.
* **Activation codes.** One issued before disabling a device worked again when it was
  enabled within its 30 minutes. Disabling now invalidates it for good, in the same
  transaction that revokes the device. The code is generated with the row of the device
  locked, like the activation and the deactivation: without that, a code generated *while*
  the device was being disabled survived, and two generated at once were both valid.
* **The list of users** reads five columns. The hash and `tokenVersion` do not leave
  PostgreSQL.

### Password changes by an administrator (Prompt 51)

`PATCH /auth/users/:id/password`, admin only: a new password (10–50 characters) for any
account, the admin's own and inactive ones included.
[ENDPOINTS.md](ENDPOINTS.md#patch-authusersidpassword).

* **The admin token is enough.** The body carries only `newPassword`; neither the
  account's previous password nor the admin's own is asked for, and sending
  `adminPassword` is a `400` like any unknown property. See the accepted risks.
* **It is a revocation.** In one transaction the hash is replaced, the token generation
  advanced and the live sessions of the account closed with `SYSTEM`; after the commit,
  the same barrier as a deactivation closes its sockets and refuses handshakes and
  signaling in flight. Whoever was using the old password loses REST, sockets and the
  assistance before the `204`.
* **Races.** The two account rows are locked in id order, like a deactivation, and the
  admin is checked again with its row locked: an admin deactivated, demoted or signed out
  in the middle cannot finish. A login or a `check-status` that read the account before
  the commit returns a token that is already invalid.
* **Same hash as everywhere.** `hashPassword` (bcrypt, cost 10): what the login checks.
* **Nothing in the logs.** Who, on whom and when (ids and the logger's time), for every
  change. Never the body, a password, a hash, an email or a token:
  `test/user-password-administration.db-spec.ts` records everything the backend logs
  while it runs and searches it for them.
* **Attempts.** Those of `POST /auth/login`, per address, counted only for authenticated
  admins.
* **No schema change.** It uses the `password` and `tokenVersion` columns that already
  existed.

### Deleting users and devices (Prompt 52)

`DELETE /auth/users/:id` and `DELETE /devices/:id`, admin only, `204`.
[ENDPOINTS.md](ENDPOINTS.md#delete-authusersid),
[ENDPOINTS.md](ENDPOINTS.md#delete-devicesid).

* **Logical deletion.** `deletedAt` in `users` and `devices`; no row is removed, so the
  history (sessions, support requests) keeps its technician and its device. For the API a
  deleted row does not exist: not listed, `404` with a code everywhere else, never
  reactivated, enabled or enrolled again. `@DeleteDateColumn` was rejected on purpose:
  TypeORM would also filter the joins of the history and drop its rows.
* **Fail closed by construction.** A PostgreSQL `CHECK` makes every deleted row inactive,
  so every existing `isActive` check (logins, both JWT strategies, both handshakes,
  signaling re-validation, session creation, ICE/TURN) refuses a deleted identity without
  knowing about `deletedAt`. On top of that: the token generation of a deleted account
  advances and its stored password becomes a value no password matches; the credential and
  the pending codes of a deleted device are revoked. Nothing the identity held
  authenticates again, even if some future code forgot to filter `deletedAt`.
* **Revocation.** The same barrier as deactivations, after the commit: sockets closed,
  handshakes and signaling in flight refused.
* **Assistances.** A device with a session `CONNECTING` or `ACTIVE` is not deleted
  (`409 DEVICE_ACTIVE_ASSISTANCE`). A deleted technician's live session is closed with
  `SYSTEM`, like a deactivation. Open support requests of what is deleted become
  `CANCELLED`; history is never deleted silently.
* **Races, without deadlocks.** Deletions and deactivations of users take one advisory
  lock (`RCAS`) before any row, so the count of remaining active administrators cannot go
  stale; self-deletion is refused and the caller is re-checked with its row locked, so the
  last active admin cannot disappear (`LAST_ACTIVE_ADMIN` and `LAST_USER` are checked too,
  as a defence). A device deletion locks the device row and then its support requests with
  `NOWAIT`: session creation locks them in the opposite order, and waiting would have
  formed a cycle. A tablet opening a request now locks its device row (`FOR SHARE`), so no
  `WAITING` request of a deleted (or deactivated) device can appear after the commit. Each
  race is reproduced deterministically in `test/admin-deletion.db-spec.ts`.
* **Email.** Unique only among accounts that are not deleted (partial index), so a deleted
  email can be registered again. Login and `reset:admin-password` look only at accounts
  that are not deleted; `bootstrap:admin` does not count deleted administrators.
* **Logs.** Who deleted what, with ids: account or device, admin, closed sessions,
  cancelled requests. Never an email, a name, a password, a hash, a secret, a code or a
  token (checked by recording what the backend logs while the suite runs).
* **Schema change.** `migrations/20261222_admin_deletion.up.sql`, reversible with
  `down.sql` while nothing is deleted. Not applied to Neon: it waits for the owner, before
  the release that needs it (the release is not ready without it).
* **Tests.** 16 removals of protections, each detected by a test.

---

## Socket.IO

* Nobody is in any namespace without a valid token. Only `auth.token` is read.
* The server chooses the rooms. A client that knows the UUID of another session, or the
  internal name of a room, gets `UNAUTHORIZED`, `NOT_JOINED` or `INVALID_PAYLOAD`, and
  nothing reaches the real participants.
* Every `remote-session:join` and `webrtc:*` checks PostgreSQL again: closing a session or
  revoking an identity cuts it immediately.
* A message nested until the stack overflows is answered with an error; the process goes
  on.

---

## Attempt and message limits

| | In a row | Then | Counted by |
|---|---|---|---|
| `POST /auth/login` | 10 | 10 per minute | source address |
| `PATCH /auth/users/:id/password` | 10 | 10 per minute | source address, authenticated admins only |
| `POST /device-enrollment/activate` | 10 | 10 per minute | source address, plus 5 failures per code |
| `POST /device-auth/login` | 60 | 60 per minute | source address |
| Signaling | 300 | 20 per second | device or technician |
| `POST /device/diagnostics`, ice-config | 10, 20 | already existed | device or technician |
| Nginx, any route | 200 | 20 per second, 200 connections | source address |

* A negotiation takes a few dozen messages. With the Socket.IO library of the clients,
  120 ICE candidates from each end at once were all delivered.
* The address comes from `X-Forwarded-For` only when the connection arrives through
  loopback, that is, from Nginx, which overwrites whatever the client sent.

---

## Production configuration

With `NODE_ENV=production` the backend **does not start**, and says which variable
without printing its value, when:

* `CORS_ORIGINS` is empty, or has something other than `https://` origins;
* `JWT_SECRET_KEY` or `DEVICE_JWT_SECRET` is missing or has fewer than 32 characters, or
  both are the same;
* PostgreSQL is in another machine and the connection is not encrypted, or the
  certificate is not validated;
* `DATABASE_SYNCHRONIZE=true`.

Without `LISTEN_ADDRESS` it only listens on loopback. `DEVICE_JWT_EXPIRES_IN` needs a unit
in any environment. Development works as before.

There is no Swagger. Error responses carry no trace, query or configuration.

---

## PostgreSQL and Neon

Neon was not touched or read.

* In production the backend runs no DDL: checked in the log of PostgreSQL through every
  deployment and rollback of the lab. There are no migrations at start.
* GitHub Actions has no credential of Neon; its PostgreSQL is born and dies with each run.
  The tests refuse an address that is not local.
* Closing a session, revoking and re-enrolling happen in one transaction, under the same
  locks.
* Use `sslmode=verify-full`. `require` does the same today, but stops validating the
  certificate in the next major version of `pg`.

---

## Contracts

Compatible: both applications already treat an unknown code as a refusal.

| | |
|---|---|
| [ENDPOINTS.md](ENDPOINTS.md#public-endpoints-and-attempts) | `429 AUTH_RATE_LIMITED` in the three public endpoints. `no-store` in `check-status` |
| [REALTIME.md](REALTIME.md#signaling-error-codes) | `RATE_LIMITED` in the signaling ACK. `maxPayload` 131072. Root namespace closed |

The console shows a generic server error on a `429` at login. Saying "too many attempts,
wait N seconds" would be an improvement of `remote_control_web`.

---

## Before opening the server

These are not in the code.

1. **Separate the databases.** Today development and production share the one in Neon. A
   development backend changes its schema and closes the assistances of production.
2. **Review the administrators in the production database.** The password that
   `.env.template` proposed is in the Git history. If an account was ever created with it,
   or with any development password, change it with `npm run reset:admin-password` and
   deactivate the test accounts.
3. **New secrets** for production, generated on the server. Not the development ones.
4. **HTTPS.** Domain, certificate and the Nginx example with its limits. Port 3000 is never
   opened, and the applications never use `http://`.

---

## Accepted risks

| Risk | Why it is accepted, and what would change it |
|---|---|
| Guessing a password from many addresses at once | The limit is per address. Blocking the account would let anybody lock out an administrator. Long passwords are the defence: the minimum is 6 characters (10 for a password set by an administrator since Prompt 51), and raising it to 12 for new accounts is recommended |
| An admin token alone sets the password of any account, other administrators included | Decided in Prompt 51: the admin's own password is not asked for again. Whoever holds an admin token can already create accounts, administrators included, and deactivate others. A stolen token used this way locks the owners out (their sessions end at once, which they notice), it is logged with the ids, and 10 changes in a row and then 10 per minute per address are allowed. Access comes back with another administrator or `npm run reset:admin-password` |
| A technician cannot change their own password | There is no self-service operation. An administrator sets a new one (`PATCH /auth/users/:id/password`), which also signs out whoever was using the old one |
| A user token renews without limit | It ends by deactivating the account or by an administrator setting a new password (`PATCH /auth/users/:id/password`, or the console reset). A maximum session age would be a change of contract |
| Any technician sees every tablet and every request | It is the design: one team, all trusted. It would change with customers or groups. Managing and re-enrolling tablets is for administrators only since Prompt 50 |
| Nothing records who created, edited or disabled a device or created an account | Only the deactivation and deletion of users, the deletion of devices and password changes are logged, with ids. An audit needs its own table |
| A deleted account keeps its email and name in the database | It is what keeps the history readable. Nothing returns them except the name in the history. Erasing personal data on request would be another operation (anonymising the row), not a deletion |
| Rolling back to a release older than Prompt 52 after deleting something | That release does not know `deletedAt`: it would list deleted accounts and devices again, as inactive, and an admin could enable them. A deleted account still has no usable password and a deleted device no credential, so enabling one is not enough to get in: a new password or a new enrollment is needed too. `down.sql` refuses to run once something is deleted |
| No realtime "deleted" event | Consoles learn it from REST (a `404` with a code, or the next list). A connected tablet or technician is disconnected; others only see presence and queue changes |
| An idle console keeps its socket after its token expires | It only receives notices of the queue and of presence. Any message it sends is checked again |
| An issued TURN credential works until it expires | Limitation of coturn. [COTURN_SECURITY.md](COTURN_SECURITY.md) |
| Limits and revocation live in memory | There is one instance. With two, they have to be shared first |
| `GET /devices` and `GET /support-requests` are not paginated | Only for technicians. With thousands of rows they need it |
| A connection that never joins a namespace lasts 45 s | Lowering it would cut tablets while Neon wakes up. Nginx limits them per address |

---

## Recommendations

* Run `npm audit --omit=dev` every month, and before each deployment.
* `Strict-Transport-Security` in Nginx, once the domain is final.
* Alert on repeated `429` and `401` in the log of Nginx.
* Give the role in `DATABASE_URL` no permission to change tables.

---

## What was verified

| | |
|---|---|
| Unit tests | 1120 (69 new), on Windows and Linux |
| PostgreSQL tests | 229 (21 new), on Windows and Linux |
| Do they detect it? | Each of 20 protections was removed; a test failed every time |
| Lint, build | No errors or warnings |
| The `verify` job of GitHub Actions | Its steps, in order, on Ubuntu 24.04 and Node 24.24 with the same PostgreSQL image |
| `infra/backend/lab/lab.sh` | 109 checks, 0 failures: the 107 of the deployment and 2 new ones, that the login limit works through Nginx and that forging `X-Forwarded-For` does not avoid it |
| Nginx example | 150 tablets of one address connecting at once, all served; of 600 requests at once, 396 refused |
| Real clients | A whole assistance with `socket_io_client` 3.1.6, the library of both applications, against the backend in production mode |

**Not verified**: the applications themselves, GitHub Actions, the VPS, Neon, the real
domain and certificate, and load. The first deployment is that test.
