# remote_control_backend — REST contract

These files document the current public contract of remote_control_backend.

If implementation and documentation ever disagree, the implementation must be
reviewed and the documentation updated in the same backend change.

Consumers of this contract:

```text
remote_control_device   Flutter app running on the Android tablet
remote_control_web      Flutter Web app used by technicians
```

The realtime (Socket.IO) contract lives in [REALTIME.md](REALTIME.md). The
configuration of STUN/TURN servers and the temporary TURN credentials are
explained in [ICE_TURN_CONFIGURATION.md](ICE_TURN_CONFIGURATION.md).

---

## Conventions

### Base URL

The application registers **no global prefix**. Routes are mounted directly at
the root of the HTTP server:

```text
http://<host>:<port>/auth/login
```

The port comes from `PORT` and defaults to `3000`. The address comes from
`LISTEN_ADDRESS` and defaults to `0.0.0.0`, or to `127.0.0.1` with
`NODE_ENV=production`, behind a reverse proxy that serves HTTPS:
[GITHUB_ACTIONS_DEPLOYMENT.md](GITHUB_ACTIONS_DEPLOYMENT.md).

### Content type

All request bodies and all responses are `application/json`.

### Authentication headers

Three authentication modes exist. They are never interchangeable.

```text
Public       No header.
User JWT     Authorization: Bearer <user token>
Device JWT   Authorization: Bearer <device token>
```

User tokens and Device tokens are signed with **different secrets**
(`JWT_SECRET_KEY` and `DEVICE_JWT_SECRET`) and a Device JWT additionally carries
`tokenType: "device"`. A user token presented to a device-protected route fails,
and the other way around.

Token lifetimes:

```text
User JWT     2h    (fixed in code)
Device JWT   24h   (DEVICE_JWT_EXPIRES_IN, default 24h)
```

