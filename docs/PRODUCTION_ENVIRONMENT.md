# Production environment

Every variable the backend and its console commands read, where each one lives, how the
production values are generated and checked, and how the first administrator is created.

**Nothing here has been applied yet.** No VPS file exists, no administrator exists, and
the production database was not touched while preparing this:
[what was validated](#validation).

* First time: [Pending steps](#pending-steps), in order.
* Changing a variable on the server: [Checking the file](#checking-the-file) before the
  restart.
* Enabling TURN: [TURN](#turn), in order.

---

## The three files

| File | Where | Read by | Contains |
|---|---|---|---|
| `.env` | Development computer, repository root. Ignored by Git | `npm run start:dev`, `bootstrap:admin`, `reset:admin-password`, `schema:diff` | The **development** database and development secrets. Never the production URL |
| `.env.production` | Development computer, repository root. Ignored by Git | **Only** `db:bootstrap:production` and `bootstrap:admin:production`, explicitly | Only `DATABASE_URL` of the **production** Neon project |
| `/etc/teamviewer-propio/backend.env` | VPS, `root:root 0600` | systemd, as root, before starting the service | Everything the production backend needs. Created empty by `setup-vps.sh` from `infra/backend/backend.env.example` |

Nothing loads `.env.production` by accident: `ConfigModule.forRoot()` and every
`dotenv` call in the repository read `.env` only, and `NODE_ENV=production` does not change
that. The two commands that use it read it into memory (not into `process.env`), refuse to
run if the terminal has `DATABASE_URL` or any `PG*` variable, and compare it with `.env`:
the same database by URL, or by the identity the server reports, stops them.

`.gitignore` covers `.env`, `.env.production`, any other `.env.*` (except
`.env.template`) and any `*.env` (except `*.env.example`), so a copy such as
`backend.env` or `.env.production.bak` cannot be committed either. None of the three
files goes to the VPS repository clone, to CI or to GitHub.

---

## Inventory

### The backend at runtime

"Production" is what applies with `NODE_ENV=production`, which the service always sets.

| Variable | Type | Required in production | Default | Rules (an invalid value stops the start) | Secret | Used in |
|---|---|---|---|---|---|---|
| `DATABASE_URL` | PostgreSQL URL | **yes** (also in development) | — | A valid URL. In production, a server other than this machine needs TLS with the certificate validated: `sslmode` `verify-full` (or `require`/`verify-ca`/`prefer`, which `pg` treats the same today). Absent, `disable`, `no-verify` or `uselibpqcompat=true` stop it | **yes** (role password) | both |
| `JWT_SECRET_KEY` | string | **yes** (also in development) | — | Not empty. In production at least 32 characters | **yes** | both |
| `DEVICE_JWT_SECRET` | string | **yes** (also in development) | — | Not empty, different from `JWT_SECRET_KEY` (always). In production at least 32 characters | **yes** | both |
| `CORS_ORIGINS` | comma-separated origins | **yes** | development: four `http://localhost`/`127.0.0.1` origins | In production each one `https://host[:port]`, exactly as a browser sends it: no path, no final slash, no `*` | no | both |
| `SOCKET_IO_CORS_ORIGINS` | comma-separated origins | no | the ones of `CORS_ORIGINS` | Same as `CORS_ORIGINS` | no | both |
| `DEVICE_JWT_EXPIRES_IN` | duration | no | `24h` | A number and a unit: `s`, `m`, `h` or `d` | no | both |
| `SOCKET_IO_PING_INTERVAL_MS` | integer, ms | no | `10000` | 5000 to 60000 | no | both |
| `SOCKET_IO_PING_TIMEOUT_MS` | integer, ms | no | `10000` | 5000 to 60000 | no | both |
| `REMOTE_SESSION_DISCONNECT_GRACE_MS` | integer, ms | no | `60000` | 5000 to 3600000 | no | both |
| `REMOTE_SESSION_CONNECTING_TTL_MS` | integer, ms | no | `120000` | 5000 to 3600000 | no | both |
| `REMOTE_SESSION_STARTUP_RECOVERY_MS` | integer, ms | no | `90000` | 5000 to 3600000 | no | both |
| `ICE_STUN_URLS` | comma-separated URLs | no | empty | `stun:`/`stuns:` `host[:port]`, at most 8 | no | both |
| `TURN_ENABLED` | `true`/`false` | no | `false` | `true` or `false` | no | both |
| `ICE_TURN_URLS` | comma-separated URLs | with `TURN_ENABLED=true` | empty | `turn:`/`turns:` `host[:port][?transport=udp\|tcp]`, at most 8. Not read with `TURN_ENABLED=false` | no | both |
| `TURN_AUTH_SECRET` | string | with `TURN_ENABLED=true` | empty | At least 32 printable ASCII characters without spaces, different from both JWT secrets. coturn's `render-config.sh` only accepts `[A-Za-z0-9+/=_-]` | **yes** | both |
| `TURN_CREDENTIAL_TTL_SECONDS` | integer, s | no | `3600` | 300 to 86400 | no | both |
| `DATABASE_SYNCHRONIZE` | `true`/`false` | no | development `true`, production `false` | `true` stops a production start. Not needed in the VPS file | no | development |
| `NODE_ENV` | string | set by the service | unset | `production` turns on every production rule | no | VPS: fixed by systemd |
| `PORT` | port | set by the service | `3000` | Not validated | no | VPS: fixed to `3000` |
| `LISTEN_ADDRESS` | address | set by the service | development `0.0.0.0`, production `127.0.0.1` | Not validated | no | VPS: fixed to `127.0.0.1` |
| `TZ` | time zone | set by the service | the system's | Read by Node | no | VPS: fixed to `UTC` |
| `NO_COLOR` | flag | set by the service | unset | Read by the NestJS logger | no | VPS: fixed to `1` |

Not configurable, fixed in the code: the technician token lasts `2h`; the rate limits;
the Socket.IO message size. **Health checks** (`GET /health`, `GET /health/ready`) and
**logging** (NestJS to stdout/stderr, collected by journald) read no variable. Error
messages about configuration name the variable and never repeat a secret.

### Console commands (development computer)

| Variable | Command | Secret | Notes |
|---|---|---|---|
| `DATABASE_URL` in `.env.production` | `db:bootstrap:production`, `bootstrap:admin:production` | **yes** | From the file only. `DATABASE_URL`/`PG*` in the terminal stop them |
| `DATABASE_URL` in `.env` | both of the above, only to prove production is another database; `schema:diff` | **yes** | |
| `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD`, `BOOTSTRAP_ADMIN_FULL_NAME` | `bootstrap:admin` (**development only**) | password | From the terminal or `.env`. The production command never reads them |
| `RESET_ADMIN_EMAIL`, `RESET_ADMIN_PASSWORD` | `reset:admin-password` | password | Loads `.env` like the development bootstrap: see [Risks](#risks) |

None of these belongs in the VPS file; the checker refuses them there.

### Tests, labs and CI (never production)

`DATABASE_URL` of `test:db` (a local PostgreSQL only; the suites refuse another
address), `TEST_DB_TZ`, `TEST_DB_ALLOW_REMOTE`, the `COTURN_LAB_*` of `test:coturn` and the
`LAB_*` of `infra/backend/lab/lab.sh`.

### GitHub Actions

| Name | Kind | Secret | Purpose |
|---|---|---|---|
| `VPS_SSH_PRIVATE_KEY` | secret of the `production` environment | **yes** | The key that can only run `rc-backend-deploy` |
| `VPS_HOST` | variable of the environment | no | `157.245.243.9` |
| `VPS_SSH_KNOWN_HOSTS` | variable of the environment | no | The server key, checked by fingerprint |
| `BACKEND_AUTO_DEPLOY` | variable of the repository | no | `true` deploys every merge to `main`. Not created yet |
| `GITHUB_TOKEN` | built in | — | Only to read the last commit of `main` |

The `DATABASE_URL` of the workflow is the throwaway PostgreSQL of the job. **No runtime
secret of NestJS is in GitHub**, and none has to be: the VPS file is the only place.
[GITHUB_ACTIONS_DEPLOYMENT.md](GITHUB_ACTIONS_DEPLOYMENT.md#4-github).

### systemd

`infra/backend/systemd/remote-control-backend.service`:

* `EnvironmentFile=/etc/teamviewer-propio/backend.env`, read by systemd as root before the
  start: neither `rc-backend` nor `deploy` can open it.
* `ExecStart=/usr/bin/env NODE_ENV=production LISTEN_ADDRESS=127.0.0.1 PORT=3000 TZ=UTC
  NO_COLOR=1 node --max-old-space-size=384 dist/main.js`: these five win over the file.
* Changing the file needs `systemctl restart remote-control-backend`, which interrupts
  every connection ([what a deployment interrupts](GITHUB_ACTIONS_DEPLOYMENT.md#what-a-deployment-interrupts)).

---

## Secrets

| Secret | Generated | Lives in | Never |
|---|---|---|---|
| Production `DATABASE_URL` (Neon role password) | Neon console, production project | `.env.production` (owner role) and the VPS file | `.env`, Git, GitHub, chat |
| `JWT_SECRET_KEY`, `DEVICE_JWT_SECRET` | On the VPS, `infra/backend/fill-secrets.sh` | The VPS file only | Printed, copied to the computer, reused from development, `.env.template` or a lab |
| `TURN_AUTH_SECRET` | Once, on the coturn host: `openssl rand -hex 32`, written with an editor | `coturn.env` and the VPS file, the same value | As a command argument; equal to a JWT secret |
| First administrator's password | Password manager | Password manager; bcrypt hash in the database | A command, an argument, an environment variable, a file, the old password in the Git history |
| `VPS_SSH_PRIVATE_KEY` | Administrator's computer, then deleted | GitHub environment secret | Reused for anything else |

**Generating the JWT secrets** on the VPS, as root, once the VPS file exists:

```bash
bash /root/rc-setup/infra/backend/fill-secrets.sh
```

It fills `JWT_SECRET_KEY` and `DEVICE_JWT_SECRET` **only if empty**, with
`openssl rand -hex 32` each (64 hexadecimal characters), and prints only their length. The
values stay in a variable of its shell and are written by `printf`, a bash builtin: they
are not shown, not in the history and not in the process list. The file is replaced in one
step, `0600`. It refuses a symbolic link, CRLF line endings and a repeated name, and checks
that each value was written before replacing anything. Running it again changes nothing.

To rotate one, empty it by hand and run the script again. Rotating `JWT_SECRET_KEY` logs
out every technician; rotating `DEVICE_JWT_SECRET` makes every tablet log in again with
its credential (it keeps its enrollment).

The secrets proposed in `.env.template` are public and shorter than 32 characters: the
production backend does not start with them. A development secret of 32 or more would be
accepted, so the rule is procedural: generate on the server.

---

## Checking the file

`dist/config/check-production-environment.js`, part of every release since this change.
On the VPS, as root:

```bash
cd /opt/teamviewer-propio/backend/current
runuser -u rc-backend -- node dist/config/check-production-environment.js < /etc/teamviewer-propio/backend.env
```

Root opens the file and hands it over on the standard input, so the code of the release
runs as `rc-backend` (never as root) and the secrets do not travel in arguments or another
file. It starts nothing and connects to nothing.

* It runs the **same functions the backend runs at start**, with `NODE_ENV=production`:
  whatever would stop the start is an `ERROR`.
* It also reports what the start does not see: unknown names (a typo such as
  `CORS_ORIGIN` is silently ignored by the backend), the five variables the service fixes,
  `BOOTSTRAP_ADMIN_*`/`RESET_ADMIN_*` on the server, repeated names, `sslmode` other than
  `verify-full`, placeholder origins (`example.*`, `.invalid`, `.test`, `localhost`, IP
  addresses), a TURN secret coturn would refuse, and TURN variables that would not start
  once `TURN_ENABLED=true`.
* It only accepts lines that systemd and other readers read the same way: `NAME=value`,
  LF, no `export`, no quotes, spaces, `\` or `#` in the value, no comment ending in `\`.
* It prints the origins and STUN/TURN URLs (public) and the length of each secret; never a
  secret, the database URL or its host.
* Exit `0` the backend would start (maybe with warnings), `1` it would not, `2` no input.

Before the first deployment there is no release on the VPS: the first start is the check,
and `journalctl -u remote-control-backend` names the variable. After that, check **before**
every `systemctl restart` that follows an edit.

---

## PostgreSQL (Neon)

* The production project is separate from development. Its schema was created in Prompt 47
  and verified (six tables, nothing pending, no rows). In production the backend never
  changes the schema: no `synchronize`, no extensions, no migrations at start.
* VPS file: the **production** URL, with `sslmode=verify-full` instead of the `require` Neon
  gives (`channel_binding=require` can stay). Pooled or direct both work. TLS is required
  and the certificate validated; Neon's is signed by a public CA, so nothing else is needed.
* `.env.production` keeps the owner role: the schema bootstrap and the administrator
  bootstrap need it. The runtime could use a role without DDL rights: see
  [Risks](#risks).
* Only `.env` is used for development. A development backend pointed at production would
  change its schema at start (unless `DATABASE_SYNCHRONIZE=false`) and close production
  assistances 90 s later.

---

## CORS and domains

No public domain has been chosen, and none is invented here. Until there is one:

| Pending on the domain | Where | Why it waits |
|---|---|---|
| `CORS_ORIGINS` (and `SOCKET_IO_CORS_ORIGINS` if different) | VPS file | The `https://` origin the console will be served from. Without it the production backend **does not start** |
| `server_name` and certificate of the API | Nginx (`infra/backend/nginx/remote-control-backend.conf.example`) | HTTPS for REST and Socket.IO (`/devices`, `/technicians`) |
| `BACKEND_BASE_URL` of the clients | Build of `remote_control_web` and `remote_control_device` | They compile the API address |
| Hosting of the Flutter Web console | Its HTTPS origin | It is the value of `CORS_ORIGINS` |
| `ICE_STUN_URLS`, `ICE_TURN_URLS`, `TURN_REALM`, the coturn certificate | VPS file, `coturn.env` | `turn.<domain>`, and a CA the tablet trusts (not Let's Encrypt) |
| `Strict-Transport-Security` | Nginx | Once the domain is final |

Rules that do not wait: no `*`, no `http://`, no permissive CORS for testing. Socket.IO
uses the same list. Tablets are not browsers and are not affected by CORS.

If the server has to be started before the domain exists (to check it against Neon on
loopback), `CORS_ORIGINS=https://console.invalid` is accepted: `.invalid` can never be
registered, so no browser can use the API with it. The checker warns about it. Replace it
before any client is pointed at the server.

---

## TURN

Same variables and contract as Prompt 42 ([ICE_TURN_CONFIGURATION.md](ICE_TURN_CONFIGURATION.md));
the backend always answers `iceTransportPolicy: "all"`, and nothing configures it.

Until coturn is deployed: `TURN_ENABLED=false`, `ICE_STUN_URLS` and `ICE_TURN_URLS` empty.
Clients get `iceServers: []` and connect directly, as today. A URL that does not answer
is one more candidate that fails in every assistance, so none is written before it works.

Activation, in this order:

1. Domain: `turn.<domain>` → the public IPv4, DNS only (no proxy). Certificate from a CA
   the tablet trusts ([COTURN_DEPLOYMENT.md](COTURN_DEPLOYMENT.md#the-certificate-authority-matters-not-lets-encrypt)).
2. Secret: once, on the coturn host, `openssl rand -hex 32`, written with an editor in
   `coturn.env` ([COTURN_OPERATIONS.md](COTURN_OPERATIONS.md#generating-and-distributing-the-secret)).
3. coturn deployed and its firewall open, at the host and at DigitalOcean
   ([COTURN_DEPLOYMENT.md](COTURN_DEPLOYMENT.md#deployment)). On this VPS TLS goes on 5349:
   443 belongs to Nginx.
4. Checked **from outside**: the checks after deploying, and a credential by hand
   ([ICE_TURN_CONFIGURATION.md](ICE_TURN_CONFIGURATION.md#check-a-credential-by-hand)).
5. VPS file: the same secret in `TURN_AUTH_SECRET` (through an SSH session and an editor),
   `ICE_TURN_URLS` with only the URLs checked in step 4, **`TURN_ENABLED` still `false`**.
   The checker says whether they would be valid once enabled; nothing changes yet.
6. `ICE_STUN_URLS` if wanted, `TURN_ENABLED=true`, check, `systemctl restart
   remote-control-backend` outside support hours. The log says
   `ICE configuration: N STUN URL(s), M TURN URL(s) with 3600 s credentials`.
7. A real assistance, from the console and a tablet.

Turning it off: `TURN_ENABLED=false` and restart; the other values can stay. Rotating the
secret: coturn first, then the backend
([COTURN_OPERATIONS.md](COTURN_OPERATIONS.md#rotating-it)).

---

## The first administrator

`npm run bootstrap:admin:production`, from the development computer (the VPS package has
no `ts-node` and no `scripts/`). **It has not been run.** `npm run bootstrap:admin` is the
development one: it loads `.env` and reads the password from the environment.

What it does:

* The connection comes **only** from `.env.production` (or `--env-file`). `DATABASE_URL`
  or `PG*` in the terminal stop it; a missing file stops it, and `.env` is never used
  instead.
* It proves the target is not development (same URL or endpoint; then the server's system
  identifier, database OID and Neon branch), that TLS is on with the certificate validated,
  that the `users` table has every column of this code, and that the role can insert.
* `--check` changes nothing (one `READ ONLY` transaction) and prints a token tied to that
  database and to its number of accounts and administrators. `--execute --confirm <token>`
  repeats every check and goes on only if nothing changed.
* It asks for the email, the full name and the password **in the terminal**; the password
  twice, not shown, never from an argument, the environment, a file or a pipe (with the
  input redirected it refuses). **10 to 50** characters in production, with upper and lower
  case and a number or a symbol: the rules of `POST /auth/register`, whose minimum of 6 is
  raised to 10. A password this command accepts is also accepted by `POST /auth/login`
  (6 to 50, the same format rules).
* It creates the account with the same code as the development command (`bootstrapAdmin`:
  bcrypt, role `admin` only, active) in **one transaction**, under an advisory lock, after
  checking again that there are as many accounts as during the checks and still no
  administrator. It never changes an existing account. Then it checks the result without
  reading the hash.
* Output: never the URL, the host, the role, its password or the administrator's password.
* Exit: `0` done (or `--check` ready), `1` refused or failed (nothing created), `3` there is
  already an administrator (nothing to do).

Procedure, when authorized:

1. Generate the password in the password manager: new, 10 to 50 characters (fewer than 10
   are refused; a longer one is harder to guess), with upper and lower case and a number or
   symbol. Not one used before, not a development or test one, and not the one in the Git
   history of `.env.template`.
2. PowerShell, in the repository root, on a `main` that contains this change, after
   `npm ci`. The terminal must not have the connection:

   ```powershell
   Get-ChildItem Env: | Where-Object Name -match '^(DATABASE_URL$|PG)'   # nothing
   npm run bootstrap:admin:production -- --check
   ```

   Read it: `Database: neondb`, the Neon server, `TLS: encrypted ..., server certificate
   validated`, `vs development: another server`, `Accounts: 0 user(s), 0 administrator(s)`.

3. ```powershell
   npm run bootstrap:admin:production -- --execute --confirm <token printed by --check>
   ```

   Answer the four questions; paste the password from the manager. It ends with
   `Committed.` and `Verification: 1 administrator(s); <email> is active, has only the role
   admin and its password is stored as a bcrypt hash.`

To see the prompt before the real run: run step 3 and give two **different** passwords,
or press Ctrl+C at the password. Nothing is created, it exits `1`, and the same token still
works.

The history of PowerShell keeps only the token. The first login happens once the console
reaches the deployed backend.

---

## Validation

What this change checked, without the production database:

* The checker and the template: every variable the backend reads, found by scanning
  `src/`, is in its lists; the template holds exactly the required and optional ones, parses
  cleanly, does not start empty, and starts without warnings with the four required ones.
* The administrator command against PostgreSQL 18.7 (the version of production Neon), each
  case in its own database owned by a role without superuser:
  `test/bootstrap-admin-production.db-spec.ts` (read-only `--check`; one `INSERT` and
  nothing else; wrong, foreign or stale token; an existing email; wrong answers and Ctrl+C;
  no or old schema; development reached through another port; two at once; a failure inside
  the transaction; the real command with a redirected input; no secret in any output; no
  connection left open). Removing the advisory lock makes the concurrency case fail.
* The minimum of 10 characters, lowered later from 12: 9 are refused, and 10 are accepted
  when the other rules hold (`src/auth/bootstrap-admin-production.spec.ts`); the same
  against PostgreSQL 18.7 and 19, where the stored hash passes `verifyPassword`, the
  comparison of `POST /auth/login`. Once by hand, against the compiled backend and a local
  database: an administrator created with 10 characters logged in (`200`) and
  `GET /auth/check-status` answered `200`. Nothing else in the backend refuses 10
  characters: `POST /auth/login` and `reset:admin-password` take 6 to 50.
* The password prompt: no echo, backspace (`DEL` and Windows `BS`), arrows, paste, Ctrl+C
  and end of input (`src/common/terminal-prompt.spec.ts`). Not exercised by hand in a real
  Windows terminal.
* `fill-secrets.sh` in Git Bash, on copies of the template: fills both, prints neither,
  changes nothing the second time, keeps an existing value, refuses a repeated name, CRLF
  and a missing file. Not run on Ubuntu.
* The compiled checker from `dist/`, which needs only `pg` and Node built-ins.
* `.gitignore` against `.env`, `.env.production`, copies and `backend.env`, with no tracked
  file ignored.
* Offline, reading the two local files without connecting: `.env.production` defines only
  `DATABASE_URL`; it and `.env` are different Neon endpoints, databases and passwords. The
  production password and host appear in no tracked file, in none of the 158 commits and
  in no commit message.

---

## Risks

| Risk | Status |
|---|---|
| `reset:admin-password` loads `.env` and reads the password from the environment, like the development bootstrap | Not changed here. Before using it against production it needs the same treatment as `bootstrap:admin:production` |
| The runtime `DATABASE_URL` can use the owner role, which can change or drop tables | A role with only `SELECT`/`INSERT`/`UPDATE`/`DELETE` on the six tables would limit a compromised VPS. Not tested yet |
| `.env.production` sits in plain text on the development computer | Ignored by Git. Delete it, or keep it only while it is needed |
| The interactive prompt was tested with simulated keystrokes only | It is Node's own line editor with the echo discarded. Rehearse it first (two different passwords: nothing is created); the first login confirms the password |
| The development `.env` keeps `BOOTSTRAP_ADMIN_PASSWORD` in plain text, and its `JWT_SECRET_KEY` is the public value of `.env.template` | Development only: the production commands do not read that file's variables, and the production backend does not start with a 23-character secret. Clearing the first and replacing the second in development is advisable |
| Without a domain the production backend cannot serve clients | By design: `CORS_ORIGINS` is required and HTTPS only |

---

## Pending steps

**Repository**: review and merge this branch. The checker reaches the VPS with the first
release built from it.

**Neon** (nothing is needed to deploy):

1. Create the first administrator, [as above](#the-first-administrator), when authorized.
2. Optional: a runtime role without DDL rights, in a dedicated change with its tests.

**Domain**: choose it; then the items of [CORS and domains](#cors-and-domains).

**VPS** (`157.245.243.9`), as root, in this order:

1. `setup-vps.sh` ([GITHUB_ACTIONS_DEPLOYMENT.md](GITHUB_ACTIONS_DEPLOYMENT.md#2-the-key-and-the-server)):
   creates the empty file `root:root 0600`, the service and the users. It starts nothing.
2. `stat -c '%U:%G %a' /etc/teamviewer-propio/backend.env` → `root:root 600`.
3. `DATABASE_URL`: from the Neon console of the **production** project, pasted with an
   editor (`nano /etc/teamviewer-propio/backend.env`), `sslmode=verify-full`.
4. `bash /root/rc-setup/infra/backend/fill-secrets.sh`.
5. `CORS_ORIGINS`: the console origin once the domain exists.
6. GitHub configured and the first deployment
   ([GITHUB_ACTIONS_DEPLOYMENT.md](GITHUB_ACTIONS_DEPLOYMENT.md#5-the-first-deployment)).
7. Then: the checker; `curl -i http://127.0.0.1:3000/health/ready` (`200`);
   `ss -ltn 'sport = :3000'` (only `127.0.0.1`); `journalctl -u remote-control-backend -n 50`.
8. Port 3000 never opened, neither in `ufw` nor in the DigitalOcean firewall. Nginx comes
   later, with the domain.