A User JWT also stops being valid before it expires when an `admin` deactivates
or reactivates the account (`PATCH /auth/users/:id`): every token issued before
that change is rejected with `401` from then on, **even after the account is
active again**. The user has to log in again. Clients do not need to read
anything from the token for this; they only see `401`. The same happens when an
`admin` sets a new password for the account (`PATCH /auth/users/:id/password`,
the admin's own account included), to an administrator whose password is
reset from the console (`npm run reset:admin-password`), and to an account an
`admin` deletes (`DELETE /auth/users/:id`), for good.

### Roles

Roles are the `ValidRoles` enum:

```text
admin
tecnico
sales
user
```

Only `admin` and `tecnico` are referenced by any endpoint today. `sales` and
`user` exist in the enum but no route requires them; `user` is the default role
of an account created without an explicit `roles` array.

Accounts are created only by an `admin` through `POST /auth/register`. There is
no public self-registration, and no endpoint changes the roles of an account
that already exists. An `admin` can deactivate and reactivate an account through
`PATCH /auth/users/:id`; deactivating it revokes its access immediately. An
`admin` can also set a new password for any account through
`PATCH /auth/users/:id/password`, which revokes everything the account obtained
with the previous one, and delete an account other than their own through
`DELETE /auth/users/:id`.

A route documented as `User JWT — roles: admin, tecnico` accepts a token whose
user holds **at least one** of those roles. One documented as `role: admin` refuses a
`tecnico` with `403`, before looking at the body or at whether the resource exists.

| User JWT | `admin` | `tecnico` | `sales`, `user` |
|---|---|---|---|
| `GET /auth/check-status` | yes | yes | yes |
| `POST /auth/register`, `GET /auth/users`, `PATCH /auth/users/:id`, `PATCH /auth/users/:id/password`, `DELETE /auth/users/:id` | yes | 403 | 403 |
| `POST /devices`, `PATCH /devices/:id`, `POST /devices/:id/enrollment`, `DELETE /devices/:id` | yes | 403 | 403 |
| `GET /devices`, `GET /devices/:id`, `GET /devices/:id/applications` | yes | yes | 403 |
| Support requests, remote sessions, history, ice-config (Web) | yes | yes | 403 |

A Device JWT gets `401` in all of them.

**Changed in Backend Prompt 50.** Creating, editing (enabling and disabling included)
and enrolling devices used to accept `tecnico`; now they are `admin` only. Nothing
else changed for a `tecnico`: they read every device and assist exactly as before. A
client that offered those operations to technicians has to stop offering them, and
treat the `403` as what it is: the session is still valid.

Holding `admin` does **not** bypass ownership rules. Where an endpoint is
ownership-scoped (remote sessions, for example), an `admin` still has to be the
technician the row belongs to.

The one exception is a read: `GET /remote-sessions/history` lets an `admin` list
the sessions of every technician. It changes nothing else — an `admin` still
cannot read one session by id, activate it or close it unless they are its
technician. See [GET /remote-sessions/history](#get-remote-sessionshistory).

### Validation

A global `ValidationPipe` runs with `whitelist: true` and
`forbidNonWhitelisted: true`. Consequences for the Flutter clients:

* any property that is not part of the DTO makes the whole request fail with
  `400`, it is not silently dropped;
* every `:id` path parameter documented as a UUID is parsed with
  `ParseUUIDPipe`, so a non-UUID value returns `400` before the handler runs;
* the same applies to query strings: an undocumented query parameter makes a
  request with a query DTO (`GET /support-requests`,
  `GET /remote-sessions/history`, `GET /auth/users`) fail with `400`.
  `GET /devices` has none: it reads `search` and ignores any other parameter.

### Common errors

```text
400 — Request body/params failed validation, or a malformed UUID was sent.
401 — Missing, malformed, expired or rejected token; or invalid credentials.
403 — Authenticated, but the user does not hold one of the required roles.
404 — The resource does not exist, or it exists but does not belong to the
      caller. Both cases answer the same on purpose: knowing a valid UUID
      must not confirm that somebody else's resource exists.
409 — The resource exists and belongs to the caller, but its current state
      does not allow the requested transition.
429 — Rate limit reached. With a code in the endpoints that document one: the
      three public ones that check a secret, PATCH /auth/users/:id/password,
      POST /device/diagnostics, PUT /device/applications, PUT /device/alias
      and the two ice-config endpoints. Without a code it comes from the reverse proxy,
      which has its own limits: treat it as a transient failure of any request.
500 — Unexpected server error.
503 — Only GET /health/ready: this instance cannot serve requests yet.
```

Clients must branch on the **HTTP status code**, not on the `message` string.
Message texts are not part of this contract and may change.

Error bodies are the NestJS default (`statusCode`, `message`, and for 4xx
`error`). Their shape is **not** part of this contract, with one exception: an
endpoint may document a stable application error code in a `code` field. Where
it does, that `code` is part of the contract and clients may branch on it.

### Application error codes

```text
code                         status  endpoint
AUTH_RATE_LIMITED            429     POST /auth/login
                                     POST /device-auth/login
                                     POST /device-enrollment/activate
                                     PATCH /auth/users/:id/password
DEVICE_CREDENTIAL_REJECTED   401     POST /device-auth/login
USER_EMAIL_TAKEN             400     POST /auth/register
USER_NOT_FOUND               404     PATCH /auth/users/:id
                                     PATCH /auth/users/:id/password
                                     DELETE /auth/users/:id
USER_SELF_DEACTIVATION       409     PATCH /auth/users/:id
USER_SELF_DELETION           409     DELETE /auth/users/:id
LAST_ACTIVE_ADMIN            409     DELETE /auth/users/:id
                                     PATCH /auth/users/:id
LAST_USER                    409     DELETE /auth/users/:id
USER_REVOCATION_INCOMPLETE   500     PATCH /auth/users/:id
                                     PATCH /auth/users/:id/password
                                     DELETE /auth/users/:id
DEVICE_NOT_FOUND             404     GET /devices/:id
                                     GET /devices/:id/applications
                                     PATCH /devices/:id
                                     POST /devices/:id/enrollment
                                     DELETE /devices/:id
DEVICE_ACTIVE_ASSISTANCE     409     DELETE /devices/:id
DEVICE_REVOCATION_INCOMPLETE 500     DELETE /devices/:id
REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN
                             403     GET /remote-sessions/history
DEVICE_DIAGNOSTICS_RATE_LIMITED
                             429     POST /device/diagnostics
DEVICE_APPLICATIONS_UNKNOWN_PACKAGE
                             400     PUT /device/applications
DEVICE_APPLICATIONS_RATE_LIMITED
                             429     PUT /device/applications
DEVICE_ALIAS_RATE_LIMITED    429     PUT /device/alias
ICE_CONFIG_RATE_LIMITED      429     GET /remote-sessions/:id/ice-config
                                     GET /device/remote-sessions/:id/ice-config
```

These are the only application error codes the REST API emits today. Every
other error response has no `code` field. `AUTH_RATE_LIMITED` is explained in
[Public endpoints and attempts](#public-endpoints-and-attempts);
`USER_EMAIL_TAKEN` in [POST /auth/register](#post-authregister);
`USER_SELF_DEACTIVATION` and
`USER_REVOCATION_INCOMPLETE` are explained in
[PATCH /auth/users/:id](#patch-authusersid);
what `AUTH_RATE_LIMITED` and `USER_REVOCATION_INCOMPLETE` mean in
[PATCH /auth/users/:id/password](#patch-authusersidpassword);
`USER_NOT_FOUND`, `USER_SELF_DELETION`, `LAST_ACTIVE_ADMIN` and `LAST_USER` in
[DELETE /auth/users/:id](#delete-authusersid);
`DEVICE_NOT_FOUND`, `DEVICE_ACTIVE_ASSISTANCE` and `DEVICE_REVOCATION_INCOMPLETE` in
[DELETE /devices/:id](#delete-devicesid);
`REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN` in
[GET /remote-sessions/history](#get-remote-sessionshistory);
`DEVICE_DIAGNOSTICS_RATE_LIMITED` in
[POST /device/diagnostics](#post-devicediagnostics);
`DEVICE_APPLICATIONS_UNKNOWN_PACKAGE` and `DEVICE_APPLICATIONS_RATE_LIMITED` in
[PUT /device/applications](#put-deviceapplications);
`DEVICE_ALIAS_RATE_LIMITED` in [PUT /device/alias](#put-devicealias);
`ICE_CONFIG_RATE_LIMITED` in
[GET /remote-sessions/:id/ice-config](#get-remote-sessionsidice-config).

The `/devices` Socket.IO handshake has its own codes (`DEVICE_AUTH_UNAUTHORIZED`,
`DEVICE_AUTH_UNAVAILABLE`), carried in `connect_error`, not in an HTTP body. They
are documented in [REALTIME.md](REALTIME.md#handshake-errors).

`DEVICE_CREDENTIAL_REJECTED` means the backend looked up the presented device
credential and refused it. See [POST /device-auth/login](#post-device-authlogin)
for exactly when it is sent and when it is not.

A `401` **without** this code — from this endpoint or any other — does not mean
the device credential was revoked. It can come from an expired or revoked
Device JWT on another route, or from something between the client and the
backend (a proxy, a captive portal, a gateway).

The code is an application-level signal carried in the JSON body. It is not a
cryptographic proof of where the response came from: anything able to forge the
HTTP response can forge the body too. How much it is worth depends on the
transport, not on this backend: only a TLS connection with a validated
certificate rules out a third party producing it.

### Public endpoints and attempts

Only these routes work without a token. Every other one answers `401`.

```text
POST /auth/login                  10 attempts in a row, then 10 per minute
POST /device-auth/login           60 attempts in a row, then 60 per minute
POST /device-enrollment/activate  10 attempts in a row, then 10 per minute
GET  /health, GET /health/ready   no limit
```

Attempts are counted per **source address** and per endpoint, whatever their result:
successful ones and `400` count too. Everybody behind the same Internet connection
shares them, which is why the limit of the tablets is wider: after a power cut, all
those of one customer log in at once.

Over the limit the answer is `429` and **nothing was checked**: it says nothing about
the credentials, and it never replaces `DEVICE_CREDENTIAL_REJECTED`.

```json
{
  "statusCode": 429,
  "code": "AUTH_RATE_LIMITED",
  "message": "Too many attempts",
  "error": "Too Many Requests",
  "retryAfterSeconds": 6
}
```

`retryAfterSeconds` is an integer `>= 1`: when the next attempt will be accepted.
There is no `Retry-After` header. Waiting is enough, there is nothing to unlock. The
count lives in memory: restarting the backend clears it.

One authenticated endpoint has the same limit and the same `429` body:

```text
PATCH /auth/users/:id/password    10 attempts in a row, then 10 per minute
```

There only the requests of an authenticated `admin` are counted (see
[PATCH /auth/users/:id/password](#patch-authusersidpassword)).

---

# Health — Operations

For whoever runs the backend: the deployment, systemd, a monitor. Flutter clients
do not need them. Public: no header. They never return the version, the
configuration or the reason of a failure.

## GET /health

The process answers HTTP. It checks nothing else, so it answers `200` with
PostgreSQL down.

```json
{ "status": "ok" }
```

## GET /health/ready

This instance can also serve requests: PostgreSQL answers within 3 s and has every
column this version uses. Extra columns are accepted.

Response `200`:

```json
{ "status": "ready" }
```

Response `503`: it cannot. The body is the NestJS default and carries no `code`. The
reason is only in the server log.

Each request runs one query (simultaneous requests share it). The reverse proxy of
the deployment does not publish this route.

---

# Authentication — Web

Technician/user identity. Never used by the tablet.

## POST /auth/register

```text
CLIENT: administrative (remote_control_web, admin only)
```

Authentication:
User JWT — role: `admin`.

Description:
Creates a user account. There is **no public self-registration**: the users of
this backend represent authorised staff, so only an `admin` can create them. A
`tecnico` holding a valid token cannot create users and gets `403`.

The account is always created with `isActive: true`.

Request:

```json
{
  "email": "tecnico@example.com",
  "password": "Abc12345",
  "fullName": "Ana Torres",
  "roles": ["tecnico"]
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `email` | string | yes | valid email, without spaces around it. Stored, and returned, in lower case |
| `password` | string | yes | 6–50 chars, must contain an uppercase letter, a lowercase letter, and a digit or symbol |
| `fullName` | string | yes | min length 1 |
| `roles` | string[] | no | non-empty array; every element must be a `ValidRoles` value (`admin`, `tecnico`, `sales`, `user`) |

Rules for `roles`:

```text
omitted      -> the account is created with the column default ["user"], which
                grants access to no technician or administrative endpoint.
                Omitting roles never promotes anybody to admin or tecnico.
[]           -> 400
["invalid"]  -> 400, and nothing is written
duplicates   -> removed; ["tecnico","tecnico"] is stored as ["tecnico"]
```

No other property is accepted. `id`, `isActive`, `created_at` and `updated_at`
are server-controlled, and sending any of them fails the whole request with
`400` (`forbidNonWhitelisted`).

Response 201:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "email": "tecnico@example.com",
  "fullName": "Ana Torres",
  "roles": ["tecnico"],
  "isActive": true
}
```

Exactly those five fields: the same object as an item of `GET /auth/users` and the
answer of `PATCH /auth/users/:id`.

There is **no token**, and no `password`. Creating an account does not sign anybody
in: the new user gets their token from `POST /auth/login`, with their email and
password, and the session of the admin who made the call is unaffected.

**Changed in Backend Prompt 50.** This response used to carry `token` — a working JWT
of the created account, in the hands of the admin — `created_at` and `updated_at`.

Errors:

```text
400 — code USER_EMAIL_TAKEN: there is already an account with that email, active
      or not, whatever its upper and lower case. Nothing is written.
400 — without a code: validation failed (unknown role included). The `message`
      array says which rules, in English; it is not part of the contract.
401 — Token missing, invalid or expired; user no longer exists; user is inactive.
403 — Authenticated, but the user does not hold the admin role.
500 — Unexpected error.
```

```json
{
  "statusCode": 400,
  "code": "USER_EMAIL_TAKEN",
  "message": "There is already an account with that email",
  "error": "Bad Request"
}
```

Notes:
Creating the **first** admin is not exposed through the API and never will be: a
public route able to create administrators would be a permanent open door. It is
a local console operation run by whoever deploys the backend:

```text
npm run bootstrap:admin
```

It reads `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` and
`BOOTSTRAP_ADMIN_FULL_NAME` from the environment, and creates the account only
if the database holds no administrator yet. It never promotes an existing
account. Details in `postman/README.md`. No HTTP endpoint takes part in this and
the Flutter clients are not involved.

That command is for development. The production database has its own,
`npm run bootstrap:admin:production`, with the same result (one active account
with the role `admin`, only if there is none) and a password of 10 to 50
characters, asked in the terminal: `docs/PRODUCTION_ENVIRONMENT.md`.

Listing the accounts is `GET /auth/users`; deactivating and reactivating one is
`PATCH /auth/users/:id`; giving one a new password is
`PATCH /auth/users/:id/password`; deleting one is `DELETE /auth/users/:id`.
Changing the roles, email or name of an existing account is not exposed through the
API: a wrong email or role is corrected by deleting the account and creating it again.

The email of a **deleted** account is free: registering it again answers `201` and
creates a new account (another `id`, nothing inherited). `USER_EMAIL_TAKEN` only counts
accounts that are not deleted.

## POST /auth/login

```text
CLIENT: remote_control_web
```

Authentication:
Public endpoint.

Request:

```json
{
  "email": "tecnico@example.com",
  "password": "Abc12345"
}
```

Both fields are required. `password` is validated with the same rules as in
register, so a password that does not match the pattern returns `400` and never
reaches the credential check.

Response 200:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "email": "tecnico@example.com",
  "fullName": "Ana Torres",
  "roles": ["tecnico"],
  "isActive": true,
  "token": "<user jwt>"
}
```

Note the status code: a successful login answers **200 OK**, not the `201` that
Nest returns by default for `POST`. Logging in authenticates, it does not create
a resource. `POST /device-auth/login` also answers 200, so both logins behave
the same way.

This response does **not** include `created_at` / `updated_at`;
`GET /auth/check-status` does. Clients should not rely on the two shapes being
identical.

Errors:

```text
400 — Validation failed.
401 — Credentials are not valid, or the user exists but is inactive.
429 — code AUTH_RATE_LIMITED: too many attempts from this address. See
      Public endpoints and attempts.
```

Notes:
An inactive user cannot log in. Wrong password and unknown email answer the
same `401`, and take the same time. The email of a deleted account answers that
same `401`; if a new account was created with that email, it is the one that logs
in.

`email` is compared exactly, and it is stored in lower case: written with upper case
it answers `401`. Clients should send it in lower case.

After an `admin` reactivates an account, logging in again is the only way back:
tokens issued before the deactivation stay invalid.

After an `admin` sets a new password (`PATCH /auth/users/:id/password`), the
previous password answers `401` and the new one logs in. A login that was already
being processed when the change was confirmed, and had read the previous
password, may still answer `200`: its token belongs to the previous generation
and its first use answers `401`. The client then logs in again.

## GET /auth/check-status

```text
CLIENT: remote_control_web
```

Authentication:
User JWT. Any role.

Description:
Validates the current token, re-checks that the user still exists and is still
active, and returns the user together with a **renewed** token. Intended for
restoring a session when the Flutter Web app starts.

Request:
No body.

Response 200:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "email": "tecnico@example.com",
  "fullName": "Ana Torres",
  "isActive": true,
  "roles": ["tecnico"],
  "created_at": "2026-03-11T09:14:02.000Z",
  "updated_at": "2026-03-11T09:14:02.000Z",
  "token": "<renewed user jwt>"
}
```

Errors:

```text
401 — Token missing, invalid or expired; user no longer exists; user is inactive;
      or the token was issued before the account was deactivated or
      reactivated (even if it is active again now), or before its password
      was changed.
```

Notes:
The returned token is newly signed with a fresh 2h lifetime. The client should
replace the stored token with it.

A token issued before a deactivation cannot be renewed here, neither while the
account is inactive nor after it is reactivated: the web app must send the user
back to the login screen on `401`. The same holds for a token issued before a
password change: renewing it is not a way to keep a session the change revoked.
A renewal that was already being processed when the change was confirmed may
answer `200`, but the token it returns is of the previous generation and answers
`401` on its first use.

## GET /auth/users

```text
CLIENT: remote_control_web, admin only
```

Authentication:
User JWT — role: `admin`.

Description:
The registered accounts, filtered, sorted and paginated by PostgreSQL. Active and
inactive ones, the caller included. Deleted accounts (`DELETE /auth/users/:id`) are
never listed, and `total` does not count them.

Query params (all optional, combined with AND):

| Param | Type | Default | Constraints |
|---|---|---|---|
| `page` | integer | `1` | 1–10000 |
| `limit` | integer | `20` | 1–100 |
| `role` | string | — | `admin`, `tecnico`, `sales` or `user`: accounts holding that role, alone or with others |
| `isActive` | boolean | — | exactly `true` or `false`. Omitted: both |
| `search` | string | — | 1–100 characters, after trimming. Part of `fullName` **or** of `email` |

`search` ignores case and accents: `jose` finds *José*. `%` and `_` are ordinary
characters. To not filter, omit the parameter: an empty one is `400`.

Examples:

```text
GET /auth/users
GET /auth/users?role=tecnico&isActive=true
GET /auth/users?search=torres&page=2&limit=50
```

Response 200:

```json
{
  "items": [
    {
      "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "email": "tecnico@example.com",
      "fullName": "Técnico de soporte",
      "roles": ["tecnico"],
      "isActive": true
    }
  ],
  "page": 1,
  "limit": 20,
  "total": 1,
  "totalPages": 1
}
```

Each item has exactly those five fields, the same object `PATCH /auth/users/:id`
returns. `page`, `limit`, `total` and `totalPages` mean the same as in
[GET /remote-sessions/history](#get-remote-sessionshistory): `total` counts the
accounts matching the filters, and `totalPages` is `0` when there are none. A page
beyond the last one is `200` with `items: []` and the real `total`.

Errors:

```text
400 — Invalid query: page or limit not an integer or out of range; unknown role;
      isActive other than true/false; search empty, too long or with a null
      character; a repeated or undocumented parameter.
401 — Not authenticated. A Device JWT is never accepted here.
403 — Authenticated without the admin role.
```

Notes:
Order: `fullName` ascending, ignoring case and accents, then `id`. The second key
keeps two people with the same name in the same order on every request. The client
cannot change the order.

The page and the `total` of one response come from the same database snapshot. Between
two requests accounts can be created, so a later page can shift.

Never returned, and not even read from the database: the password or its hash, and
`tokenVersion`. There are no tokens, dates or internal data either. There is no
endpoint for a single account: the one `PATCH` returns is the updated item.

## PATCH /auth/users/:id

```text
CLIENT: administrative (remote_control_web, admin only)
```

Authentication:
User JWT — role: `admin`.

Description:
Deactivates or reactivates a user account. Deactivating a technician is a
**revocation**: when the request answers `200`, the technician has already lost
every form of access (see Notes).

This is not a user management API: `isActive` is the only field that can be
changed here. The password has its own endpoint,
[PATCH /auth/users/:id/password](#patch-authusersidpassword).

Path params:

```text
id — user UUID
```

Request:

```json
{
  "isActive": false
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `isActive` | boolean | yes | `true` reactivates, `false` deactivates |

Any other property (`roles`, `email`, `password`, `fullName`, an actor id...)
fails the whole request with `400` and nothing is applied. The administrator who
makes the change is always the owner of the token, never something in the body.

Response 200:

```json
{
  "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  "email": "tecnico@example.com",
  "fullName": "Ana Torres",
  "roles": ["tecnico"],
  "isActive": false
}
```

No `password`, no token and no internal token data are returned.

Errors:

```text
400 — Validation failed (isActive missing or not a boolean, any other property),
      or id is not a valid UUID.
401 — Not authenticated; or the calling admin was deactivated (or its token
      superseded) while the request was being processed.
403 — Authenticated without the admin role (tecnico, sales, user). Also if the
      caller lost the admin role while the request was being processed.
404 — code USER_NOT_FOUND: user not found, or deleted (a deleted account is
      never reactivated).
409 — code USER_SELF_DEACTIVATION: an admin tried to deactivate their own
      account. Nothing is applied.
409 — code LAST_ACTIVE_ADMIN: deactivating that administrator would leave no
      active administrator. Nothing is applied. Defensive: see below.
500 — The database failed: nothing was applied (the account keeps its state,
      no session was closed, no connection was cut). Retrying is safe.
500 — code USER_REVOCATION_INCOMPLETE: the change WAS saved and the live
      sessions were closed, but part of the realtime revocation failed. Repeat
      the same request: it is safe and applies the revocation again.
```

Notes:
Setting `isActive: false` is applied in this order, and the `200` is only sent
when all of it is done:

1. In ONE transaction: the account row (and the calling admin's row) is locked,
   the admin is re-checked (still active and still `admin`), `isActive` is set
   to `false`, the account's token generation is advanced, and every live
   remote session of that user as a technician (`CONNECTING` or `ACTIVE`) is
   closed with `endedBy: "SYSTEM"`; its support request becomes `COMPLETED`.
   Either all of that commits or nothing does. Historical `CLOSED` sessions and
   sessions of other technicians are never touched.
2. After the commit, `remote-session:closed` (`endedBy: "SYSTEM"`) is emitted
   to both sides of each closed session, and then every open `/technicians`
   socket of the user is **force-closed**.
3. From that moment no handshake, `remote-session:join` or `webrtc:*` message of
   the user succeeds, including ones that were already in flight. See
   "Technician deactivation" and "Revocation" in [REALTIME.md](REALTIME.md).

After the `200`:

* every REST call with any token of that user answers `401`, and so does
  `POST /auth/login`;
* `POST /remote-sessions` answers `401`, including a creation that was already
  in progress: creation waits for the deactivation and then reads the account as
  inactive. A creation that got there first is committed, and the deactivation
  then closes that new session with `SYSTEM`;
* the tablets of the closed sessions are notified; they stay online.

Rules:

```text
admin deactivates a tecnico / sales / user / other admin   200
admin deactivates itself                                   409 USER_SELF_DEACTIVATION
tecnico, sales or user calls the endpoint                  403
deactivate an account that is already inactive            200, isActive unchanged;
                                                           any live session left over
                                                           is closed, sockets swept
reactivate an inactive account                             200, see below
reactivate an account that is already active               200, nothing happens
```

Because nobody can deactivate themselves and the caller must be an active
`admin` (checked with its row locked), there is always at least one active
`admin`: two admins deactivating each other at the same time end with one
`200` and one `401`. The backend also counts the remaining active administrators
before deactivating one (`409 LAST_ACTIVE_ADMIN`), which those two rules make
unreachable today; deactivations and deletions of users take the same lock first,
so they never run at the same time and that count cannot go stale. The body of
`LAST_ACTIVE_ADMIN` and of `USER_NOT_FOUND` is in
[DELETE /auth/users/:id](#delete-authusersid).

Reactivation (`isActive: true` on an inactive account) also advances the token
generation, so **no token issued before the deactivation works again**. The
user logs in and gets a new one. Nothing from before comes back: closed sessions
stay `CLOSED` (with their original `endedAt` and `endedBy`), old sockets stay
closed, and a new assistance needs a new support request that the device user
accepts again. If anything was still live from a deactivation made outside the
API (directly in PostgreSQL), the reactivation closes it with `SYSTEM` and
sweeps those sockets.

Deactivating an account with no technician role (`sales`, `user`) behaves the
same way; such an account simply has no sessions or `/technicians` sockets.

Every change is logged on the server with the ids of the account, of the admin
and of the closed sessions (no emails, tokens or passwords).

## PATCH /auth/users/:id/password

```text
CLIENT: administrative (remote_control_web, admin only)
```

Authentication:
User JWT — role: `admin`.

Description:
Sets a new password for a user account: a technician, another administrator, the
calling administrator's own account, or an inactive account. The admin token is
all it takes: neither the account's previous password nor the administrator's own
password is asked for.

It is also a **revocation**, like a deactivation: when the request answers `204`,
everything the account obtained with the previous password (tokens, sockets, its
live remote session) is already invalid. The account stays active, or inactive,
exactly as it was.

Only the password changes: `email`, `fullName`, `roles` and `isActive` are never
modified here.

Path params:

```text
id — user UUID. Any account, the caller's own included.
```

Request:

```json
{
  "newPassword": "NuevaClave2026"
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `newPassword` | string | yes | 10–50 chars, must contain an uppercase letter, a lowercase letter, and a digit or symbol |

`newPassword` follows the pattern of `POST /auth/register` and `POST /auth/login`,
with a minimum of 10 characters instead of 6. That minimum applies to this endpoint
only: register and login still take 6 to 50, so an account whose current password
is shorter keeps logging in. A password set here always satisfies the login rules.

`newPassword` is the only property accepted. Any other one fails the whole request
with `400` (`forbidNonWhitelisted`), and so does a body that is not a JSON object.
That includes `adminPassword` and `currentPassword`: no password other than the new
one is sent. The same for `email`, `roles`, `isActive`, `password` or an actor or
user id. The administrator is always the owner of the token, and the account is
always the one in the path.

Response 204:
No body. No token, no password, no hash and no account data.

Errors, in the order they are checked:

```text
401 — Not authenticated: token missing, invalid, expired or superseded. A
      Device JWT is never accepted here.
403 — Authenticated without the admin role (tecnico, sales, user).
429 — code AUTH_RATE_LIMITED: too many requests from this address. Nothing was
      changed. See "Attempts" below.
400 — Validation failed (newPassword missing, of the wrong type or out of range;
      any other property, adminPassword included; a body that is not a JSON
      object), or id is not a valid UUID. The `message` array names the rules,
      never the values sent.
404 — code USER_NOT_FOUND: user not found, or deleted.
401 — The calling admin was deactivated, or its token superseded (its own
      password changed, for example), while the request was being processed.
403 — The calling admin lost the admin role while the request was being
      processed.
500 — The database failed: nothing was applied (password, tokens, sessions and
      sockets are as they were). Retrying is safe.
500 — code USER_REVOCATION_INCOMPLETE: the new password WAS saved, and the
      previous tokens and live sessions are already invalid, but part of the
      realtime revocation failed. Repeat the request (see Notes).
```

The last `401`/`403` are the first two checks repeated against the database at the
moment of the change: an admin deactivated, demoted or signed out by another request
in the meantime cannot complete it.

Notes:
A `204` is only sent when all of this is done, in this order:

1. In ONE transaction: the account row and the calling admin's row are locked
   (the same lock as `PATCH /auth/users/:id`), the admin is checked again with
   its row locked (still active, still `admin`, same token generation), the new
   password is stored (bcrypt, the format every password uses, so
   `POST /auth/login` accepts it), the account's token generation is advanced,
   and every live remote session of the account as a technician (`CONNECTING` or
   `ACTIVE`) is closed with `endedBy: "SYSTEM"`; its support request becomes
   `COMPLETED`. Either all of that commits or nothing does.
2. After the commit, `remote-session:closed` (`endedBy: "SYSTEM"`) is emitted to
   both sides of each closed session, and then every open `/technicians` socket
   of the account is **force-closed**. Handshakes, joins and signaling messages
   that were already in flight are refused. See "Password change" in
   [REALTIME.md](REALTIME.md#password-change).

After the `204`, for the account:

* `POST /auth/login` with the previous password answers `401`; with the new one,
  `200` if the account is active (`401` while it is inactive);
* every token issued before answers `401` on every REST call, `GET /auth/check-status`
  included (it cannot renew it), and on every Socket.IO handshake;
* none of its earlier `/technicians` sockets is still connected;
* its live remote session, if it had one, is `CLOSED` with `endedBy: "SYSTEM"`. The
  tablet received `remote-session:closed`, and stays connected and `ONLINE`;
* a `POST /remote-sessions` that was in progress with a previous token waits for
  the change and answers `401`; one that committed first has its new session
  closed by the change, with `SYSTEM`;
* logging in with the new password brings nothing back. The closed session stays
  `CLOSED`, and a new assistance needs a new support request accepted on the
  tablet. Support requests `ASSIGNED` or `ACCEPTED` to the account that have no
  session are left as they are, as with a deactivation: once logged in again, the
  technician can still start the session of an `ACCEPTED` one.

For the calling admin:

* changing **another** account's password changes nothing for them: their token,
  their sockets and their own assistances stay valid;
* changing **their own** password invalidates their own tokens too, including the
  one that sent this request, and closes their sockets (and their own live
  session, if they were assisting as a technician). The `204` still arrives. The
  web app must drop the stored token and go back to the login page, where the new
  password works.

Rules:

```text
admin, a tecnico / sales / user account     204
admin, another admin's account              204: that admin is signed out everywhere
admin, their own account                    204: signed out everywhere, this tab too
admin, an inactive account                  204: still inactive; login answers 401
                                            until it is reactivated, then the new
                                            password works and the previous does not
tecnico, sales or user calls the endpoint   403
body with adminPassword (or any other       400, nothing changes
property besides newPassword)
newPassword equal to the current password   204: it is stored again and the
                                            revocation is applied all the same
```

Concurrency:

* Two admins changing the same account at the same time: the second waits for the
  first. Both answer `204`, the password that stays is the one that committed
  last, and every token issued before either change is invalid.
* Two admins changing each other's password at the same time: the second one finds
  its own token superseded and answers `401`. Exactly one change applies.
* An admin deactivated (`PATCH /auth/users/:id`) or left without the `admin` role
  while changing a password: `401` or `403`, and the account is not changed.
* An admin whose own password changes (from another tab, or by another admin)
  while one of their requests is in flight: that request answers `401` and
  changes nothing.
* A deactivation and a password change of the same account wait for each other on
  the same row; both apply, in the order they commit.

Attempts:
10 in a row and then 10 per minute, per source address, the same figures as
`POST /auth/login`. Every change hashes a password and revokes an account, and an
administrator never needs more. They are counted once the token and the `admin`
role have been accepted: requests answered `401` or `403` by those first checks do
not count; `400`, `404` and `204` do. Over the limit, the answer is `429` with
`code: AUTH_RATE_LIMITED` and `retryAfterSeconds`, the body described in
[Public endpoints and attempts](#public-endpoints-and-attempts), and nothing
changes.

After `500 USER_REVOCATION_INCOMPLETE`:
repeating the request is safe. It stores the password again (the same or another)
and applies the whole revocation again; tokens the account obtained in between are
invalidated too. If the admin changed their own password, their token is already
invalid: they log in with the new password and repeat.

What `remote_control_web` should do with each answer:

```text
204                             another account: report success. Nothing else changed
                                (GET /auth/users returns the same item).
                                Own account: drop the stored token, go to the login page.
400                             show which field is wrong. Nothing changed.
401                             the session is over, as on any endpoint.
403                             a lost admin role, as on any administrative endpoint.
404                             the account no longer exists: reload the list.
429 AUTH_RATE_LIMITED           wait retryAfterSeconds.
500 USER_REVOCATION_INCOMPLETE  the password is changed; offer to repeat.
500 without a code              nothing changed; retrying is safe.
```

The new password reaches its user outside this system: the backend sends no email.
There are no temporary passwords and no forced change at the next login. Only an
`admin` can change a password through the API, its own included. Recovering access
when no administrator can log in is still a console operation
(`npm run reset:admin-password`).

Every change is logged on the server with the time, the id of the account, the id of
the admin and those of the closed sessions. The request body is never logged, nor
any password, hash, email or token.

## DELETE /auth/users/:id

```text
CLIENT: administrative (remote_control_web, admin only)
```

Authentication:
User JWT — role: `admin`.

Description:
Deletes a user account: a technician, another administrator or an account without a
technician role, active or inactive. It is for accounts that must not exist any more (a
person who left, an account created by mistake). To suspend someone for a while,
deactivate the account instead ([PATCH /auth/users/:id](#patch-authusersid)): **a deleted
account cannot be restored through the API.**

It is also a **revocation**, like a deactivation: when the request answers `204`, the
account has lost every form of access (tokens, sockets, its live remote session).

It is a **logical deletion**: the row stays in PostgreSQL, marked as deleted, so the
history of assistances keeps pointing to it. See
[What is deleted and what is kept](#what-is-deleted-and-what-is-kept-accounts).

Path params:

```text
id — user UUID. Never the caller's own account.
```

Request:
No body. The administrator who deletes is always the owner of the token; a body, if one
is sent, is ignored.

Response 204:
No body.

Errors, in the order they are checked:

```text
401 — Not authenticated: token missing, invalid, expired or superseded. A Device
      JWT is never accepted here.
403 — Authenticated without the admin role (tecnico, sales, user).
400 — id is not a valid UUID.
404 — code USER_NOT_FOUND: no account has that id, or it is already deleted.
401 — The calling admin was deactivated or deleted, or its token superseded, while
      the request was being processed.
403 — The calling admin lost the admin role while the request was being processed.
409 — code USER_SELF_DELETION: an admin tried to delete their own account.
409 — code LAST_ACTIVE_ADMIN: no active administrator would be left.
409 — code LAST_USER: no account would be left.
500 — The database failed: nothing was applied (the account, its sessions, its
      support requests and its connections are as they were). Retrying is safe.
500 — code USER_REVOCATION_INCOMPLETE: the account WAS deleted, but part of the
      realtime revocation failed. Repeat the request (see Notes).
```

Exact bodies of the errors with a code. Clients branch on `code`; `message` is not part
of the contract.

```json
{ "statusCode": 404, "code": "USER_NOT_FOUND", "message": "User not found", "error": "Not Found" }
```

```json
{ "statusCode": 409, "code": "USER_SELF_DELETION", "message": "An administrator cannot delete their own account", "error": "Conflict" }
```

```json
{ "statusCode": 409, "code": "LAST_ACTIVE_ADMIN", "message": "The system must keep at least one active administrator", "error": "Conflict" }
```

```json
{ "statusCode": 409, "code": "LAST_USER", "message": "The system must keep at least one account", "error": "Conflict" }
```

```json
{ "statusCode": 500, "code": "USER_REVOCATION_INCOMPLETE", "message": "The change was saved, but realtime revocation could not be fully applied. Repeat the request.", "error": "Internal Server Error" }
```

`LAST_ACTIVE_ADMIN` and `LAST_USER` cannot be produced through the API with the current
rules: the caller has to be an active `admin` (checked with its row locked) and is never
the account deleted, so at least the caller remains. The backend checks them anyway,
inside the transaction, so that this guarantee does not rest on those two rules alone.
The web app handles them like any other `409` with a code: nothing changed.

Notes:
A `204` is only sent when all of this is done, in this order:

1. In ONE transaction:
   - the transaction takes the lock of the set of accounts: deletions and deactivations
     of users never run at the same time, whichever accounts they touch;
   - the account row and the calling admin's row are locked (the lock of
     `PATCH /auth/users/:id` and of the password change), and the admin is checked
     again: still active, still `admin`, same token generation;
   - every live remote session of the account as a technician (`CONNECTING` or
     `ACTIVE`) is closed with `endedBy: "SYSTEM"`; its support request becomes
     `COMPLETED`;
   - every support request `ASSIGNED` or `ACCEPTED` to the account that has no session
     becomes `CANCELLED`, with `closedAt` set. `technicianId`, `assignedAt` and
     `respondedAt` are kept;
   - the account is marked deleted and inactive, its token generation is advanced and
     its stored password is replaced by a value that matches no password.

   Either all of that commits or nothing does.
2. After the commit, `remote-session:closed` (`endedBy: "SYSTEM"`) is emitted to both
   sides of each closed session, and then every open `/technicians` socket of the
   account is **force-closed**. Handshakes, joins and signaling messages that were
   already in flight are refused. See "User deletion" in
   [REALTIME.md](REALTIME.md#user-deletion).

After the `204`:

* every REST call with any token of the account answers `401`, `GET /auth/check-status`
  included, and so does every Socket.IO handshake;
* `POST /auth/login` with its email answers `401`, the same answer as a wrong password;
* `GET /auth/users` does not list it, and its id answers `404 USER_NOT_FOUND` on
  `PATCH /auth/users/:id`, `PATCH /auth/users/:id/password` and `DELETE`: a deleted
  account is never reactivated and never gets a password again;
* its email is free: `POST /auth/register` can create a new account with it. The new
  account has another id and inherits nothing;
* a `POST /remote-sessions` that was in progress with its token waits for the deletion
  and answers `401`; one that committed first has its session closed by the deletion,
  with `SYSTEM`;
* the tablets of the closed sessions received `remote-session:closed` and stay
  connected and `ONLINE`;
* the tablet of a cancelled support request receives **no event** (there is none for
  this). It sees the change on its next read: `GET /support-requests/current` answers
  `supportRequest: null`, and accepting, rejecting or cancelling it answers `409`. It can
  ask for assistance again at once.

### What is deleted and what is kept (accounts)

| | |
|---|---|
| The account row | Kept, marked deleted: `id`, `email`, `fullName`, `roles` and dates stay. No endpoint returns it any more, except as the technician of the history |
| Password | Replaced by a value that matches no password |
| Tokens and sockets | Invalid from the `204` on |
| Closed remote sessions | Kept, untouched. `GET /remote-sessions/history` keeps returning them with `technician: { id, name }`, and an `admin` can still filter by that `technicianId` |
| Live remote session | Closed, `endedBy: "SYSTEM"`; its request `COMPLETED` |
| Support requests | `ASSIGNED`/`ACCEPTED` without session: `CANCELLED`. `WAITING` ones have no technician and are not touched; terminal ones are not touched |

Nothing is removed from PostgreSQL and no other account is affected.

Concurrency:

* Two admins deleting the same account at the same time: one `204`, the other
  `404 USER_NOT_FOUND`.
* Two admins deleting each other at the same time: one `204`, the other `401` (its own
  account was deleted first). An active administrator always remains.
* A deletion and a deactivation (`PATCH /auth/users/:id`), even of different accounts:
  the second waits for the first, and then sees what the first did.
* A deletion and a password change of the same account wait for each other on its row.

After `500 USER_REVOCATION_INCOMPLETE`:
the account is already deleted. Repeating the `DELETE` does not delete anything again: it
applies the realtime revocation again and answers `404 USER_NOT_FOUND` once it is
complete (or `500 USER_REVOCATION_INCOMPLETE` again if it fails again).

What `remote_control_web` should do with each answer:

```text
204                              remove the account from the list (or read GET /auth/users again).
404 USER_NOT_FOUND               it does not exist any more (another admin deleted it): reload the list.
409 USER_SELF_DELETION           do not offer deleting one's own account.
409 LAST_ACTIVE_ADMIN, LAST_USER show the message; nothing changed.
400                              a malformed id; nothing changed.
401                              the session is over, as on any endpoint.
403                              a lost admin role, as on any administrative endpoint.
500 USER_REVOCATION_INCOMPLETE   the account is deleted; offer to repeat.
500 without a code               nothing changed; retrying is safe.
```

There is no limit of attempts: deleting does not hash anything, and an account is deleted
only once.

Every deletion is logged on the server with the time, the id of the account, the id of
the admin and those of the closed sessions and cancelled requests. Never an email, a
name, a password, a hash or a token.

---

# Devices administration — Web

Reading devices is for `admin` and `tecnico`. Managing them — creating, editing,
enabling, disabling, enrolling and deleting — is for `admin` only.

A deleted device ([DELETE /devices/:id](#delete-devicesid)) does not exist for these
routes: `GET /devices` does not list it and its id answers `404 DEVICE_NOT_FOUND`.

The tablet never calls these routes.

## Name, alias and publicId

A device is identified by three independent fields. None is derived from another, and
the client decides how to show them.

| | What it is | Who writes it | Can be `null` | Unique |
|---|---|---|---|---|
| `publicId` | The identifier. Never changes | the backend, once | no | yes |
| `name` | The **administrative** name or description. Free text: it can hold the customer, the place and the scale (`Akron - Planta Norte - Balanza 1`). The backend has no separate customer field and does not split this one | an `admin` | yes | no |
| `alias` | The name the person using the tablet gave it (`Balanza Planta Norte`) | the tablet itself ([PUT /device/alias](#put-devicealias)) or an `admin` ([PATCH /devices/:id](#patch-devicesid)) | yes | no |

The three travel together in every read that shows a device: `POST`, `GET` and
`PATCH /devices`, `GET /support-requests`, the live session
(`/remote-sessions`, `/device/remote-sessions`), and `GET /remote-sessions/history`.
They are always the **current** values, never the ones at the time of the assistance.

If the tablet and an admin change the alias at the same time, both get `200` and the
**last committed** change stays. There is no conflict error, and a `PATCH` without
`alias` never overwrites the one the tablet just saved.

The alias survives disconnecting, updating the app, disabling and enabling the device and
re-enrolling it (it belongs to the device, not to the credential): a tablet handed to
another customer keeps it until somebody changes it. For what happens on deletion see
[What is deleted and what is kept (devices)](#what-is-deleted-and-what-is-kept-devices).

Every effective edit of a device emits `device:updated` on `/technicians`: see
[REALTIME.md](REALTIME.md#deviceupdated).

### Alias rules

The same for the tablet and for an admin:

* a string or `null`; leading and trailing whitespace is removed and inner spaces are
  kept. What is left empty is stored as `null`: no alias;
* at most **60** characters (Unicode code points) after trimming;
* one line of printable text: no control or format characters (Unicode `\p{C}`: tabs,
  the null character, bidi overrides, zero-width characters and joiners, so an emoji
  made of several joined ones is refused) and no line separators;
* letters with accents, symbols and case are stored as sent;
* it does not have to be unique.

## POST /devices

```text
CLIENT: remote_control_web, admin only
```

Authentication:
User JWT — role: `admin`.

Description:
Registers a device. The backend generates `id` (UUID) and `publicId`
(`XXX-XXX-XXX`). The device is created enabled (`isActive: true`) and with no
credential: it cannot authenticate until it is enrolled.

Request:

```json
{
  "name": "Tablet Tolva 01",
  "alias": "Balanza Planta Norte",
  "manufacturer": "Samsung",
  "model": "SM-X210",
  "androidVersion": "14",
  "appVersion": "1.0.0"
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `name` | string | no | 1–100. See [Name, alias and publicId](#name-alias-and-publicid) |
| `alias` | string or `null` | no | Up to 60 characters, see [Alias rules](#alias-rules). `null` or blank: no alias |
| `manufacturer` | string | no | 1–100 |
| `model` | string | no | 1–100 |
| `androidVersion` | string | no | 1–50 |
| `appVersion` | string | no | 1–50 |

All fields are optional; an empty body `{}` is accepted.

Response 201:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "publicId": "384-729-142",
  "name": "Tablet Tolva 01",
  "alias": "Balanza Planta Norte",
  "manufacturer": "Samsung",
  "model": "SM-X210",
  "androidVersion": "14",
  "appVersion": "1.0.0",
  "isActive": true,
  "isOnline": false,
  "lastConnectedAt": null,
  "lastDisconnectedAt": null,
  "diagnostics": null,
  "createdAt": "2026-03-11T09:14:02.000Z",
  "updatedAt": "2026-03-11T09:14:02.000Z"
}
```

Errors:

```text
400 — Validation failed, or a unique constraint was violated.
401 — Not authenticated.
403 — Authenticated without the admin role.
500 — A unique publicId could not be generated after several attempts.
```

Notes:
`publicId` is an identifier a user can read out loud to a technician. It is
**not** a credential and never authenticates anything by itself.

`isOnline` is realtime presence, computed per request; it is not a database
column. It must not be confused with `isActive`, the persisted administrative
state. A registered but disconnected device is `isActive: true, isOnline: false`.

`lastConnectedAt` and `lastDisconnectedAt` are always `null` on creation: the
device has never connected. See [Presence timestamps](#presence-timestamps).
`diagnostics` is also `null`: the device has never published diagnostics. See
[Device diagnostics](#device-diagnostics).

## GET /devices

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
All devices that are not deleted, newest first (`createdAt DESC`). Each row carries
its current `isOnline`.

Request:
No body.

| Param | Type | Required | Constraints |
|---|---|---|---|
| `search` | string | no | 1–100 characters after trimming, once |

`GET /devices?search=akron` returns only the devices whose `name`, `alias` or `publicId`
contains the text, ignoring case and accents (`bascula` finds `Báscula`); `%` and `_` are
plain text. A search of only digits and separators (space, `-`, `.`) also matches the
`publicId` without its dashes: `384729142` finds `384-729-142`. It does **not** search
`manufacturer` or `model`. Same order and same objects; no match is `200` with `[]`.

Without `search` the response is the whole list, as always. The search is optional: a
client that already holds the list can filter it itself by the same three fields.

Response 200:

```json
[
  {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "publicId": "384-729-142",
    "name": "Tablet Tolva 01",
    "alias": "Balanza Planta Norte",
    "manufacturer": "Samsung",
    "model": "SM-X210",
    "androidVersion": "14",
    "appVersion": "1.0.0",
    "isActive": true,
    "isOnline": true,
    "lastConnectedAt": "2026-03-12T07:58:41.512Z",
    "lastDisconnectedAt": "2026-03-11T18:02:13.087Z",
    "diagnostics": {
      "appVersion": "1.4.0",
      "appBuildNumber": "42",
      "batteryLevel": 78,
      "isCharging": true,
      "reportedAt": "2026-03-12T07:58:44.903Z"
    },
    "createdAt": "2026-03-11T09:14:02.000Z",
    "updatedAt": "2026-03-11T09:20:31.000Z"
  }
]
```

Errors:

```text
400 — search is empty, longer than 100 characters, repeated or has a null character.
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
```

Notes:
Presence is held in memory by the backend instance that serves the request, so
with more than one instance a device connected elsewhere would read as
`isOnline: false`. Single-instance deployment is the current assumption.

Every change of a device's `isOnline` is announced on `/technicians` with
`device:presence-updated` (payload `{ deviceId }` only), so a console that shows
this list re-reads it on that event — see [REALTIME.md](REALTIME.md). The event
is only a trigger: this response is the source of truth. A `GET` issued on
receipt already carries the new `isOnline` and the `lastConnectedAt` /
`lastDisconnectedAt` of that transition.

The list is one database read, whatever the number of devices: `isOnline`, the
presence timestamps and `diagnostics` add no query per device.

`diagnostics` (the last diagnostics the tablet published) is described in
[Device diagnostics](#device-diagnostics). It has no realtime event:
`device:presence-updated` is not emitted when it changes.

## Presence timestamps

Every device object of this group (`POST /devices`, `GET /devices`,
`GET /devices/:id`, `PATCH /devices/:id`) carries two persisted presence
timestamps:

| Field | Type | Meaning |
|---|---|---|
| `lastConnectedAt` | ISO 8601 string, UTC, or `null` | The last time the backend **accepted** an authenticated `/devices` Socket.IO connection of the device. |
| `lastDisconnectedAt` | ISO 8601 string, UTC, or `null` | The last time the backend **detected the end** of the device's presence (`ONLINE -> OFFLINE`). |

They are stored in PostgreSQL and survive a backend restart. They are added to
the existing object: no field was removed or renamed, and `isOnline`,
`isActive` and `updatedAt` keep their meaning.

When each one is written:

```text
lastConnectedAt     every authenticated socket the backend accepts and registers
                    in presence: the first one (OFFLINE -> ONLINE) and also a
                    second simultaneous one (the device was already ONLINE)
lastDisconnectedAt  the device's LAST socket goes away, whatever the cause:
                      the app or the OS closes the connection
                      the network is lost and the heartbeat detects it
                      PATCH /devices/:id with isActive: false
                      successful POST /device-enrollment/activate (re-enrollment)
```

Never written:

```text
on an Engine.IO ping/pong, a signaling message (remote-session:join, webrtc:*)
  or any remote-control command
on a REST call of the device (login, check-status, support requests...)
on a rejected handshake: no or invalid token, revoked credential, deactivated
  or unknown device, device revoked while its handshake was in flight
when one socket closes and another one of the same device is still connected
on the late disconnect of a socket that was already removed
```

How to read them:

| `isOnline` | Timestamps | Meaning |
|---|---|---|
| `false` | both `null` | Never connected since this field exists. Devices created before this version start with `null` even if they had connected earlier. |
| `true` | `lastConnectedAt` set | Connected now. `lastConnectedAt` is the most recently accepted socket, which is not necessarily the start of the current online period: a reconnection whose new socket arrives before the old one is dropped keeps the device `ONLINE` and moves `lastConnectedAt`. |
| `false` | `lastDisconnectedAt >= lastConnectedAt` | Disconnected. Its last presence ended at `lastDisconnectedAt`. |
| `false` | `lastDisconnectedAt` `null` or earlier than `lastConnectedAt` | Disconnected, but the end of its last presence was **not** recorded: the backend process stopped without closing the sockets (see below). The device was last accepted at `lastConnectedAt`; when it actually left is unknown. |

* `lastDisconnectedAt` is the time of **detection**, not of the drop. A clean
  close is detected immediately; a connection the network silently stopped
  delivering is detected by the heartbeat, up to `pingInterval + pingTimeout`
  (20 s by default) after the drop. The backend does not know when the tablet
  really stopped answering and does not try to guess it.
* No reason is stored: these fields do not say whether the device disconnected,
  lost its network, was deactivated or was re-enrolled.
* There is no "last seen" field. Knowing the last moment a connected device was
  heard would require writing on every heartbeat, which the backend
  deliberately does not do. While the device is `ONLINE`, `isOnline: true` is
  the only live signal.
* `updatedAt` does **not** change when a device connects or disconnects: it
  still means the last edit of the device record.
* Clients cannot set either field: `PATCH /devices/:id` rejects them with `400`.

Consistency:

* Each field only moves forward. The instant is taken by the backend at the
  transition and written with a conditional `UPDATE` (`column IS NULL OR
  column < instant`), so a late or retried write never replaces a more recent
  value, and connecting/disconnecting writes do not overwrite each other.
* The write is done in the background and never blocks or rejects a connection.
  The instance that observed the transition answers the most recent of the
  stored value and the instant it observed, so a `GET` right after
  `device:presence-updated` is up to date even if PostgreSQL has not confirmed
  the write yet.
* If PostgreSQL rejects the write it is retried after 1 s and after 5 s, with
  the same instant. If it still fails, this backend instance keeps answering the
  observed value until it restarts; after a restart the older persisted value
  is returned again.

Backend restart:

* The persisted timestamps survive. `isOnline` is rebuilt from the sockets that
  reconnect to the new process: every device reads `isOnline: false` until it
  reconnects, which writes a new `lastConnectedAt`.
* When the application is closed in an orderly way (`SIGTERM` or `SIGINT`: a
  deployment, `systemctl restart`), Socket.IO closes every socket first, their
  `lastDisconnectedAt` are written, and the database connection is closed only
  after those writes finish.
* If the process ends **without** closing its sockets (crash, `SIGKILL`, power
  loss), no `lastDisconnectedAt` is written for the devices that were
  connected. The backend does not reconcile this at startup and never invents a
  disconnection time: those devices show the last row of the table above.

Single-instance deployment is assumed, as for `isOnline`.

The device object embedded in support requests (`GET /support-requests`,
`GET /support-requests/:id`) and in remote sessions does **not** carry these
fields.

PostgreSQL schema: the two columns are `timestamp` (without time zone, like
every other date of the schema) and nullable. Outside production, where
`synchronize` is on, the first start of that version runs exactly the following.
In production the backend never changes the schema, so a migration has to do it
first:

```sql
ALTER TABLE "devices" ADD "lastConnectedAt" TIMESTAMP
ALTER TABLE "devices" ADD "lastDisconnectedAt" TIMESTAMP
```

No other table, column or index changes; existing rows keep their data and get
`null` in both columns. Adding a nullable column without a default does not
rewrite the table.

## Device diagnostics

Every device object of this group (`POST /devices`, `GET /devices`,
`GET /devices/:id`, `PATCH /devices/:id`) carries `diagnostics`: the last basic
diagnostics **the tablet itself** published with
[POST /device/diagnostics](#post-devicediagnostics).

```json
"diagnostics": {
  "appVersion": "1.4.0",
  "appBuildNumber": "42",
  "batteryLevel": 78,
  "isCharging": true,
  "reportedAt": "2026-12-11T13:45:00.000Z"
}
```

| Field | Type | Meaning |
|---|---|---|
| `diagnostics` | object or `null` | `null`: the backend never accepted a diagnostics publication from this device. Every device created before this version starts with `null`, and so does every device until it publishes. |
| `diagnostics.appVersion` | string or `null` | App version the installed app reported (`versionName`). `null`: never reported. |
| `diagnostics.appBuildNumber` | string or `null` | Build number the installed app reported, as text (`versionCode` on Android). `null`: never reported. |
| `diagnostics.batteryLevel` | integer 0–100 or `null` | Battery percentage. `null`: never reported. |
| `diagnostics.isCharging` | boolean or `null` | The device was charging. `null`: never reported. |
| `diagnostics.reportedAt` | ISO 8601 string, UTC | The last time the backend **received and accepted** a diagnostics publication of the device. Never `null` inside the object. |

How to read it:

* Each field is the last value received **for that field**, not necessarily in
  the same publication as the others: a partial publication only replaces what
  it carries. Inside the object, `null` means "never reported", not "unknown
  now".
* It is informative only. It authorizes nothing, and `reportedAt` is the
  backend's reception time, not the tablet's clock.
* `reportedAt` does **not** say the device is connected — `isOnline` does. A
  device can have recent diagnostics and be `isOnline: false`.
* It is persisted: it survives backend restarts, a deactivation and a
  re-enrollment (the last values stay visible; a re-enrolled device updates them
  with its new token).
* The top-level `appVersion` is a **different** field: the version declared at
  activation (`POST /device-enrollment/activate`) or edited by an admin.
  Diagnostics never change it. For "which version is installed now", use
  `diagnostics.appVersion` when it is not `null`.
* It is read-only for the API: `POST /devices` and `PATCH /devices/:id` reject
  `diagnostics` and every `diagnostics*` column name with `400`. Only the device
  writes it, with its own Device JWT.
* Publishing diagnostics does not change `updatedAt`, `isOnline`,
  `lastConnectedAt` or `lastDisconnectedAt`.
* Who can read it does not change: the same `admin`/`tecnico` roles as the rest
  of the object. No public endpoint exposes it, and it carries no credential,
  token or socket id.
* `GET /devices` is still one database read.
* The device object embedded in support requests and in remote sessions does
  **not** carry it.

No realtime event: a diagnostics publication emits nothing on `/technicians` —
in particular, **not** `device:presence-updated`. A console reads `diagnostics`
through `GET /devices` / `GET /devices/:id`: when it loads the screen, when it
already re-reads on `device:presence-updated`, and on a manual refresh. A
publication the tablet sends right after connecting may therefore show only on
the console's next read.

PostgreSQL schema: five nullable columns on `devices` and one check constraint.
Outside production the first start of that version runs exactly the following; in
production a migration has to do it first:

```sql
ALTER TABLE "devices" ADD "diagnosticsAppVersion" text
ALTER TABLE "devices" ADD "diagnosticsAppBuildNumber" text
ALTER TABLE "devices" ADD "diagnosticsBatteryLevel" smallint
ALTER TABLE "devices" ADD "diagnosticsIsCharging" boolean
ALTER TABLE "devices" ADD "diagnosticsReportedAt" TIMESTAMP
ALTER TABLE "devices" ADD CONSTRAINT "CHK_devices_diagnostics_battery_level" CHECK ("diagnosticsBatteryLevel" BETWEEN 0 AND 100)
```

No other table, column or index changes and nothing is dropped. Existing rows
keep their data and get `null` in the five columns (so `diagnostics: null`).
Adding nullable columns without a default does not rewrite the table; the check
is validated once against the existing rows, which are all `null`. Later starts
run nothing. `diagnosticsReportedAt` is `timestamp` without time zone, like
every other date of the schema.

## GET /devices/:id

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Path params:

```text
id — device UUID
```

Response 200:
Same object as one element of `GET /devices`.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
404 — code DEVICE_NOT_FOUND: device not found, or deleted.
```

## GET /devices/:id/applications

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Path params:

```text
id — device UUID
```

Description:
The Balanzas Hook applications of one device, as its tablet last reported them with
[PUT /device/applications](#put-deviceapplications): which are installed and with
which version, which the tablet checked and did not find, and which it has no
information about. The names come from the backend's private catalog
([APPLICATION_CATALOG.md](APPLICATION_CATALOG.md)). The response **never** carries an
Android package id (`packageId`): those stay between the tablet and the backend.

Request:
No body, no query parameters.

Response 200 — the device has reported:

```json
{
  "status": "REPORTED",
  "reportedAt": "2026-12-23T15:04:12.345Z",
  "applications": [
    { "name": "AgroPen Hook", "state": "UNKNOWN", "versionName": null, "versionCode": null },
    { "name": "H1", "state": "UNKNOWN", "versionName": null, "versionCode": null },
    { "name": "Jaguar", "state": "NOT_DETECTED", "versionName": null, "versionCode": null },
    { "name": "Jaguar BLE", "state": "UNKNOWN", "versionName": null, "versionCode": null },
    { "name": "Jaguar BT", "state": "INSTALLED", "versionName": "3.4.1", "versionCode": "18" },
    { "name": "Platos Tester", "state": "UNKNOWN", "versionName": null, "versionCode": null },
    { "name": "ST Remoto", "state": "INSTALLED", "versionName": "5.1.1", "versionCode": "53" },
    { "name": "ST7 Mixers", "state": "UNKNOWN", "versionName": null, "versionCode": null },
    { "name": "X1", "state": "UNKNOWN", "versionName": null, "versionCode": null }
  ]
}
```

(A tablet whose Asistencia remota checks three applications: two installed, one not
found, and no information about the others. The example is shortened: the real response
carries one entry per catalog application.)

Response 200 — the device never reported:

```json
{
  "status": "NEVER_REPORTED",
  "reportedAt": null,
  "applications": [
    { "name": "AgroPen Hook", "state": "UNKNOWN", "versionName": null, "versionCode": null },
    { "name": "H1", "state": "UNKNOWN", "versionName": null, "versionCode": null }
  ]
}
```

(…one `UNKNOWN` entry per catalog application.)

| Field | Type | Meaning |
|---|---|---|
| `status` | `NEVER_REPORTED` or `REPORTED` | Whether the backend ever accepted an inventory from this device. |
| `reportedAt` | ISO 8601 string, UTC, or `null` | When the backend **received** the inventory shown: the last check. `null` only with `NEVER_REPORTED`. It is the backend's clock, not the tablet's, and it does not say the device is connected (that is `isOnline` in `GET /devices/:id`). |
| `applications` | array | **One entry per application of the catalog**, sorted by name, whether the device reported it or not. |
| `applications[].name` | string | Commercial name, from the catalog at the time of this request. Unique in the response: use it as the key. |
| `applications[].state` | `INSTALLED`, `NOT_DETECTED` or `UNKNOWN` | See below. |
| `applications[].versionName` | string or `null` | The installed version (`versionName` on Android), e.g. `"3.4.1"`. Only with `INSTALLED`; `null` there means the tablet did not know it. Always `null` otherwise. |
| `applications[].versionCode` | string or `null` | The build (`versionCode` on Android), as a decimal **string**, e.g. `"18"`. Same rules as `versionName`. |

How to read it:

| `status` | `state` | What to show |
|---|---|---|
| `NEVER_REPORTED` | every entry `UNKNOWN` | **No information**: the tablet never sent its applications (its Asistencia remota does not do it yet, or has not done it yet). It does **not** mean the tablet has none. |
| `REPORTED` | `INSTALLED` | Installed, with `versionName` (`versionCode`) when they are not `null`. |
| `REPORTED` | `NOT_DETECTED` | The tablet looked for it at `reportedAt` and did not find it. |
| `REPORTED` | `UNKNOWN` | **No information** about that application: the Asistencia remota of that tablet does not check it (an older version that knows fewer applications). Never show it as not installed. |

An **empty check** is `REPORTED` with no `INSTALLED` entry: the tablet checked and found
none of the applications it can check. It is not the same as `NEVER_REPORTED`.

Current data or a snapshot:

* The states and versions are a **snapshot**: the last inventory the backend accepted,
  taken at `reportedAt`. They are not live: an application installed or updated after
  that shows only when the tablet reports again.
* There is **no history**: every accepted inventory replaces the previous one entirely.
  An application that is not checked any more becomes `UNKNOWN`.
* The **names are current**: they come from the catalog when the request is served. A
  corrected name shows on every device at once; a new catalog application appears as
  `UNKNOWN` everywhere until each tablet reports it; one removed from the catalog
  disappears from the response.

What changes it, and what does not:

| Event | The inventory |
|---|---|
| The tablet disconnects, loses its network, the backend restarts | Kept |
| `PATCH /devices/:id` with `isActive: false` | Kept and readable here. The tablet cannot send a new one until it is enabled again |
| `DELETE /devices/:id` | This endpoint answers `404 DEVICE_NOT_FOUND`, like every other one for that device. The rows stay in PostgreSQL |
| Re-enrollment (`POST /devices/:id/enrollment` + activation on a tablet) | Kept, with its `reportedAt`, until the first inventory of the new installation replaces it entirely. Until then it describes the previous installation |
| A new accepted inventory | Replaced entirely |

Nothing else (support requests, remote sessions, diagnostics, presence) changes it, and
it changes none of them. It authorizes nothing.

No realtime event: an inventory arriving emits nothing on `/technicians`. Read this
endpoint when showing the device, and on a manual refresh.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated, or a Device JWT.
403 — Authenticated without role admin/tecnico.
404 — code DEVICE_NOT_FOUND: device not found, or deleted.
```

Notes:
`GET /devices` and `GET /devices/:id` do not carry the inventory: they are unchanged.
This endpoint is one database read.

PostgreSQL: two tables, `device_application_inventories` (one row per device that ever
reported: `reportedAt`) and `device_applications` (one row per package of that inventory:
`packageId`, `installed`, `versionName`, `versionCode`), both deleted in cascade only if
the device row itself were deleted. Outside production the first start of the version
creates them; production needs `migrations/20261223_device_application_inventory.up.sql`
first ([migrations/README.md](../migrations/README.md)).

## PATCH /devices/:id

```text
CLIENT: remote_control_web, admin only
```

Authentication:
User JWT — role: `admin`.

Description:
Updates the administrative fields of a device. Only the properties present in
the body are applied.

Path params:

```text
id — device UUID
```

Request:

```json
{
  "name": "Tablet Tolva 02",
  "alias": "Balanza Planta Sur"
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `name` | string | no | 1–100. See [Name, alias and publicId](#name-alias-and-publicid) |
| `alias` | string or `null` | no | Up to 60 characters, see [Alias rules](#alias-rules). `null` or blank: no alias |
| `manufacturer` | string | no | 1–100 |
| `model` | string | no | 1–100 |
| `androidVersion` | string | no | 1–50 |
| `appVersion` | string | no | 1–50 |
| `isActive` | boolean | no | — |

`id`, `publicId`, `isOnline`, `lastConnectedAt`, `lastDisconnectedAt`,
`diagnostics` (and any `diagnostics*` column name), `createdAt` and `updatedAt`
are server-controlled and are rejected by the validation pipe. Diagnostics are
written only by the device, through `POST /device/diagnostics`.

Response 200:
The updated device, same shape as `GET /devices/:id`.

Errors:

```text
400 — Validation failed, id is not a valid UUID, or a unique constraint was violated.
401 — Not authenticated.
403 — Authenticated without the admin role.
404 — code DEVICE_NOT_FOUND: device not found, or deleted (a deleted device is never
      enabled again).
500 — The database failed. Nothing was applied: the device keeps its previous
      state, no session was closed, no activation code was invalidated and no
      connection was cut. Retrying is safe.
```

Notes:
Setting `isActive: false` is a **revocation** of the device. When the request
answers `200` the revocation is complete:

1. In ONE transaction the device row is updated, every pending activation code
   of the device is invalidated **for good**, and every live remote session of
   the device (`CONNECTING` or `ACTIVE`) is closed with `endedBy: "SYSTEM"`; its
   support request becomes `COMPLETED`. Either all of that commits or nothing
   does. Historical `CLOSED` sessions are not touched.
2. After the commit, `remote-session:closed` (`endedBy: "SYSTEM"`) is emitted
   to both sides of each closed session, and then every open Socket.IO
   connection of the device is **force-closed**, so it also becomes
   `isOnline: false`. If the device was online, the technicians receive one
   `device:presence-updated` and its `lastDisconnectedAt` is recorded (already
   present in this response).
3. From that moment no handshake, `remote-session:join` or `webrtc:*` message
   of the device succeeds, including ones that were already in flight when the
   request arrived. See "Revocation" in [REALTIME.md](REALTIME.md).

Authorization is not left to expire with the Device JWT. A deactivated device
also stops passing `@DeviceAuth()`, so all its REST calls start failing with
`401`. Its credential is **not** revoked: setting `isActive: true` again lets
the same `deviceSecret` log in, but nothing of the previous sessions comes back.
A credential a re-enrollment revoked stays revoked.

Activation codes do not come back either: one issued before the deactivation answers
`401` even if the device is enabled again before it expires. To enroll the device,
generate another. (Until Backend Prompt 50 such a code worked again.)

Repeating `isActive: false` on an inactive device is harmless: no session is
closed and nothing is emitted. A body without `isActive: false` (changing the
name or the alias, for example) does not revoke anything, unless the device was already
inactive, in which case it is handled as above with nothing left to close.

When the edit changed at least one field, `device:updated` is emitted on `/technicians`
after the commit. Editing `name` or `alias` does not touch the device's connections, its
support requests or a live remote session.

`name: null` is accepted and leaves the device without an administrative name. This API
then answers `name: null`; the tablet receives its `publicId` instead (see
[The name the tablet receives](#the-name-the-tablet-receives)).

## POST /devices/:id/enrollment

```text
CLIENT: remote_control_web, admin only
```

Authentication:
User JWT — role: `admin`.

Description:
Generates the 6-digit activation code to type in the tablet, next to its
`publicId`. Issuing a new code **revokes every previous pending code** of that
device, so at most one is valid at any moment.

Path params:

```text
id — device UUID
```

Request:
No body.

Response 201:

```json
{
  "deviceId": "550e8400-e29b-41d4-a716-446655440000",
  "publicId": "384-729-142",
  "enrollmentCode": "418902",
  "expiresAt": "2026-03-11T09:44:02.000Z"
}
```

Errors:

```text
400 — id is not a valid UUID, or the device is not active and cannot be enrolled
      (also if it is deactivated while this request is being processed).
401 — Not authenticated.
403 — Authenticated without the admin role.
404 — code DEVICE_NOT_FOUND: device not found, or deleted (also if it is deleted
      while this request is being processed: no code is stored).
```

Notes:
`enrollmentCode` travels in clear text **once**, in this response only. The
backend stores a bcrypt hash of it. It cannot be read again; a lost code means
generating a new one.

The code expires 30 minutes after it is issued, is single-use, and is
invalidated after 5 failed activation attempts against it. Deactivating the device
also invalidates it, for good: see [PATCH /devices/:id](#patch-devicesid).

Generating, activating and deactivating the same device never overlap: each one waits
for the other and then sees its result. A code issued just before a deactivation is
invalidated by it, and a tablet that activates just before is left enrolled and
deactivated.

## DELETE /devices/:id

```text
CLIENT: remote_control_web, admin only
```

Authentication:
User JWT — role: `admin`.

Description:
Deletes a device that must not exist any more, for example one registered twice by
mistake instead of re-enrolling the tablet that already had a device. No other device is
affected. To stop a device for a while, disable it instead
([PATCH /devices/:id](#patch-devicesid) with `isActive: false`): **a deleted device
cannot be restored, enabled or enrolled again through the API.**

It is also a **revocation**: when the request answers `204`, nothing the tablet held
(credential, Device JWT, activation codes, sockets) authenticates any more.

It is a **logical deletion**: the row stays in PostgreSQL, marked as deleted, so the
history keeps pointing to it with its `publicId` and name. See
[What is deleted and what is kept](#what-is-deleted-and-what-is-kept-devices).

A device with a remote assistance in progress is **not** deleted: `409`.

Path params:

```text
id — device UUID
```

Request:
No body.

Response 204:
No body.

Errors, in the order they are checked:

```text
401 — Not authenticated. A Device JWT is never accepted here.
403 — Authenticated without the admin role.
400 — id is not a valid UUID.
404 — code DEVICE_NOT_FOUND: no device has that id, or it is already deleted.
409 — code DEVICE_ACTIVE_ASSISTANCE: the device has a remote session CONNECTING or
      ACTIVE, or one of its support requests was being changed at that very moment.
      Nothing was applied.
500 — The database failed: nothing was applied (the device stays enabled, with its
      credential, its codes, its support requests and its connections). Retrying is
      safe.
500 — code DEVICE_REVOCATION_INCOMPLETE: the device WAS deleted, but disconnecting it
      in realtime did not finish. Repeat the request (see Notes).
```

Exact bodies of the errors with a code. Clients branch on `code`; `message` is not part
of the contract.

```json
{ "statusCode": 404, "code": "DEVICE_NOT_FOUND", "message": "Device not found", "error": "Not Found" }
```

```json
{ "statusCode": 409, "code": "DEVICE_ACTIVE_ASSISTANCE", "message": "The device has a remote assistance in progress; end it before deleting the device", "error": "Conflict" }
```

```json
{ "statusCode": 500, "code": "DEVICE_REVOCATION_INCOMPLETE", "message": "The device was deleted, but realtime revocation could not be fully applied. Repeat the request.", "error": "Internal Server Error" }
```

`409 DEVICE_ACTIVE_ASSISTANCE`: end the assistance first (the technician finishes it,
the tablet closes it, or the backend closes it with `SYSTEM`) and repeat. The same code
answers, rarely, when one of the device's support requests is being changed by another
request at that very moment (a session being created, the tablet cancelling): repeating
after a moment gives the real answer. Support requests that are only open (`WAITING`,
`ASSIGNED`, `ACCEPTED` without a session) do **not** block the deletion: they are
cancelled by it.

Notes:
A `204` is only sent when all of this is done, in this order:

1. In ONE transaction:
   - the device row is locked (the lock of the deactivation, the enrollment, the
     activation, the diagnostics and the support requests the tablet opens, so none of
     them overlaps with the deletion);
   - a remote session `CONNECTING` or `ACTIVE` of the device: `409`, nothing applied;
   - its open support requests (`WAITING`, `ASSIGNED`, `ACCEPTED`) become `CANCELLED`,
     with `closedAt` set. `technicianId`, `assignedAt` and `respondedAt` are kept;
   - every pending activation code is invalidated for good, and the credential is
     revoked;
   - the device is marked deleted and `isActive` becomes `false`.

   Either all of that commits or nothing does.
2. After the commit: `support-request:queue-updated` for a cancelled `WAITING` request,
   `support-request:updated` to the technician of a cancelled `ASSIGNED`/`ACCEPTED` one,
   and then every open Socket.IO connection of the device is **force-closed**.
   Handshakes and messages already in flight are refused. If the device was online, the
   technicians receive one `device:presence-updated`. See "Device deletion" in
   [REALTIME.md](REALTIME.md#device-deletion).

After the `204`:

* the tablet is disconnected (`io server disconnect`); a new handshake answers
  `connect_error` with `DEVICE_AUTH_UNAUTHORIZED`, and every REST call with its Device
  JWT answers `401`;
* `POST /device-auth/login` with its `deviceSecret` answers
  `401 DEVICE_CREDENTIAL_REJECTED`, for good: the tablet treats it as a lost enrollment,
  as it already does, and can be enrolled into another device;
* `POST /device-enrollment/activate` with any code issued for it answers `401`;
* `GET /devices` does not list it, and its id answers `404 DEVICE_NOT_FOUND` on
  `GET /devices/:id`, `PATCH /devices/:id`, `POST /devices/:id/enrollment` and `DELETE`;
* its `publicId` is never given to another device;
* a `POST /support-requests` the tablet sent while the deletion was running waits for it
  and answers `401`; no open request of the deleted device is left behind.

### What is deleted and what is kept (devices)

| | |
|---|---|
| The device row | Kept, marked deleted and inactive: `id`, `publicId`, name, alias, technical data and timestamps stay. No administrative endpoint returns it any more |
| Credential and activation codes | Kept as rows, revoked: none authenticates again |
| Closed remote sessions | Kept, untouched. `GET /remote-sessions/history` keeps returning them with `device: { id, publicId, name, alias }` (the last values it had: nobody can edit them any more), and the `deviceId` filter still works |
| Support requests | Open ones: `CANCELLED`. Terminal ones are not touched and keep appearing in `GET /support-requests`, with their `device` block |
| Application inventory | Kept in PostgreSQL, not readable: `GET /devices/:id/applications` answers `404 DEVICE_NOT_FOUND` |

Nothing is removed from PostgreSQL and no other device is affected.

Duplicated device, the case this endpoint exists for:

1. On the device that has to stay, generate a code
   ([POST /devices/:id/enrollment](#post-devicesidenrollment)) and activate the tablet
   with it.
2. Delete the duplicate. If the tablet was still enrolled in the duplicate, it gets
   `DEVICE_CREDENTIAL_REJECTED` and goes back to its enrollment screen, where step 1 can
   be done afterwards.

Concurrency:

* A session being created and the deletion of its device: whichever reaches the device
  first decides. The session is created and the `DELETE` answers
  `409 DEVICE_ACTIVE_ASSISTANCE`; or the deletion wins, its support request is
  `CANCELLED` and `POST /remote-sessions` answers `409`. A live session never remains on
  a deleted device.
* Two admins deleting the same device at the same time: one `204`, the other
  `404 DEVICE_NOT_FOUND`.
* A deletion and a deactivation, an enrollment code or an activation of the same device
  wait for each other on its row.

After `500 DEVICE_REVOCATION_INCOMPLETE`:
the device is already deleted. Repeating the `DELETE` deletes nothing again: it closes the
connections again and answers `404 DEVICE_NOT_FOUND` once that is complete (or `500` with
the same code again if it fails again).

What `remote_control_web` should do with each answer:

```text
204                             remove the device from the list (or read GET /devices again).
404 DEVICE_NOT_FOUND            it does not exist any more: reload the list.
409 DEVICE_ACTIVE_ASSISTANCE    an assistance is in progress: say so; offer to repeat once it ends.
400, 401, 403                   as on any administrative endpoint.
500 DEVICE_REVOCATION_INCOMPLETE the device is deleted; offer to repeat.
500 without a code              nothing changed; retrying is safe.
```

Every deletion is logged on the server with the time, the id of the device, the id of the
admin and those of the cancelled requests. Never the secret, a code, a hash or a token.

---

# Device enrollment — Device

## POST /device-enrollment/activate

```text
CLIENT: remote_control_device
```

Authentication:
Public endpoint.

Description:
The tablet exchanges its `publicId` plus the activation code for a permanent
`deviceSecret`. This is the moment the device gets its own identity; it never
uses technician credentials.

The tablet may also send its technical information here; the fields present are
written onto the device record.

Request:

```json
{
  "publicId": "384-729-142",
  "code": "418902",
  "manufacturer": "Samsung",
  "model": "SM-X210",
  "androidVersion": "14",
  "appVersion": "1.0.0"
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `publicId` | string | yes | `XXX-XXX-XXX`, digits only (`/^\d{3}-\d{3}-\d{3}$/`) |
| `code` | string | yes | exactly 6 digits (`/^\d{6}$/`) |
| `manufacturer` | string | no | 1–100 |
| `model` | string | no | 1–100 |
| `androidVersion` | string | no | 1–50 |
| `appVersion` | string | no | 1–50 |

No other field is accepted — `id`, `name`, `alias` and `isActive` in particular are
not settable here. The device sets its alias afterwards, with
[PUT /device/alias](#put-devicealias).

Response 200:

```json
{
  "activated": true,
  "deviceId": "550e8400-e29b-41d4-a716-446655440000",
  "publicId": "384-729-142",
  "name": "Tablet Tolva 01",
  "alias": "Balanza Planta Norte",
  "deviceSecret": "<opaque base64url secret>"
}
```

Errors:

```text
400 — Validation failed (bad publicId format, code not 6 digits, unknown field).
401 — Activation rejected.
429 — code AUTH_RATE_LIMITED: too many attempts from this address. The code was
      not checked and loses no attempt. See Public endpoints and attempts.
```

Notes:
`alias` is the one the device already had, or `null`: a re-enrollment keeps it.

`deviceSecret` is delivered **once and only here**. The tablet must persist it
in secure storage; if it is lost the device has to be enrolled again. The
backend keeps only a hash of it and never returns it again.

`401` is deliberately undifferentiated: unknown `publicId`, inactive device,
wrong code, expired code, invalidated code and already-used code all answer
identically, so guessing cannot be used to probe the system.

A successful activation on a device that already had a credential is a
**re-enrollment**, and therefore a revocation of the previous credential:

* in the same transaction that revokes it and issues the new one, every live
  remote session of the device is closed with `endedBy: "SYSTEM"` (the user
  authorized it from the previous installation) and its support request becomes
  `COMPLETED`;
* after the commit, `remote-session:closed` is emitted to both sides and every
  open Socket.IO connection of the device is **force-closed**;
* handshakes and signaling messages that were in flight with the previous
  credential are refused (`DEVICE_AUTH_UNAUTHORIZED` / `UNAUTHORIZED`), and that
  credential no longer logs in (`401 DEVICE_CREDENTIAL_REJECTED`).

The tablet reconnects with the Device JWT obtained from the new
`deviceSecret`. Credentials of other devices are never affected.

### The name the tablet receives

In the three responses that identify the device to the tablet (this one,
`POST /device-auth/login` and `GET /device-auth/check-status`) `name` is **always a
non-empty string**: the administrative name or, when the device has none, its
`publicId`. Android apps up to 1.1.0 cannot read these responses with `name: null`; here
that happened with the code already used and the `deviceSecret` lost. It is a value to
show, nothing is stored: `GET /devices` keeps answering `name: null`.

---

# Device authentication — Device

## POST /device-auth/login

```text
CLIENT: remote_control_device
```

Authentication:
Public endpoint. The device credential is what authorizes the call.

Description:
Exchanges the permanent `deviceSecret` for a Device JWT.

Request:

```json
{
  "deviceId": "550e8400-e29b-41d4-a716-446655440000",
  "deviceSecret": "<opaque base64url secret>"
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `deviceId` | string | yes | UUID |
| `deviceSecret` | string | yes | 32–200 chars, `[A-Za-z0-9_-]` only |

`publicId` is not accepted here: it does not authenticate.

Response 200:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "publicId": "384-729-142",
  "name": "Tablet Tolva 01",
  "alias": "Balanza Planta Norte",
  "isActive": true,
  "token": "<device jwt>"
}
```

Errors:

```text
400 — Validation failed. No `code` field.
401 — DEVICE_CREDENTIAL_REJECTED: the backend refused the device credential.
429 — AUTH_RATE_LIMITED: too many attempts from this address. The credential
      was not checked. See Public endpoints and attempts.
500 — Unexpected server error, including the database being unreachable,
      timing out or failing a query. No `code` field.
```

Response 401 (confirmed rejection), exact body:

```json
{
  "statusCode": 401,
  "code": "DEVICE_CREDENTIAL_REJECTED",
  "message": "Invalid device credentials",
  "error": "Unauthorized"
}
```

`code` is the contract. `statusCode`, `message` and `error` are the same values
this endpoint returned before `code` existed and are kept for compatibility;
clients should not match on `message`.

When `DEVICE_CREDENTIAL_REJECTED` is sent — only after the database answered
and the backend checked the credential against it:

```text
unknown deviceId
device exists but isActive = false (a deleted device is always inactive)
device has no unrevoked credential
deviceSecret does not match the active credential, including a secret from a
credential that a re-enrollment has since replaced
```

All of these answer the same body on purpose. The response never says which one
happened and never contains the device, the secret or its hash.

When it is **not** sent:

```text
400   validation failure (bad UUID, bad secret format, unknown field)
429   too many attempts — the credential was not checked
500   PostgreSQL unreachable, connection timeout, failed query,
      or any unexpected exception — the credential was not checked
any   errors from every other endpoint, including a 401 from
      GET /device-auth/check-status or any other @DeviceAuth() route
```

What the tablet can conclude:

```text
401 with code DEVICE_CREDENTIAL_REJECTED   the backend refused this credential
                                           now
401 without that code                      not a confirmed rejection; nothing
                                           can be concluded about the stored
                                           credential
429, 5xx, timeout, no response             not a rejection
```

In none of the non-`200` cases is the tablet authenticated: holding a stored
credential never authorizes anything by itself, only a Device JWT from a `200`
does.

A confirmed rejection is not necessarily permanent. Because the reasons are not
disclosed, the tablet cannot tell a replaced credential (re-enrollment needed)
from a deactivated device: if an admin reactivates the device, the **same**
credential is accepted again. A deleted device (`DELETE /devices/:id`) never comes
back: its credential is revoked and the device cannot be enabled again.

The code is an application signal, not a proof of origin — see
[Application error codes](#application-error-codes).

Notes:
A `200` does not depend on anything the client stored: the backend re-checks
the device and the active credential on every login.

The returned token is the credential for every `@DeviceAuth()` route and for the
`/devices` Socket.IO namespace. It expires after `DEVICE_JWT_EXPIRES_IN`
(default `24h`); when it does, the tablet calls this endpoint again with the
stored `deviceSecret`.

## GET /device-auth/check-status

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
Validates the current Device JWT and returns the authenticated device.

Request:
No body.

Response 200:

```json
{
  "id": "550e8400-e29b-41d4-a716-446655440000",
  "publicId": "384-729-142",
  "name": "Tablet Tolva 01",
  "alias": "Balanza Planta Norte",
  "isActive": true
}
```

Errors:

```text
401 — Token missing, invalid, expired or of the wrong type; device deactivated;
      credential revoked by a re-enrollment.
```

This `401` never carries `code: DEVICE_CREDENTIAL_REJECTED`. It says the Device
JWT is not accepted; the tablet renews it through `POST /device-auth/login`, and
only that endpoint can confirm the permanent credential is refused.

Notes:
Unlike `GET /auth/check-status`, this endpoint does **not** renew the token.
There is no `token` field in the response. Renewal is done through
`POST /device-auth/login`.

---

# Device diagnostics — Device

Mounted under `/device/diagnostics` and protected with `@DeviceAuth()`. The
device and the credential always come from the Device JWT; the body accepts no
identifier.

## POST /device/diagnostics

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT. A User JWT (technician or admin) is rejected with `401`.

Description:
The tablet publishes its basic diagnostics: installed app version and build,
battery level and charging state. The backend keeps only the **last known value
of each field** for the authenticated device, stamps the time it received the
publication, and shows it to technicians in the `diagnostics` object of
`GET /devices` and `GET /devices/:id` (see [Device diagnostics](#device-diagnostics)).
There is no history.

It is informative only. It authorizes nothing, does not change presence
(`isOnline`, `lastConnectedAt`, `lastDisconnectedAt`), remote sessions or support
requests, and emits no Socket.IO event.

Request:

```json
{
  "appVersion": "1.4.0",
  "appBuildNumber": "42",
  "batteryLevel": 78,
  "isCharging": true
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `appVersion` | string or `null` | no | 1–64 characters of one-line printable text: no control or format characters (Unicode `\p{C}`, which includes bidi overrides and zero-width characters), no line separators, no leading or trailing whitespace. SemVer is **not** required: `1.4`, `1.4.0-beta.2+7` and `2026.12 beta` are valid. |
| `appBuildNumber` | string or `null` | no | 1–32 characters from `0-9 A-Z a-z . _ + -`. A **string**: a JSON number (`42`) is rejected. |
| `batteryLevel` | integer or `null` | no | 0–100. `78.5`, `"78"`, `-1` and `101` are rejected. |
| `isCharging` | boolean or `null` | no | JSON `true` / `false` only. `"true"`, `1` and `0` are rejected. |

Every field is a *reading*:

```text
absent        no reading in this publication: the stored value is kept
null          same as absent: the stored value is kept. null NEVER clears a value
a value       replaces the stored value of that field
```

At least one field must carry a value: `{}`, or a body whose fields are all
`null`, answers `400`.

There is no implicit conversion: the strings `"78"` and `"true"` are not a
battery level or a boolean. Any property that is not in the table makes the
whole request fail with `400` — including `deviceId`, `publicId`,
`credentialId`, `deviceSecret`, `token` or a client timestamp such as
`reportedAt`. A body that is not a JSON object is also `400`.

With Flutter on Android, `package_info_plus` gives `version` (the
`versionName`, e.g. `"1.4.0"`) for `appVersion` and `buildNumber` (the
`versionCode` as a decimal string, e.g. `"42"`) for `appBuildNumber`. Send
`buildNumber` as the string it already is: the backend stores it as text and
never compares it numerically.

Response 200 — stored:

```json
{
  "applied": true,
  "diagnostics": {
    "appVersion": "1.4.0",
    "appBuildNumber": "42",
    "batteryLevel": 78,
    "isCharging": true,
    "reportedAt": "2026-12-11T13:45:00.000Z"
  }
}
```

`diagnostics` is what is stored after this publication, the same object the
technicians read. A field the device never reported is `null`.

Response 200 — superseded:

```json
{
  "applied": false,
  "diagnostics": {
    "appVersion": "1.4.0",
    "appBuildNumber": "42",
    "batteryLevel": 77,
    "isCharging": true,
    "reportedAt": "2026-12-11T13:45:00.120Z"
  }
}
```

`applied: false` means **nothing of this publication was stored**, because the
backend had already stored a publication it received **later** (see Ordering
below); `diagnostics` is that newer stored state. It is not an error and must
not be retried.

Errors:

```text
400 — A field failed validation, an unknown property was sent, or no field
      carries a value.
401 — Device JWT missing, invalid, expired or of the wrong type; a User JWT;
      device deactivated; credential revoked by a re-enrollment. Also when the
      deactivation or re-enrollment was confirmed while this request was
      waiting to write: nothing was stored.
429 — code DEVICE_DIAGNOSTICS_RATE_LIMITED: too many publications from this
      device. Nothing was stored.
500 — The backend could not confirm the write (PostgreSQL unavailable or
      failing, also while checking the token). Treat it as not stored;
      publishing again is safe.
```

Only a `200` was processed, and only `applied: true` stored something.

The `401` carries no `code` and is handled like on every other Device JWT route:
renew the token through `POST /device-auth/login`, the only endpoint that can
confirm the permanent credential is refused (`DEVICE_CREDENTIAL_REJECTED`).

`429` body:

```json
{
  "statusCode": 429,
  "code": "DEVICE_DIAGNOSTICS_RATE_LIMITED",
  "message": "Too many diagnostics reports",
  "error": "Too Many Requests",
  "retryAfterSeconds": 6
}
```

`retryAfterSeconds` (integer, at least `1`) is when the next publication would be
accepted. There is no `Retry-After` header.

Notes:

Identity. The device that is updated is the one of the Device JWT (`sub`), and
the write is authorized by the credential of that token. Nothing in the URL or
the body can point at another device.

`reportedAt`:

* is taken from the **backend's clock** when it starts processing the
  authenticated request. The tablet's clock is never used, and the body cannot
  carry a time;
* means *the last time the backend received and accepted a diagnostics
  publication of this device*;
* does not mean the device is connected now, and is never used to authorize a
  session or anything else;
* moves on every accepted publication, even when every value is identical to
  the stored one (repeating a publication is safe).

Ordering and concurrency:

* Publications of the same device are serialized on its database row. The order
  that counts is the **reception time**: a publication is stored only if the
  stored `reportedAt` is not later than its own reception time.
* A request received earlier that reaches the database later (it waited for the
  row, the network delayed it, the client retried) is discarded **whole** with
  `applied: false`: none of its fields are stored, not even the ones the newer
  publication did not carry. The next publication brings them.
* Two publications received in the same millisecond cannot be ordered; the one
  that writes last wins.

Revocation. The write re-checks the authorization when it writes, not only when
the request starts: inside its transaction it locks the device row
(`SELECT ... FOR NO KEY UPDATE`, the lock that deactivation and re-enrollment
take first) and then re-reads that the device is active and that the token's
credential is still the current one.

* A deactivation (`PATCH /devices/:id` with `isActive: false`) or a
  re-enrollment (`POST /device-enrollment/activate`) that committed before the
  publication got the row: `401`, nothing stored.
* A publication that got the row first is stored, and the revocation waits for
  it: it happened before the revocation completed.
* Once the revocation has answered `200`, no publication made with the
  deactivated device or the revoked credential stores anything.
* Revocation does not erase the stored diagnostics.

Expected frequency (contract for `remote_control_device`):

* publish after every successful `POST /device-auth/login`, and when a relevant
  value changes (battery level, charging state, app version after an update),
  with a client-side limit;
* do not publish on a timer, on Socket.IO heartbeats, per video frame or per
  remote-control command;
* the backend never asks for a publication: there is no event for it.

Server-side limit, per device: 10 publications in a burst, then one every 6 s.
It lives in the memory of the backend instance (a restart resets it). A device
following the rules above never reaches it; the first publication after a
reconnection is rejected only if that same device already sent more than 10 in
the last minute. On `429`, keep the latest reading and publish it after
`retryAfterSeconds` or with the next relevant change.

Failures. If PostgreSQL fails, the transaction is rolled back and the answer is
`500`. The error is logged without the driver's message, the query or its
parameters. The device's sockets, presence and remote sessions are not affected:
diagnostics are secondary information.

Limitations:

* only the last value of each field is kept; there is no history;
* Android version, manufacturer and model are not part of it: they are reported
  at activation (`POST /device-enrollment/activate`) and shown in the
  top-level fields of the device;
* the rate limit, like presence, assumes a single backend instance;
* the order relies on the backend clock: if the server clock were moved
  backwards, publications would be answered `applied: false` until the clock
  passes the stored `reportedAt` again.

---

# Device applications — Device

Mounted under `/device/applications` and protected with `@DeviceAuth()`. The device and
the credential always come from the Device JWT; the body accepts no identifier.

## PUT /device/applications

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT. A User JWT (technician or admin) is rejected with `401`.

Description:
The tablet reports which Balanzas Hook applications it has installed, among the ones its
version of Asistencia remota can check, and their versions. Each accepted inventory
**replaces** the previous one of the device entirely. Technicians read it with
[GET /devices/:id/applications](#get-devicesidapplications).

It is informative only. It authorizes nothing, does not change presence, remote sessions,
support requests, diagnostics or `updatedAt`, and emits no Socket.IO event.

Request:

```json
{
  "applications": [
    { "packageId": "com.dramirez.jaguar2", "installed": true, "versionName": "3.4.1", "versionCode": "18" },
    { "packageId": "com.dramirez.st.remoto", "installed": true, "versionName": "5.1.1", "versionCode": "53" },
    { "packageId": "com.dramirez.yaguar", "installed": false }
  ]
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `applications` | array of objects | yes | 1–100 entries. No `packageId` may appear twice. |
| `applications[].packageId` | string | yes | Android package name (`applicationId`): two or more segments separated by `.`, each starting with a letter and followed by letters, digits or `_`; at most 255 characters. **Must be in the backend catalog** (see below). |
| `applications[].installed` | boolean | yes | `true`: found installed. `false`: checked and not found. JSON `true` / `false` only. |
| `applications[].versionName` | string or `null` | no | Only with `installed: true`. 1–64 characters of one-line printable text, the same rule as `appVersion` in [POST /device/diagnostics](#post-devicediagnostics) (`"3.4.1"`, `"1.0.25-beta"`). Absent or `null`: unknown. |
| `applications[].versionCode` | string or `null` | no | Only with `installed: true`. A **string** of decimal digits without leading zeros, at most 19 (`"18"`); a JSON number (`18`) is rejected. Absent or `null`: unknown. |

What to send, every time:

* **One entry per package that this version of Asistencia remota declares** in its
  manifest (`<queries><package android:name="…"/></queries>`), and only those.
* For each: `PackageManager.getPackageInfo(packageId, 0)`. If it answers, `installed:
  true` with `versionName` (it may be `null` or empty on Android: send `null`, an empty
  string is rejected) and `versionCode`
  (`longVersionCode`, or `versionCode` before API 28, as a decimal string). If it throws
  `NameNotFoundException`, `installed: false` with no version.
* Never a package the version does not declare, a commercial name, a device id or a time.
  A package the version does not declare is shown to technicians as `UNKNOWN` ("no
  information"), which is the truth; leaving out one it **does** declare also makes it
  `UNKNOWN`.

Any property that is not in the table makes the whole request fail with `400`, including
`name`, `deviceId`, `publicId` or `reportedAt`. There is no implicit conversion:
`"true"` is not a boolean and `18` is not a `versionCode`.

The packages: only those of the backend's private catalog are accepted
([APPLICATION_CATALOG.md](APPLICATION_CATALOG.md)). The tablet is never sent the catalog;
each version of Asistencia remota carries the packages it checks, and every one of them
must be in the catalog when that version is released — see
[Coordination with Asistencia remota](APPLICATION_CATALOG.md#coordination-with-asistencia-remota).

Response 200 — stored:

```json
{
  "applied": true,
  "reportedAt": "2026-12-23T15:04:12.345Z"
}
```

`reportedAt` is the backend's reception time of this inventory, now the one technicians
see.

Response 200 — superseded:

```json
{
  "applied": false,
  "reportedAt": "2026-12-23T15:04:12.468Z"
}
```

`applied: false` means **nothing of this inventory was stored**, because the backend had
already stored one it received **later** (see Ordering below); `reportedAt` is the
reception time of that newer one. It is not an error and must not be retried.

Neither response carries packages, names or anything of the catalog.

Errors:

```text
400 — A field failed validation, an unknown property was sent, the list is empty
      or has more than 100 entries, a packageId is repeated, a version comes with
      installed: false, or the body is not a JSON object. Nothing was stored.
400 — code DEVICE_APPLICATIONS_UNKNOWN_PACKAGE: one or more packages are not in
      the backend catalog. Nothing was stored, not even the known ones.
401 — Device JWT missing, invalid, expired or of the wrong type; a User JWT;
      device deactivated or deleted; credential revoked by a re-enrollment. Also
      when the deactivation or re-enrollment was confirmed while this request was
      waiting to write: nothing was stored.
413 — The body is larger than 100 kB. 100 entries at their maximum sizes take
      less than 60 kB.
429 — code DEVICE_APPLICATIONS_RATE_LIMITED: too many inventories from this
      device. Nothing was stored.
500 — The backend could not confirm the write (PostgreSQL unavailable or
      failing). Treat it as not stored; sending it again is safe.
```

Only a `200` was processed, and only `applied: true` stored something.

`DEVICE_APPLICATIONS_UNKNOWN_PACKAGE` body:

```json
{
  "statusCode": 400,
  "code": "DEVICE_APPLICATIONS_UNKNOWN_PACKAGE",
  "message": "Unknown application packages",
  "error": "Bad Request",
  "unknownPackageIds": ["com.example.other"]
}
```

`unknownPackageIds` repeats the packages of **this request** that the catalog does not
have; it says nothing about the rest of the catalog. Sending the same inventory again
fails the same way: it is a mismatch between this build of Asistencia remota and the
backend, to be logged, not retried. The device's stored inventory stays as it was.

The `401` carries no `code` and is handled like on every other Device JWT route: renew the
token through `POST /device-auth/login`.

`429` body:

```json
{
  "statusCode": 429,
  "code": "DEVICE_APPLICATIONS_RATE_LIMITED",
  "message": "Too many application inventories",
  "error": "Too Many Requests",
  "retryAfterSeconds": 6
}
```

`retryAfterSeconds` (integer, at least `1`) is when the next inventory would be accepted.
There is no `Retry-After` header.

Notes:

Identity. The device whose inventory is replaced is the one of the Device JWT (`sub`),
and the write is authorized by the credential of that token. Nothing in the URL or the
body can point at another device.

Replace, not merge:

* the stored inventory becomes exactly this one: packages it does not carry are no longer
  known (`UNKNOWN`), whatever an earlier inventory said;
* sending the same inventory again is safe: it stores the same packages and moves
  `reportedAt`;
* `reportedAt` is taken from the **backend's clock** when it starts processing the
  authenticated request.

Ordering and concurrency:

* Inventories of the same device are serialized on its database row. An inventory is
  stored only if the stored one was not received **after** it. Since each one replaces
  the previous entirely, the result is always the **last one received**, whatever order
  they reach the database in.
* One received earlier that reaches the database later (it waited for the row, the
  network delayed it, the client retried) is discarded whole with `applied: false`.
* Two received in the same millisecond cannot be ordered; the one that writes last wins.
* A reader never sees half an inventory: the replacement is one transaction, and
  `GET /devices/:id/applications` reads it in one statement.

Revocation. As for diagnostics, the write re-checks the authorization when it writes:
inside its transaction it locks the device row (`SELECT ... FOR NO KEY UPDATE`, the lock
that deactivation, re-enrollment and deletion take first) and then re-reads that the
device is active and that the token's credential is still the current one.

* A deactivation, re-enrollment or deletion that committed before the inventory got the
  row: `401`, nothing stored.
* An inventory that got the row first is stored, and the revocation waits for it.
* Revocation does not erase the stored inventory.

Expected frequency (contract for `remote_control_device`):

* send after every successful `POST /device-auth/login`, and when the tablet learns that
  one of the packages it checks was installed, updated or removed, with a client-side
  limit;
* do not send on a timer, on Socket.IO heartbeats, per video frame or per remote-control
  command;
* the backend never asks for an inventory: there is no event for it.

Server-side limit, per device: 10 inventories in a burst, then one every 6 s, in the
memory of the backend instance (a restart resets it). On `429`, check again later and send
the latest result.

Older versions of Asistencia remota, which do not call this endpoint, are not affected:
their devices stay `NEVER_REPORTED`.

Failures. If PostgreSQL fails, the transaction is rolled back (the previous inventory
stays whole) and the answer is `500`. The error is logged without the driver's message,
the query or its parameters.

Limitations:

* only the last inventory is kept; there is no history;
* the rate limit, like presence, assumes a single backend instance;
* the order relies on the backend clock, as for diagnostics.

---

# Device alias — Device

Mounted under `/device/alias` and protected with `@DeviceAuth()`. The device and the
credential always come from the Device JWT; the body accepts no identifier.

## PUT /device/alias

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT. A User JWT (technician or admin) is rejected with `401`.

Description:
Sets, changes or removes the alias of the authenticated device. It cannot touch another
device nor any other field.

Request, to set or change it:

```json
{ "alias": "Balanza Planta Norte" }
```

Request, to remove it (`""` or only spaces do the same):

```json
{ "alias": null }
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `alias` | string or `null` | **yes** | See [Alias rules](#alias-rules): at most 60 characters after trimming, one printable line |

A body without `alias` is `400`, not a removal. So is any other property (`name`,
`publicId`, `deviceId`, `isActive`...).

Response 200: the alias as it was stored, already trimmed.

```json
{ "alias": "Balanza Planta Norte" }
```

Errors:

```text
400 — Validation failed. Nothing changed.
401 — Token missing, invalid, expired or of a user; device disabled or deleted;
      credential revoked by a re-enrollment, also while the request was running.
429 — code DEVICE_ALIAS_RATE_LIMITED: 10 changes in a burst, then one every 6 s, per
      device. Nothing changed. `retryAfterSeconds` says how long to wait.
500 — The database failed. Nothing changed; retrying is safe.
```

Notes:
There is no `GET`: the current alias comes in `POST /device-auth/login`,
`GET /device-auth/check-status` and `POST /device-enrollment/activate`. An admin can
change it too, and no event tells the tablet: read `check-status` when opening the
screen that shows or edits it.

Repeating the same request is safe. A change moves `updatedAt` and emits
`device:updated` to the technicians; sending the alias it already has does neither.

It does not affect presence, support requests or a live remote session: it can be used
during an assistance.

---

# Support requests — Device

Mounted under the `/support-requests` prefix and protected as a whole with
`@DeviceAuth()`. The device identity always comes from the Device JWT; no
endpoint in this group accepts a `deviceId`.

## POST /support-requests

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
The user of the tablet presses "request assistance". Creates a support request
in state `WAITING` for the authenticated device.

Request:
Empty body.

Response 201:

```json
{
  "id": "8f14e45f-ceea-4d3c-b4e2-2f4b3c9a1d77",
  "deviceId": "550e8400-e29b-41d4-a716-446655440000",
  "status": "WAITING",
  "technicianId": null,
  "technician": null,
  "createdAt": "2026-03-11T09:30:00.000Z",
  "assignedAt": null,
  "respondedAt": null,
  "closedAt": null
}
```

Errors:

```text
401 — Not authenticated as a device. Also when the device is deleted while this
      request is being processed: the request waits for the deletion and stores
      nothing.
403 — The device is inactive. `@DeviceAuth()` already rejects an inactive device
      with 401; this one answers when it is deactivated while this request is
      being processed (the request waits for the deactivation and stores nothing).
409 — The device already has an active support request.
```

Notes:
A device may have only one support request in an active state (`WAITING`,
`ASSIGNED`, `ACCEPTED`) at a time. The rule is enforced by a partial unique index
in PostgreSQL, not by a prior read, so two simultaneous requests cannot both
succeed.

After the request is stored, every technician and admin connected to
`/technicians` receives `support-request:queue-updated` over Socket.IO — see
[REALTIME.md](REALTIME.md). A `409` emits nothing. Delivery is best-effort and
never alters this response.

## GET /support-requests/current

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
Returns the active support request of the authenticated device. This is how the
tablet recovers state after a restart, a reconnection, or a missed Socket.IO
event.

Request:
No body.

Response 200 — with an active request:

```json
{
  "supportRequest": {
    "id": "8f14e45f-ceea-4d3c-b4e2-2f4b3c9a1d77",
    "deviceId": "550e8400-e29b-41d4-a716-446655440000",
    "status": "ASSIGNED",
    "technicianId": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    "technician": {
      "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "name": "Ana Torres"
    },
    "createdAt": "2026-03-11T09:30:00.000Z",
    "assignedAt": "2026-03-11T09:31:12.000Z",
    "respondedAt": null,
    "closedAt": null
  }
}
```

Response 200 — with none:

```json
{ "supportRequest": null }
```

Errors:

```text
401 — Not authenticated as a device.
```

Notes:
Having no active request is a normal situation and answers `200` with `null`,
not `404`. The client can therefore tell "no request" apart from "the call
failed".

Routing detail: this path is matched by the device controller, which is
registered before the technician controller that owns `GET /support-requests/:id`.
A technician token sent here gets `401`, not the request whose id is `current`.

## POST /support-requests/:id/accept

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
The user of the tablet authorizes the assigned technician to continue:
`ASSIGNED -> ACCEPTED`.

Path params:

```text
id — support request UUID
```

Request:
Empty body.

Response 200:
The updated support request, same shape as the `supportRequest` object above,
with `status: "ACCEPTED"` and `respondedAt` set.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated as a device.
404 — The request does not exist, or belongs to another device.
409 — The request is not in ASSIGNED.
```

Notes:
`ACCEPTED` only means the user authorized that technician. It does **not** create
a remote session; the technician still has to call `POST /remote-sessions`.

After the change is committed, the assigned technician receives
`support-request:updated` over Socket.IO — see [REALTIME.md](REALTIME.md).
Delivery is best-effort and never alters this response.

## POST /support-requests/:id/reject

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
The user refuses the assigned technician: `ASSIGNED -> REJECTED`. Terminal.

Path params:

```text
id — support request UUID
```

Request:
Empty body.

Response 200:
The updated support request with `status: "REJECTED"`, `respondedAt` and
`closedAt` set.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated as a device.
404 — The request does not exist, or belongs to another device.
409 — The request is not in ASSIGNED.
```

Notes:
After the change is committed, the assigned technician receives
`support-request:updated` over Socket.IO — see [REALTIME.md](REALTIME.md).
Delivery is best-effort and never alters this response.

## POST /support-requests/:id/cancel

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
The user withdraws the request. Allowed from `WAITING`, `ASSIGNED` and
`ACCEPTED`. Terminal (`CANCELLED`).

Path params:

```text
id — support request UUID
```

Request:
Empty body.

Response 200:
The updated support request with `status: "CANCELLED"` and `closedAt` set.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated as a device.
404 — The request does not exist, or belongs to another device.
409 — The request is already in a terminal state, OR remote assistance has
      already started and the remote session must be closed instead.
```

Notes:
Once a live `RemoteSession` exists for the request, cancelling is refused with
`409`. The tablet must call `POST /device/remote-sessions/:id/close`, which
closes the session and completes the request together. Both `409` cases share
the status code, so the client should re-read state
(`GET /support-requests/current`, `GET /device/remote-sessions/current`) rather
than parse the message.

When the request already had an assigned technician (`ASSIGNED` or `ACCEPTED`),
that technician receives `support-request:updated` over Socket.IO after the
commit — see [REALTIME.md](REALTIME.md). Cancelling a `WAITING` request has no
owner to notify; instead every technician and admin connected to `/technicians`
receives `support-request:queue-updated`, because the waiting queue changed.
Delivery is best-effort and never alters this response.

---

# Support requests — Web

Mounted under the `/support-requests` prefix and protected as a whole with
`@Auth(ValidRoles.admin, ValidRoles.tecnico)`.

## GET /support-requests

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
Support request queue, oldest first (`createdAt ASC`), so the longest-waiting
request is on top. Each row carries the device and its realtime `isOnline`;
when it changes, `device:presence-updated` is emitted on `/technicians` — see
[REALTIME.md](REALTIME.md).

Query params:

| Param | Type | Required | Values |
|---|---|---|---|
| `status` | enum | no | `WAITING`, `ASSIGNED`, `ACCEPTED`, `REJECTED`, `CANCELLED`, `COMPLETED` |

Without `status` every request is returned.

Response 200:

```json
[
  {
    "id": "8f14e45f-ceea-4d3c-b4e2-2f4b3c9a1d77",
    "deviceId": "550e8400-e29b-41d4-a716-446655440000",
    "status": "WAITING",
    "technicianId": null,
    "technician": null,
    "createdAt": "2026-03-11T09:30:00.000Z",
    "assignedAt": null,
    "respondedAt": null,
    "closedAt": null,
    "device": {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "publicId": "384-729-142",
      "name": "Tablet Tolva 01",
      "alias": "Balanza Planta Norte",
      "manufacturer": "Samsung",
      "model": "SM-X210",
      "isOnline": true
    }
  }
]
```

Errors:

```text
400 — status is not one of the enum values.
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
```

Notes:
An unknown `status` value is a `400`, not an empty list.

The `device` block is present only in the technician-facing responses; the
device-facing ones omit it, since the tablet already knows which device it is.

`technician` never exposes the account email or the roles — only `id` and `name`.

Requests of a deleted device, and requests a deleted technician handled, keep
appearing here with their `device` and `technician` blocks as they were: they are
history. Deleting a device or a technician never leaves one of its requests open:
the open ones become `CANCELLED`.

## GET /support-requests/:id

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Path params:

```text
id — support request UUID
```

Response 200:
One element with the same shape as `GET /support-requests`.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
404 — Support request not found.
```

Notes:
Not ownership-scoped: any `admin`/`tecnico` can read any support request.

## POST /support-requests/:id/assign

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
The technician presses "take request": `WAITING -> ASSIGNED`.

Path params:

```text
id — support request UUID
```

Request:
Empty body. `technicianId` is **not** accepted — the technician is the
authenticated user.

Response 200:
The updated support request with `status: "ASSIGNED"`, `technicianId`,
`technician` and `assignedAt` set, plus the `device` block.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
404 — Support request not found.
409 — The request is not WAITING; OR the device is offline; OR another
      technician took it first.
```

Notes:
A request whose device is `OFFLINE` cannot be assigned: the tablet could neither
be notified nor answer. The request stays `WAITING` — nothing is auto-cancelled,
because the device may reconnect.

On success the backend emits `support:assigned` to the device over Socket.IO.
Delivery is best-effort: if the tablet dropped in between, the assignment is
still valid and the tablet picks it up with `GET /support-requests/current`.

On success the backend also emits `support-request:queue-updated` to every
technician and admin connected to `/technicians`, including the caller, so other
consoles drop the request from their waiting list — see
[REALTIME.md](REALTIME.md). A failed assignment (`404`, `409`) emits neither
event. Delivery is best-effort and never alters this response.

---

# Remote sessions — Device

Mounted under `/device/remote-sessions` — a different prefix from the technician
controller — and protected as a whole with `@DeviceAuth()`.

## GET /device/remote-sessions/current

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
The live remote session of the authenticated device, if any. This is how the
tablet recovers its session after reconnecting, restarting the app, or missing
the Socket.IO event.

Request:
No body.

Response 200 — with a live session:

```json
{
  "remoteSession": {
    "id": "3d1b9e64-9a0f-4c88-9d0a-6f2a5c7e8b10",
    "supportRequestId": "8f14e45f-ceea-4d3c-b4e2-2f4b3c9a1d77",
    "status": "CONNECTING",
    "createdAt": "2026-03-11T09:33:41.000Z",
    "connectedAt": null,
    "endedAt": null,
    "endedBy": null,
    "device": {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "publicId": "384-729-142",
      "name": "Tablet Tolva 01",
      "alias": "Balanza Planta Norte",
      "isOnline": true
    },
    "technician": {
      "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "name": "Ana Torres"
    }
  }
}
```

Response 200 — with none:

```json
{ "remoteSession": null }
```

Errors:

```text
401 — Not authenticated as a device.
```

Notes:
"Live" means `status` is `CONNECTING` or `ACTIVE`. A `CLOSED` session is never
returned here.

The backend may close a session on its own (`endedBy: "SYSTEM"`) — when a side
stays away from it longer than the grace period, or when it never becomes
`ACTIVE` — see the automatic close in [REALTIME.md](REALTIME.md). The
`remote-session:closed` event for such a close is lost if the tablet was
disconnected, so this endpoint is how it finds out: read it after every
reconnection, and when it answers `remoteSession: null` for a session the
tablet believed live, stop the capture and the peer connection.

A session is born `CONNECTING` with `connectedAt: null` and becomes `ACTIVE`
with `connectedAt` set when the technician reports the remote connection through
`POST /remote-sessions/:id/activate`. Signaling does not change the session
state, so the tablet must read this endpoint (or answer `remote-session:active`)
to see the change; it is not told by any `webrtc:*` message.

## POST /device/remote-sessions/:id/close

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
The user of the tablet ends the assistance. The session becomes `CLOSED` with
`endedBy: "DEVICE"`, and its support request becomes `COMPLETED` in the same
transaction.

Path params:

```text
id — remote session UUID
```

Request:
Empty body.

Response 200:
The session as it is now, same shape as above, with `status: "CLOSED"` and
`endedAt` set. It is returned both when this request closed the session and when
the session was already closed — see [Idempotent close](#idempotent-close).

```text
endedBy: "DEVICE"      this request closed it, or an earlier close by this
                       same device did (for example one whose response was
                       lost)
endedBy: "TECHNICIAN"  the technician had already closed it
endedBy: "SYSTEM"      the backend had already closed it automatically
```

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated as a device.
404 — The session does not exist, or belongs to another device. Also when that
      other device's session is already CLOSED.
409 — The session is still live but its support request is not in a state that
      can be completed. Nothing is written.
```

An already `CLOSED` session of this device is **not** an error: it answers `200`.

Notes:
Closing the session also closes the support request. The two updates are
committed together: a `CLOSED` session with an `ACCEPTED` request cannot remain.

The close is idempotent. Repeating it — after a lost response, from a retry
queue, after a restart — answers `200` with the closed session, and changes
nothing: `endedAt`, `endedBy` and the support request keep the values of the
first close, and no event is emitted. A late close does **not** claim the close:
if the technician or the backend closed first, `endedBy` stays theirs.

If the technician, the device and the backend's automatic close happen at the
same instant, exactly one performs the transition; the other device and
technician requests answer `200` with that winning close, and the recorded
`endedBy` / `endedAt` are the winner's. For the tablet, a `200` with
`status: "CLOSED"` means "over", whoever closed it.

The device does **not** receive `remote-session:closed` for its own close — the
closing side already has the closed session in this HTTP response.

The technician **is** notified, only when this request performed the close:
after the transaction commits, the backend emits `remote-session:closed` to that
technician on the `/technicians` namespace. A repeated close emits nothing. The
event is a change notification, not state: the web app answers it with
`GET /remote-sessions/current`. Delivery is best-effort and never rolls the close
back — if the technician is not connected the event is lost and the session is
still `CLOSED`.

## GET /device/remote-sessions/:id/ice-config

```text
CLIENT: remote_control_device
```

Authentication:
Device JWT.

Description:
The ICE servers the tablet should use for the peer connection of this session,
with a temporary TURN credential of its own when TURN is enabled. Same request,
response and rules as the technician's endpoint, described in
[GET /remote-sessions/:id/ice-config](#get-remote-sessionsidice-config); the
device and the credential come from the Device JWT, and the TURN `username` names
the device end (`<expiry>:device-<session id>`).

Path params:

```text
id — remote session UUID
```

Request:
No body and no query parameters.

Response 200:
Same shape as the technician's.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated as a device; device deactivated; credential revoked by a
      re-enrollment. Also when that was confirmed while this request was being
      processed: nothing is issued.
404 — The session does not exist, or belongs to another device. Also when that
      other device's session is already CLOSED.
409 — The session of this device is CLOSED.
429 — code ICE_CONFIG_RATE_LIMITED: too many requests from this device.
```

---

# Remote sessions — Web

Mounted under `/remote-sessions` and protected as a whole with
`@Auth(ValidRoles.admin, ValidRoles.tecnico)`.

Every endpoint in this group is additionally **ownership-scoped**: the session or
request must belong to the authenticated technician. `admin` is not exempt.

Single exception: `GET /remote-sessions/history`, a read-only listing, where an
`admin` sees the sessions of every technician (a `tecnico` still sees only their
own).

## POST /remote-sessions

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
The technician presses "start assistance" on a request the tablet has accepted.
Creates the remote session in `CONNECTING`.

Request:

```json
{
  "supportRequestId": "8f14e45f-ceea-4d3c-b4e2-2f4b3c9a1d77"
}
```

| Field | Type | Required | Constraints |
|---|---|---|---|
| `supportRequestId` | string | yes | UUID |

This is the only accepted field. Sending `deviceId` or `technicianId` does not
get ignored — it fails with `400`. The device comes from the support request and
the technician from the token.

Response 201:

```json
{
  "id": "3d1b9e64-9a0f-4c88-9d0a-6f2a5c7e8b10",
  "supportRequestId": "8f14e45f-ceea-4d3c-b4e2-2f4b3c9a1d77",
  "status": "CONNECTING",
  "createdAt": "2026-03-11T09:33:41.000Z",
  "connectedAt": null,
  "endedAt": null,
  "endedBy": null,
  "device": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "publicId": "384-729-142",
    "name": "Tablet Tolva 01",
    "alias": "Balanza Planta Norte",
    "isOnline": true
  },
  "technician": {
    "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    "name": "Ana Torres"
  }
}
```

Errors:

```text
400 — Validation failed (missing/invalid supportRequestId, or an extra field).
401 — Not authenticated; or the technician was deactivated (or its token
      superseded) while this request was being processed. Nothing is created.
403 — Authenticated without role admin/tecnico.
404 — The support request does not exist, or it is not assigned to the
      authenticated technician.
409 — The request was not accepted by the device; OR the authenticated
      technician already has a live remote session; OR the device is offline;
      OR the device is not active (deactivated while this request was being
      processed); OR the device already has a live remote session; OR the
      request already originated a remote session.
```

Notes:
Only an `ACCEPTED` support request authorizes remote control. Being an
authenticated technician grants nothing by itself.

There is no supervision or administrative takeover: an `admin` who is not the
assigned technician gets `404`, exactly like any other user.

A technician holds **at most one live session** (`CONNECTING` or `ACTIVE`).
Asking for a second one answers `409` even when it targets a different device;
the support request is left untouched and can be started later. Closing the open
session frees the technician immediately — there is no cleanup step and no
waiting period.

One live session per technician, one live session per device and one session per
support request are all enforced by unique indexes in PostgreSQL, not only by a
check in the application, so two simultaneous requests cannot both win: one gets
`201` and the other `409`.

The creation and a deactivation or re-enrollment of the same device are
serialized on the device row: if the revocation commits first the creation
answers `409`; if the creation commits first, the revocation closes the new
session right after with `endedBy: "SYSTEM"`. A live session never survives on
a revoked device.

The creation and the deactivation of the technician (`PATCH /auth/users/:id`)
are serialized the same way on the technician's user row: if the deactivation
commits first the creation answers `401`; if the creation commits first, the
deactivation closes the new session with `endedBy: "SYSTEM"`. A live session
never survives on a deactivated technician. A password change of the technician
(`PATCH /auth/users/:id/password`) is serialized on the same row with the same
outcome: `401` for a creation that waited for it, `SYSTEM` close for one that
committed first.

On success the backend emits `remote-session:created` to the device over
Socket.IO, after the transaction commits. Delivery is best-effort; the tablet can
always recover with `GET /device/remote-sessions/current`.

The new session has a deadline: if it is not `ACTIVE` within
`REMOTE_SESSION_CONNECTING_TTL_MS` (120 s by default) of `createdAt`, the backend
closes it with `endedBy: "SYSTEM"` and the support request becomes `COMPLETED`.
Signaling does not extend it. See the automatic close in
[REALTIME.md](REALTIME.md).

## GET /remote-sessions/current

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
The live remote session of the authenticated technician, if any. This is how the
web app recovers after an F5, after being closed and reopened, or after missing a
Socket.IO event, without having to treat a `remoteSessionId` kept in browser
storage as the source of truth.

Request:
No body. `technicianId` and `userId` are **not** accepted in the query, the body
or the path: the technician is the authenticated user and nothing else.

Response 200 — with a live session:

```json
{
  "remoteSession": {
    "id": "3d1b9e64-9a0f-4c88-9d0a-6f2a5c7e8b10",
    "supportRequestId": "8f14e45f-ceea-4d3c-b4e2-2f4b3c9a1d77",
    "status": "CONNECTING",
    "createdAt": "2026-03-11T09:33:41.000Z",
    "connectedAt": null,
    "endedAt": null,
    "endedBy": null,
    "device": {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "publicId": "384-729-142",
      "name": "Tablet Tolva 01",
      "alias": "Balanza Planta Norte",
      "isOnline": true
    },
    "technician": {
      "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "name": "Ana Torres"
    }
  }
}
```

Response 200 — with none:

```json
{ "remoteSession": null }
```

Errors:

```text
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
```

Notes:
Same envelope and same session object as `GET /device/remote-sessions/current`.
Having no live session is normal, not an error: it answers `200` with
`remoteSession: null`, never `404`.

"Live" means `status` is `CONNECTING` or `ACTIVE`. A `CLOSED` session is never
returned here; read a closed one by id with `GET /remote-sessions/:id`, or list
them with `GET /remote-sessions/history`.

A session can stop being live without anyone pressing "end": the backend closes
it with `endedBy: "SYSTEM"` when the technician or the device stays away from it
longer than the grace period, or when it never becomes `ACTIVE` (see the
automatic close in [REALTIME.md](REALTIME.md)). If the web app was disconnected
at that moment it missed `remote-session:closed`; reading this endpoint after
every reconnection is how it notices. An automatic close also frees the
technician for a new session immediately.

Ownership is part of the query, not a filter applied afterwards: only sessions
whose `technicianId` is the authenticated user are considered. A live session
belonging to another technician reads exactly like having none. Holding `admin`
changes nothing — an administrator recovers the sessions they own as the
assigned technician and no others; there is no supervision or takeover.

By design there is at most one live session per technician: a unique partial
index on `technicianId` (over `CONNECTING` and `ACTIVE`) makes a second one
impossible, which is why `POST /remote-sessions` answers `409` instead of
opening it. So this endpoint never has to choose between candidates — the
answer is that one session, or `null`.

The literal path segment `current` is routed before `:id`, so it is never parsed
as a session UUID.

## GET /remote-sessions/history

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
History of remote assistances, filtered, sorted and paginated by PostgreSQL. By
default it lists `CLOSED` sessions, most recent first.

Scope (decided by the backend from the token, never from the query):

```text
tecnico   only the sessions whose technician is the authenticated user.
admin     the sessions of every technician; `technicianId` narrows it to one.
```

A user holding both roles gets the `admin` scope.

Query params (all optional):

| Param | Type | Default | Constraints |
|---|---|---|---|
| `page` | integer | `1` | 1–10000 |
| `limit` | integer | `20` | 1–100 |
| `status` | string | `CLOSED` | `RemoteSessionStatus`: `CONNECTING`, `ACTIVE` or `CLOSED` |
| `deviceId` | string | — | UUID of the device (internal `id`, **not** `publicId`) |
| `technicianId` | string | — | UUID. `admin`: any technician. `tecnico`: only their own id — any other value is `403` |
| `dateFrom` | string | — | RFC 3339 date-time **with offset**; inclusive lower bound on `createdAt` |
| `dateTo` | string | — | RFC 3339 date-time **with offset**; exclusive upper bound on `createdAt`; must be later than `dateFrom` |

Examples:

```text
GET /remote-sessions/history
GET /remote-sessions/history?page=2&limit=50
GET /remote-sessions/history?deviceId=550e8400-e29b-41d4-a716-446655440000
GET /remote-sessions/history?technicianId=7c9e6679-7425-40de-944b-e07fc1f90ae7&dateFrom=2026-12-01T00:00:00-03:00&dateTo=2026-12-08T00:00:00-03:00
GET /remote-sessions/history?status=ACTIVE
```

Response 200:

```json
{
  "items": [
    {
      "id": "3d1b9e64-9a0f-4c88-9d0a-6f2a5c7e8b10",
      "supportRequestId": "8f14e45f-ceea-4d3c-b4e2-2f4b3c9a1d77",
      "status": "CLOSED",
      "createdAt": "2026-03-11T09:33:41.000Z",
      "connectedAt": "2026-03-11T09:33:58.000Z",
      "endedAt": "2026-03-11T09:51:12.000Z",
      "endedBy": "TECHNICIAN",
      "activeDurationSeconds": 1034,
      "device": {
        "id": "550e8400-e29b-41d4-a716-446655440000",
        "publicId": "384-729-142",
        "name": "Tablet Tolva 01",
        "alias": "Balanza Planta Norte"
      },
      "technician": {
        "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
        "name": "Ana Torres"
      }
    }
  ],
  "page": 1,
  "limit": 20,
  "total": 1,
  "totalPages": 1
}
```

| Field | Meaning |
|---|---|
| `items` | The sessions of this page, possibly empty. |
| `page`, `limit` | The page and page size applied (the requested ones, or the defaults). |
| `total` | Sessions matching the filters across all pages. |
| `totalPages` | `ceil(total / limit)`; `0` when `total` is `0`. |
| `items[].supportRequestId` | The support request that authorized the session. Always present. |
| `items[].createdAt` | When the technician started the assistance (the session was created, `CONNECTING`). |
| `items[].connectedAt` | When the remote connection was established (`ACTIVE`). `null` if it never got there. |
| `items[].endedAt` | When the session closed. `null` while it is live. |
| `items[].endedBy` | Who closed it: `TECHNICIAN`, `DEVICE` or `SYSTEM`. `null` while it is live. |
| `items[].activeDurationSeconds` | Effective remote-control time, see below. |
| `items[].device` | `id`, `publicId`, `name` (nullable), `alias` (nullable). No presence: `isOnline` is not part of the history. |
| `items[].technician` | `id` and `name` only. |

Each history item is **not** the same object as `GET /remote-sessions/:id`: it
has `activeDurationSeconds` and its `device` has no `isOnline`.

Duration:
`activeDurationSeconds` is `endedAt - connectedAt` in whole seconds (truncated):
the time the remote connection was established, **excluding** the time spent in
`CONNECTING`. It is `null` when there is no real interval to measure:

```text
CLOSED, connectedAt set      -> endedAt - connectedAt (0 or more)
CLOSED, connectedAt null     -> null  (closed before ever being ACTIVE: no control time)
CONNECTING / ACTIVE          -> null  (still live; no end yet)
```

Clients that need the total time including `CONNECTING` can compute
`endedAt - createdAt` themselves; the backend does not present it as control
time.

`endedBy` is the only closing information stored. The backend does not record a
finer reason (for example which of the `SYSTEM` causes — TTL, absence, restart
recovery or revocation — applied), so the history cannot show one.

Errors:

```text
400 — Invalid query: page or limit not an integer or out of range; status not
      in the enum; deviceId/technicianId not a UUID; a date without an explicit
      offset, not a real calendar date, or not a date at all; dateTo not later
      than dateFrom; a repeated or undocumented query parameter.
401 — Not authenticated (missing, invalid, expired or superseded User JWT; a
      Device JWT is never accepted here).
403 — Authenticated without role admin/tecnico (no `code` field); OR a
      `tecnico` without `admin` asked for another technician's `technicianId`
      (`code: "REMOTE_SESSION_HISTORY_TECHNICIAN_FORBIDDEN"`).
```

Notes:
Default status is `CLOSED`. Live sessions (`CONNECTING`, `ACTIVE`) are only
returned when `status` asks for them explicitly, and one request always returns a
single status: closed history and live sessions are never mixed in one page. To
recover the technician's own live session, `GET /remote-sessions/current` remains
the endpoint to use.

Order: `createdAt` descending, then `id` descending. The second key makes the
order total: sessions with the same `createdAt` keep the same relative order on
every request, so paging through them never repeats or skips one (as long as no
session is added or removed between two requests; see below). The client cannot
change the order.

Date range: both bounds apply to `createdAt`, the only timestamp every session
has. The range is half-open, `dateFrom <= createdAt < dateTo`, so consecutive
ranges (`[day 1, day 2)`, `[day 2, day 3)`) never count a session twice. Dates
must carry an offset (`Z` or `±hh:mm`): `2026-12-01` or `2026-12-01T00:00:00`
are rejected with `400` because the backend cannot know which time zone the
client meant.

Filters combine with AND. `deviceId` never widens a technician's scope: a
`tecnico` filtering by a device that only other technicians attended gets an
empty page (`200`, `total: 0`), not an error that would confirm anything about
that device. The `403` for another `technicianId` is answered the same whether
or not that technician exists.

Pagination is offset-based. A page beyond the last one is not an error: `200`
with `items: []` and the real `total`/`totalPages`. `page` and `total` of one
response always come from the same database snapshot (the two queries run in a
single `REPEATABLE READ` transaction that only reads), so a session closed while the
request runs cannot make `total` disagree with `items`. Between two requests,
however, sessions can be created or closed: a session that closes while the
client pages through `status=CLOSED` appears at its `createdAt` position and can
shift later pages by one. Clients that need a frozen listing should pin
`dateTo` to the moment they started.

Sensitive data: the response contains no tokens, credentials, password hashes,
emails, roles or `tokenVersion`; the query only reads the technician's `id` and
`fullName` and the device's `id`, `publicId`, `name` and `alias`.

**Not a snapshot.** `device.name` and `device.alias` are the values the device has
**now**, not the ones it had during the assistance: renaming a device changes how all its
past sessions are shown. The backend does not keep the earlier values. The identity that
never changes is `publicId`.

Deleted devices and accounts (`DELETE /devices/:id`, `DELETE /auth/users/:id`) keep
their sessions here, with `device` and `technician` as they were when deleted, and the
`deviceId` and `technicianId` filters keep working with their ids. The history never
loses a session because of a deletion.

The literal path segment `history` is routed before `:id`, so it is never parsed
as a session UUID.

Performance:
Filtering, sorting and pagination run in PostgreSQL; device and technician come
from the same query (joins, no per-row reads). Three composite indexes serve it:

```text
IDX_remote_sessions_technician_history   (technicianId, createdAt, id)
IDX_remote_sessions_device_history       (deviceId, createdAt, id)
IDX_remote_sessions_status_history       (status, createdAt, id)
```

PostgreSQL walks the matching index backwards and stops when the page is full,
without sorting. Measured on an isolated PostgreSQL with 200 000 closed sessions
(50 technicians, 500 devices), whole request (page + `total`) inside the
backend: about 2–8 ms filtered by technician or device, about 33 ms for an
`admin` with no filter. Two costs grow with the data and are accepted limits of
this version: `total` is an exact `COUNT(*)` (most of those 33 ms: the unfiltered
count reads every closed session), and a deep page has to skip every row before
it (`page=1000&limit=100` took about 60 ms; `page` is capped at 10 000).

## GET /remote-sessions/:id

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Path params:

```text
id — remote session UUID
```

Response 200:
The session, same shape as `POST /remote-sessions`. Closed sessions are returned
too, with `status: "CLOSED"`, `endedAt` and `endedBy`.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
404 — The session does not exist, or belongs to another technician.
```

Notes:
Use this to read one specific session, closed ones included — for example the
session named by a `remote-session:closed` event. To recover "the session I have
open right now", use `GET /remote-sessions/current` instead: it does not depend
on the client remembering an id.

## GET /remote-sessions/:id/ice-config

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
The ICE servers (STUN/TURN) to build the `RTCPeerConnection` of this session, with
a temporary TURN credential for this participant when TURN is enabled on the
backend. Available while the session is `CONNECTING` or `ACTIVE`, as many times as
needed within the rate limit.

It is optional and changes nothing: a client that never calls it negotiates as
before, and calling it does not create or modify the session, emit events or take
part in signaling.

Configuration, credential format, renewal and the recommended use by each client:
[ICE_TURN_CONFIGURATION.md](ICE_TURN_CONFIGURATION.md).

Path params:

```text
id — remote session UUID
```

Request:
No body and no query parameters. Anything sent there is not read.

Response 200 — STUN and TURN configured:

```json
{
  "iceServers": [
    { "urls": ["stun:turn.example.net:3478"] },
    {
      "urls": [
        "turn:turn.example.net:3478?transport=udp",
        "turn:turn.example.net:3478?transport=tcp"
      ],
      "username": "1797345600:technician-3d1b9e64-9a0f-4c88-9d0a-6f2a5c7e8b10",
      "credential": "Bem6JkDIklb7VHVg55zY5TCkcag="
    }
  ],
  "iceTransportPolicy": "all",
  "expiresAt": "2026-12-15T14:40:00.000Z",
  "ttlSeconds": 3600
}
```

(illustrative values)

Response 200 — nothing configured, the default:

```json
{
  "iceServers": [],
  "iceTransportPolicy": "all",
  "expiresAt": null,
  "ttlSeconds": null
}
```

| Field | Type | Meaning |
|---|---|---|
| `iceServers` | array | `RTCIceServer` objects, at most two: one with the STUN URLs and one with the TURN URLs, each present only if configured. Can be empty. |
| `iceServers[].urls` | string[] | Always a list, even with one URL. |
| `iceServers[].username`, `iceServers[].credential` | string | Only in the TURN entry. Opaque to the client. |
| `iceTransportPolicy` | `"all"` | Always `all`. |
| `expiresAt` | string (ISO 8601) or `null` | When the TURN credential expires, by the server clock. `null` when the response carries no credential: nothing in it expires. |
| `ttlSeconds` | integer or `null` | The same validity counted from this response, for clients whose clock may be wrong. `null` in the same cases. |

`iceServers` and `iceTransportPolicy` can be passed as they are to
`RTCPeerConnection` / `createPeerConnection`.

The response, and the `400`, `404`, `409` and `429` of this route, carry
`Cache-Control: no-store`. Do not store, log or display the credential.

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated; or the technician was deactivated (or its token
      superseded) while this request was being processed. Nothing is issued.
403 — Authenticated without role admin/tecnico.
404 — The session does not exist, or belongs to another technician. Also when
      that other technician's session is already CLOSED, and also for admin.
409 — The session of this technician is CLOSED.
429 — code ICE_CONFIG_RATE_LIMITED: too many requests from this technician.
```

`429` body:

```json
{
  "statusCode": 429,
  "code": "ICE_CONFIG_RATE_LIMITED",
  "message": "Too many ICE configuration requests",
  "error": "Too Many Requests",
  "retryAfterSeconds": 3
}
```

`retryAfterSeconds` (integer, at least `1`) is when the next request would be
accepted. There is no `Retry-After` header.

Notes:
Ownership is the same as everywhere else in this group: an `admin` who is not the
technician of the session gets `404`.

The authority is re-read when the credential is issued, with the identity and the
session rows locked: once a close, a deactivation or a re-enrollment has been
confirmed, no request — not even one that was already in progress — issues a new
credential.

A credential **already issued** is not revoked by any of that: the TURN server
accepts it until it expires. It only allows reserving a relay; access to the
device is cut by the session close as always.

Calling it again renews the credential for a **new** peer connection. It does not
extend or repair one that is already established.

Limit, per participant: 20 requests in a burst, then one every 3 s. It lives in
the memory of the backend instance. The device has its own.

## POST /remote-sessions/:id/activate

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
The technician reports that the remote connection is established: its
`RTCPeerConnection` is `connected` and the `control` DataChannel is `open`. The
session moves `CONNECTING -> ACTIVE` and `connectedAt` is set.

The backend cannot observe this by itself — it takes no part in WebRTC, and
signaling never changes the state of a session. This endpoint is the only code
path that writes `ACTIVE`.

Path params:

```text
id — remote session UUID
```

Request:
Empty body. The request body is not read at all: a `status`, a `connectedAt`, a
`technicianId` or a `userId` sent in it are ignored, not honoured. The session
comes from the path, the technician from the token and `connectedAt` from the
server clock.

Response 200:
The session, same shape as `POST /remote-sessions`, with:

```json
{
  "status": "ACTIVE",
  "connectedAt": "2026-03-11T09:34:02.000Z"
}
```

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
404 — The session does not exist, or belongs to another technician.
409 — The session is CLOSED. A closed session never reopens. This includes a
      CONNECTING session the backend already closed because its TTL expired
      (endedBy SYSTEM).
```

Notes:
**Idempotent.** Calling it again on a session that is already `ACTIVE` answers
`200` with that same session: `connectedAt` keeps its original value and no new
event is emitted. This is deliberate, because the call travels exactly when the
network has just come up: if the response is lost and the client retries, the
second request recovers the same `ACTIVE` state instead of failing.

`connectedAt` is written exactly once, on the real `CONNECTING -> ACTIVE`
transition, and never moves afterwards — not on a retry, and not when the
session is later closed.

Ownership is the same as everywhere else in this group: the session must belong
to the authenticated technician, and a session belonging to somebody else
answers `404`, exactly like one that does not exist. Holding `admin` changes
nothing; there is no supervision or takeover.

The support request is **not** touched here. It stays `ACCEPTED` and only
becomes `COMPLETED` when the session is closed, through the existing close path.

The transition runs inside a transaction that locks the session row, so an
`activate` and a `close` arriving at the same time cannot interleave:

```text
close first     -> the session is CLOSED and activate answers 409
activate first  -> the session is ACTIVE and the close then does ACTIVE -> CLOSED
```

The automatic `CONNECTING` TTL close takes the same lock: if `activate` wins, the
TTL no longer applies and the session stays `ACTIVE`; if the TTL wins, `activate`
answers `409`. Once `ACTIVE`, the session stays open only while both sides keep a
socket joined to it (with a grace period for reconnections) — see the automatic
close in [REALTIME.md](REALTIME.md).

On a real transition the backend emits `remote-session:active` to the device and
to the technician, after the transaction commits — see [REALTIME.md](REALTIME.md).
Delivery is best-effort and never rolls the activation back: a socket failure
does not turn a successful activation into a `500`. Either side recovers the
state with `GET /remote-sessions/current` or
`GET /device/remote-sessions/current`.

Activating is not required for signaling or for closing: `webrtc:*` works while
the session is `CONNECTING`, and both `CONNECTING` and `ACTIVE` are live states.
It records that the connection actually came up.

## POST /remote-sessions/:id/close

```text
CLIENT: remote_control_web
```

Authentication:
User JWT — roles: `admin`, `tecnico`.

Description:
The technician ends the assistance. The session becomes `CLOSED` with
`endedBy: "TECHNICIAN"` and its support request becomes `COMPLETED`, in the same
transaction.

Path params:

```text
id — remote session UUID
```

Request:
Empty body.

Response 200:
The session as it is now (same shape as `GET /remote-sessions/:id`), with
`status: "CLOSED"` and `endedAt` set. It is returned both when this request
closed the session and when the session was already closed — see
[Idempotent close](#idempotent-close).

```text
endedBy: "TECHNICIAN"  this request closed it, or an earlier close by this
                       same technician did (for example one whose response
                       was lost)
endedBy: "DEVICE"      the tablet had already closed it
endedBy: "SYSTEM"      the backend had already closed it automatically
```

Errors:

```text
400 — id is not a valid UUID.
401 — Not authenticated.
403 — Authenticated without role admin/tecnico.
404 — The session does not exist, or belongs to another technician. Also when
      that other technician's session is already CLOSED, and also for admin.
409 — The session is still live but its support request is not in a state that
      can be completed. Nothing is written.
```

An already `CLOSED` session of this technician is **not** an error: it answers
`200`.

Notes:
Both live states close the same way: a session still `CONNECTING` and one
already `ACTIVE` both become `CLOSED`. A session that was activated keeps its
`connectedAt` — closing never rewrites it — so the response carries
`connectedAt` and `endedAt` together.

The close is idempotent. A retry after a lost response answers `200` with the
same body as the first close and changes nothing: `endedAt`, `endedBy` and the
support request keep the values of the first close, and no event is emitted. The
client can confirm `CLOSED` from this response alone; it does not need a
follow-up `GET /remote-sessions/:id`. A late close does **not** claim the close:
if the tablet or the backend closed first, `endedBy` stays theirs.

When this request performs the close, the backend emits `remote-session:closed`
to the device over Socket.IO. No echo is sent back to the technician who closed:
this HTTP response already carries the closed session. A repeated close emits
nothing.

Closing the session immediately cuts signaling: the backend re-checks the session
on every `webrtc:*` message, so a closed session starts answering `UNAUTHORIZED`.

---

## Enumerations

Values the Flutter clients can receive. Clients should treat unknown future
values defensively.

### SupportRequestStatus

```text
WAITING     The tablet asked for assistance; no technician has taken it.
ASSIGNED    A technician took it; the user has not answered yet.
ACCEPTED    The user authorized that technician. Does NOT imply a session exists.
REJECTED    The user refused the technician. Terminal.
CANCELLED   The user withdrew the request, or an admin deleted the device or the
            assigned technician while it was open. Terminal.
COMPLETED   A remote session existed and was closed. Terminal. Written only by
            the remote-session close path; no client can request it.
```

Active statuses (only one at a time per device): `WAITING`, `ASSIGNED`,
`ACCEPTED`.

### RemoteSessionStatus

```text
CONNECTING  The session exists and both ends may start connecting.
ACTIVE      The remote connection is established. Written only by
            POST /remote-sessions/:id/activate, which is how the technician
            reports it; the backend takes no part in WebRTC and signaling never
            changes the status.
CLOSED      The session ended. Terminal.
```

Live statuses (only one at a time per device): `CONNECTING`, `ACTIVE`.

### RemoteSessionEndedBy

```text
TECHNICIAN  Closed through POST /remote-sessions/:id/close
DEVICE      Closed through POST /device/remote-sessions/:id/close
SYSTEM      Closed automatically by the backend: a CONNECTING session reached
            its TTL, an ACTIVE session lost a side for longer than the grace
            period, nobody recovered it after a backend restart, or one of its
            participants lost its authorization (device deactivated or
            re-enrolled, technician deactivated through PATCH /auth/users/:id
            or given a new password through PATCH /auth/users/:id/password,
            technician found inactive or without a technician role). No client
            can request it. See the automatic close and "Revocation" in
            REALTIME.md.
```

### DeviceApplicationInventoryStatus

```text
NEVER_REPORTED  The backend never accepted an application inventory from the
                device: no information at all.
REPORTED        It has one, received at reportedAt.
```

Returned by `GET /devices/:id/applications`.

### DeviceApplicationState

```text
INSTALLED     The last inventory found the application installed.
NOT_DETECTED  The last inventory checked it and did not find it.
UNKNOWN       No information: there is no inventory, or the last one did not
              check this application. Never "not installed".
```

Returned by `GET /devices/:id/applications`.

### ValidRoles

```text
admin
tecnico
sales
user
```

---

## Main REST flows

### Device enrollment

```text
1. POST   /devices                        (User JWT, admin)
          -> device with id + publicId, no credential yet

2. POST   /devices/:id/enrollment         (User JWT, admin)
          -> enrollmentCode (6 digits, 30 min, single use), shown once;
             deactivating the device invalidates it

3. POST   /device-enrollment/activate     (public, from the tablet)
          body: publicId + code (+ optional technical info)
          -> deviceSecret, delivered once and only here

4. POST   /device-auth/login              (public, from the tablet)
          body: deviceId + deviceSecret
          -> Device JWT (24h by default)
          -> 401 code DEVICE_CREDENTIAL_REJECTED: credential refused,
             re-enroll; any other failure is not a rejection

5. GET    /device-auth/check-status       (Device JWT)
          -> validates the token; does NOT renew it

6. Socket.IO connect to /devices with auth.token = Device JWT
          -> connect_error data.code DEVICE_AUTH_UNAUTHORIZED: token refused,
             renew it with step 4
          -> connect_error data.code DEVICE_AUTH_UNAVAILABLE: token not
             checked, retry with the same token (see REALTIME.md)
```

After step 4, and whenever a relevant value changes, the tablet publishes its
diagnostics:

```text
7. POST   /device/diagnostics             (Device JWT)
          body: appVersion, appBuildNumber, batteryLevel, isCharging
          (all optional, at least one with a value)
          -> applied + the stored diagnostics, shown to technicians in
             GET /devices
```

Re-enrollment repeats steps 2–4: it revokes the previous credential, invalidates
the Device JWTs issued from it, and force-closes the device sockets.

### Support request

```text
1. POST   /support-requests                  (Device JWT)
          -> WAITING
          -> emits support-request:queue-updated to every technician/admin

2. GET    /support-requests?status=WAITING   (User JWT, admin|tecnico)
          -> the queue, oldest first, with device.isOnline
          -> re-read on every support-request:queue-updated
             and on every device:presence-updated

3. POST   /support-requests/:id/assign       (User JWT, admin|tecnico)
          -> ASSIGNED; requires the device to be ONLINE
          -> emits support:assigned to the device
          -> emits support-request:queue-updated to every technician/admin

4a. POST  /support-requests/:id/accept       (Device JWT)  -> ACCEPTED
4b. POST  /support-requests/:id/reject       (Device JWT)  -> REJECTED (terminal)
4c. POST  /support-requests/:id/cancel       (Device JWT)  -> CANCELLED (terminal)
          -> 4a/4b emit support-request:updated to the assigned technician
          -> 4c from ASSIGNED/ACCEPTED emits support-request:updated to the
             assigned technician
          -> 4c from WAITING (before step 3) has no owner and emits
             support-request:queue-updated to every technician/admin

At any point the tablet reads GET /support-requests/current to recover state,
and the web app reads GET /support-requests.
```

### Remote session

```text
1. POST   /remote-sessions                (User JWT, admin|tecnico)
          body: supportRequestId of an ACCEPTED request owned by this technician
          -> RemoteSession CONNECTING
          -> emits remote-session:created to the device
          -> 409 if this technician already has a live session, even on
             another device: one technician, one live session

2a. GET   /device/remote-sessions/current (Device JWT)
          -> the tablet recovers the session after a restart or reconnection
2b. GET   /remote-sessions/current        (User JWT, admin|tecnico)
          -> the web app recovers the session after an F5 or a reopen

   Optional, by each end before it builds its peer connection:
   GET    /remote-sessions/:id/ice-config         (User JWT, admin|tecnico)
   GET    /device/remote-sessions/:id/ice-config  (Device JWT)
          -> STUN/TURN servers, with a temporary TURN credential if enabled
          -> 409 if the session is already CLOSED

3. POST   /remote-sessions/:id/activate   (User JWT, admin|tecnico)
          sent by the web app once WebRTC is connected and the control
          DataChannel is open
          -> CONNECTING -> ACTIVE, connectedAt set
          -> emits remote-session:active to BOTH ends
          -> idempotent: a retry on an ACTIVE session answers 200 with the
             same connectedAt and emits nothing
          -> 409 if the session is already CLOSED

4a. POST  /remote-sessions/:id/close          (User JWT)   endedBy TECHNICIAN
                                                           -> emits remote-session:closed
                                                              to the device
4b. POST  /device/remote-sessions/:id/close   (Device JWT) endedBy DEVICE
                                                           -> emits remote-session:closed
                                                              to the technician
4c. (no request) automatic close by the backend            endedBy SYSTEM
          - CONNECTING not ACTIVE within the TTL (120 s)   -> emits remote-session:closed
          - ACTIVE with a side away > grace (60 s)            to BOTH ends
          - not recovered after a backend restart

5. In every case the SupportRequest becomes COMPLETED in the same transaction.
   A session closed after step 3 keeps its connectedAt.

6. 4a and 4b are idempotent: on an already CLOSED session of the caller they
   answer 200 with the original close and emit nothing (see Idempotent close).
```

Once the session exists, WebRTC negotiation happens over Socket.IO — see
[REALTIME.md](REALTIME.md). No REST endpoint takes part in the
negotiation (`ice-config` only provides the servers to use) and no Socket.IO
message changes the status of a session: `ACTIVE` is written only by
`POST /remote-sessions/:id/activate`, which is the technician reporting what
WebRTC did. Step 3 is not a precondition for signaling or for closing.

The only status change no client requests is 4c. It depends on Socket.IO
participation (`remote-session:join`), so a session driven only through REST —
for example from Postman, with no Socket.IO client joined — is closed by the
backend about one grace period after `/activate`, or at the CONNECTING TTL if
it is never activated.

### Idempotent close

Applies to `POST /remote-sessions/:id/close` (technician) and
`POST /device/remote-sessions/:id/close` (device). A session is closed once; a
legitimate close repeated on the same session confirms that close and changes
nothing.

```text
Situation                                         Status  Body / effect
------------------------------------------------  ------  ----------------------------------
Own live session (CONNECTING or ACTIVE)           200     CLOSED, endedBy = caller,
                                                          endedAt = now; request COMPLETED;
                                                          event to the other side
Own session already CLOSED (by anyone)            200     CLOSED with the ORIGINAL endedBy
                                                          and endedAt; nothing written,
                                                          no event
Session of another technician / device,           404     same body as a missing session;
  live or CLOSED (admin included)                         nothing revealed, nothing written
Session that does not exist                       404
Own live session whose request cannot complete    409     nothing written
id is not a UUID                                  400
Missing, invalid or expired JWT                   401
Technician route without admin/tecnico role       403
Database or unexpected error                      500     nothing written; retrying is safe
```

Authorization is never skipped: being `CLOSED` does not make a session visible.
Ownership is checked on the session row itself — `technicianId` from the User
JWT, `deviceId` from the Device JWT — never from anything the client sends.

Who closed it:

```text
First close           Later close from     Later close answers
--------------------  -------------------  -------------------
TECHNICIAN            technician (retry)   endedBy TECHNICIAN
TECHNICIAN            device               endedBy TECHNICIAN
DEVICE                device (retry)       endedBy DEVICE
DEVICE                technician           endedBy DEVICE
SYSTEM                technician / device  endedBy SYSTEM
```

The late caller is never recorded as the closer. A client that needs to know
whether *it* closed the session compares `endedBy` with its own side; neither
current client needs to.

Concurrency: every close — technician, device and the automatic `SYSTEM` close —
starts by locking the session row (`SELECT ... FOR UPDATE`) inside its
transaction. The first one to get the lock performs the transition; the others
wait for it and then read `CLOSED`. So, however many arrive together, there is
exactly one transition, one `endedAt`, one `endedBy`, one `COMPLETED` support
request and one set of `remote-session:closed` events. Waiting is bounded by the
first close's transaction, which is two `UPDATE`s.

The close always targets the session in the path. A delayed close of an old
session never affects a newer session of the same device or technician.

Signaling and presence are not involved: the close does not touch the session
room or any socket. Once `CLOSED`, `webrtc:*` for that session answer
`UNAUTHORIZED`, and nothing — including a repeated close or `/activate` — moves
a `CLOSED` session back to a live state.
