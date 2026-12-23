# Continuous deployment of the backend

How a commit of `main` reaches the VPS, how to set it up for the first time, and what
to do when something fails.

**Nothing is deployed yet.** The scripts were run in a disposable Ubuntu 24.04, not on
the VPS, and the workflow has never run on GitHub:
[what was validated](#what-was-validated).

* First time: [Setup](#setup), in order.
* It failed: [Troubleshooting](#troubleshooting).
* The release needs a database change: [Migrations](#migrations), **before** merging.

---

## Architecture

```text
merge to main
   │
   ▼
GitHub Actions: job "verify"                     (no access to the VPS or to Neon)
   npm ci → lint → unit tests → PostgreSQL tests → build → package → start the package
   │  backend.tar.gz + its SHA-256
   ▼
GitHub Actions: job "deploy"                     (only from main)
   │  SSH as `deploy`, with a key that can run one command
   ▼
VPS   /usr/local/sbin/rc-backend-deploy
        upload     checks the SHA-256, the commit and the Node version; installs
        activate   current → releases/<commit>, restart, wait until ready
                   not ready → previous release, restart, wait → the job fails

Internet ──443──► Nginx ──► 127.0.0.1:3000  remote-control-backend.service ──► Neon
```

The VPS never compiles and never runs `npm install`. It has no build tool and does not
need the repository after the setup.

One instance: **every deployment has a cut**, see
[What a deployment interrupts](#what-a-deployment-interrupts).

### Files

```text
.github/workflows/deploy.yml     the workflow
infra/backend/
  setup-vps.sh                   prepares the server; run by hand, as root
  bin/rc-backend-deploy          the only command the CI key can run
  systemd/  sudoers/             the service, and the one thing `deploy` may do as root
  backend.env.example            production variables, empty
  fill-secrets.sh                generates the JWT secrets on the VPS, without showing them
  nginx/                         example of the HTTPS proxy; nobody installs it
  ci/build-artifact.sh           packages a compiled commit
  ci/smoke-test.sh               starts the package against a throwaway PostgreSQL
  ci/deploy-over-ssh.sh          sends and activates it
  lab/lab.sh                     tests all of the above in a disposable machine
```

---

## Requirements

| | |
|---|---|
| VPS | Ubuntu 24.04, Node 24 **installed for every user** (not with nvm under `/root`), Nginx |
| Port 22 | Reachable from the Internet. GitHub-hosted runners have no fixed address: if the DigitalOcean firewall only admits known ones, the deployment cannot connect |
| Memory | 2 GB: the service is limited to 640 MB, coturn to 512 MB |
| Domain and certificate | For Nginx. Not chosen here |
| Database | The schema `main` expects, already in Neon: [first check](#1-the-database) |

---

## Setup

Steps 2 and 5 change the VPS and step 4 changes GitHub. All are done by an administrator.

### 1. The database

In production the backend **never changes the schema** (see [Migrations](#migrations)),
so it has to be right before the first deployment.

**A new, empty production database** (a Neon project of its own) gets its schema once with
`npm run db:bootstrap:production`: [PRODUCTION_DATABASE_BOOTSTRAP.md](PRODUCTION_DATABASE_BOOTSTRAP.md).

**A database that already has the schema**: from the development computer, with
the `.env` that points to Neon:

```bash
npm run schema:diff      # read only: prints the missing SQL, runs nothing
```

It should end with `0 pending statement(s)`. If it does not, review the statements and
apply them as a migration.

**Then give development its own database**, for example a Neon branch. A development
backend connected to the production database:

* changes its schema when it starts, and deletes the columns its code does not know.
  `DATABASE_SYNCHRONIZE=false` in its `.env` avoids this one;
* **closes the production assistances.** At start it takes over the live sessions, and
  90 s later closes, as `SYSTEM`, those whose two ends are not connected to *it*. No
  variable avoids this.

### 2. The key, and the server

On the administrator's computer, in a PowerShell window that stays open until step 4.
This key is only for GitHub Actions. The Deploy Key the VPS already has is a different
one, in the other direction: do not reuse it.

```powershell
$k = "$env:TEMP\rc-deploy"; New-Item -ItemType Directory $k | Out-Null
ssh-keygen -t ed25519 -N '""' -C github-actions-deploy -f "$k\id"
Get-Content "$k\id.pub"
```

On the VPS, as root. Review the script first: it is short, and it says what it creates.

```bash
git clone --depth 1 git@github.com:Balanzas-Hook/remote_control_backend.git /root/rc-setup
echo 'PASTE HERE THE LINE OF id.pub' > /root/github-actions.pub
less /root/rc-setup/infra/backend/setup-vps.sh
/root/rc-setup/infra/backend/setup-vps.sh /root/github-actions.pub
```

It starts nothing and does not touch SSH, Nginx, coturn, the firewall or DNS. Read its
warnings (`AVISO`): one appears if `sshd` would not let `deploy` in.

### 3. The variables

```bash
bash /root/rc-setup/infra/backend/fill-secrets.sh    # both JWT secrets, never shown
nano /etc/teamviewer-propio/backend.env              # DATABASE_URL, CORS_ORIGINS
```

`DATABASE_URL` is the one of the **production** Neon project and ends in
`?sslmode=verify-full`. Neon gives it with `require`, which today does the same, but the
next major version of the driver will stop validating the certificate with it.

They stay on the VPS, in a file only root can read. GitHub never has them.
[Which ones, and how to check the file](PRODUCTION_ENVIRONMENT.md).

### 4. GitHub

**The identity of the server.** On the VPS, from a session you already trust (the
DigitalOcean console, for example):

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

On the computer, ask the network for the same key:

```powershell
ssh-keyscan -t ed25519 157.245.243.9 | Out-File -Encoding ascii "$k\known_hosts"
ssh-keygen -lf "$k\known_hosts"
```

**The two `SHA256:...` must be identical.** If they are not, stop: something is between
you and the server.

**Settings → Environments → New environment → `production`**, with *Deployment branches*
limited to `main`. Then:

| Name | Where | Value |
|---|---|---|
| `VPS_SSH_PRIVATE_KEY` | Secret of the environment | `Get-Content "$k\id" -Raw \| Set-Clipboard`, and paste |
| `VPS_HOST` | Variable of the environment | `157.245.243.9` |
| `VPS_SSH_KNOWN_HOSTS` | Variable of the environment | The line of `$k\known_hosts` that starts with the address, not with `#` |
| `BACKEND_AUTO_DEPLOY` | Variable of the **repository** | **Do not create it yet** |

There is no other secret. Finally, delete the key from the computer:
`Remove-Item -Recurse $k`.

*GitHub Free* does not offer environments in private repositories. Put the same names as
secrets and variables of the repository; the workflow reads them in the same way (not
tried: if GitHub rejects `environment: production`, delete that line). The difference is
that anybody who can push a branch can write a workflow that reads the secret. Requiring
somebody's approval before each deployment needs GitHub Enterprise in a private
repository.

### 5. The first deployment

**Actions → Backend → Run workflow**, branch `main`. The button exists once the workflow
is in `main`.

1. Without ticking *deploy*: it only verifies and builds. It must be green.
2. Ticking *deploy*.

On the VPS:

```bash
rc-backend-deploy status
curl -i http://127.0.0.1:3000/health/ready              # 200 {"status":"ready"}
ss -ltn 'sport = :3000'                                 # only 127.0.0.1
journalctl -u remote-control-backend -n 50
```

A first deployment that fails has nothing to go back to: the job says so, the service
keeps retrying and nothing else on the server is affected.

**The first administrator**, only if the database has none. No HTTP route creates it,
no deployment does, and there is no default account. From the development computer, with
`npm run bootstrap:admin:production` (`--check`, then `--execute --confirm <token>`):
it takes the connection only from `.env.production` and asks for the password in the
terminal. [The procedure](PRODUCTION_ENVIRONMENT.md#the-first-administrator).

It does nothing if there is already an administrator. From then on, accounts are
created from the console by an administrator (`POST /auth/register`).

If the production database started as a copy of the development one, it carries its
administrators and their passwords: change them with `npm run reset:admin-password`,
and deactivate the test accounts.

### 6. Nginx

`infra/backend/nginx/remote-control-backend.conf.example`: copy it to
`/etc/nginx/sites-available`, set the name and the certificate, and:

```bash
ln -s /etc/nginx/sites-available/remote-control-backend.conf /etc/nginx/sites-enabled/
nginx -t && systemctl reload nginx
curl -i https://api.<domain>/health
```

The example also limits each source address to 20 requests per second (bursts of 200)
and 200 open connections, and answers `429` beyond that. The backend has its own limits
for the login, per address, and takes the address from the `X-Forwarded-For` that this
file writes: keep `$remote_addr` there. If a CDN is ever put in front, all the clients
would share the address of the CDN, and both limits have to be reviewed first.

Port 3000 is never opened. If coturn runs on this server with TLS, it has to use 5349:
443 belongs to Nginx.

### 7. Automatic deployments

Only after a manual deployment worked, and the console and a tablet were tested against
it: create the **repository** variable `BACKEND_AUTO_DEPLOY` with the value `true`.
From then on every merge to `main` is deployed. Delete it, or set anything else, to turn
it off again.

---

## The workflow

| Started by | Verifies and builds | Deploys |
|---|---|---|
| Push to `main` | yes | only with `BACKEND_AUTO_DEPLOY` = `true` |
| *Run workflow* on `main` | yes | only with *deploy* ticked |
| *Run workflow* on another branch | yes | never |
| Pull request | — | never: there is no such trigger |

* `GITHUB_TOKEN` can only read the code. Actions are the official ones, pinned by commit;
  PostgreSQL is pinned by digest.
* One run at a time, and the one in progress is never cancelled. GitHub keeps only the
  newest of the waiting ones. The server has its own lock too.
* Before connecting, `deploy` checks that its commit is still the last one of `main`.
  Re-running an old run fails there instead of deploying old code, and so does a run
  overtaken by a newer merge: the run of the newer one deploys.
* The private key only reaches the step that uses it.

### The package

`dist`, the production dependencies for Linux, and a `RELEASE` file with the commit and
the Node ABI. 13 MB compressed, 110 MB installed. No TypeScript, tests, scripts or
variables.

* Its SHA-256 goes from the job that tested it to the server, which checks it again.
* The same commit with the same Node version gives the same file, byte by byte.
* It is started before being accepted, as the server will start it. That catches a
  production dependency declared under `devDependencies`, which no test notices.
* No package runs installation scripts in it.

---

## The server

```text
/opt/teamviewer-propio/backend/       deploy:rc-backend 0750
    current -> releases/<commit>
    releases/<commit>/                read-only once installed
    shared/deployments.log            date, commit, result
    shared/verified/                  releases that were ready: where a rollback may go
/etc/teamviewer-propio/backend.env    root 0600; no deployment touches it
/usr/local/sbin/rc-backend-deploy     root
/etc/sudoers.d/remote-control-backend-deploy
/etc/systemd/system/remote-control-backend.service
```

The active release and the last ones that worked are kept, five in total. The rest are
deleted after a successful deployment.

### Users

| | `deploy` | `rc-backend` |
|---|---|---|
| For | Receiving releases | Running the backend |
| Access | SSH key of GitHub Actions. No password | None |
| Can run | `rc-backend-deploy upload`, `activate` and `status` | — |
| As root | `systemctl restart remote-control-backend.service`, exactly | Nothing |
| Writes | `releases/` and `shared/` | Nothing |

The key opens no shell, no terminal, no tunnel and no file transfer, and `deploy` cannot
change its own `authorized_keys`. It is not in the `docker` group.

**What this does not prevent.** Whoever has the key can install code, and that code runs
as `rc-backend` with the variables of the backend, `DATABASE_URL` included. It is
inherent to deploying automatically. The key is worth as much as the database: whoever
can change `main` or the secrets of the repository can reach it.

### systemd

* Starts with the server. After a crash it restarts in 2 s, and waits more each time up
  to 60 s, without giving up: if Neon goes down, the backend comes back on its own.
* `SIGTERM` closes it in order: sockets, `lastDisconnectedAt` of the tablets, database.
  At most 20 s.
* `NODE_ENV=production`, `LISTEN_ADDRESS=127.0.0.1`, `PORT=3000` and `TZ=UTC` are fixed
  in the service, and win over the variables file. Changing the port means changing
  Nginx and `rc-backend-deploy` too.
* No privileges, a read-only file system and no access to the files of coturn or the
  certificates.

```bash
systemctl status remote-control-backend
journalctl -u remote-control-backend -f
systemctl restart remote-control-backend       # after changing a variable
```

**Dates.** The date columns have no time zone and Node writes its local time. With
`TZ=UTC` they agree with the ones PostgreSQL generates in Neon. Rows that a development
backend wrote from Argentina are shown three hours early.

### What a deployment interrupts

Between the old process closing and the new one answering, REST answers `502` through
Nginx and both Socket.IO namespaces disconnect. In the lab it was half a second, with
PostgreSQL next to it; with Neon expect a few. With a failed release, up to two minutes
until the previous one is back.

* An **active assistance** is not closed: the video and the control travel over WebRTC.
  Both ends have up to 90 s after the start to reconnect and rejoin; if one does not, the
  session is closed as `SYSTEM`. See [REALTIME.md](REALTIME.md#backend-restart).
* An assistance **being established** usually fails and has to be started again.
* Every tablet shows as offline until it reconnects.

Deploy outside support hours. The deployment does not restart or touch coturn, Nginx,
Flutter Web, the firewall or DNS.

---

## Production variables

In `/etc/teamviewer-propio/backend.env`, `NAME=value`. Nothing else goes there, and no
secret of it goes to GitHub.

| Variable | | |
|---|---|---|
| `DATABASE_URL` | **required** | The Neon connection string, with `?sslmode=verify-full`. Without encryption or without validating the certificate it does not start, except against this same machine |
| `JWT_SECRET_KEY` | **required** | Signs the technicians' tokens. Its own, not the development one. At least 32 characters |
| `DEVICE_JWT_SECRET` | **required** | Signs the tablets' tokens. Different from the previous one. At least 32 characters |
| `CORS_ORIGINS` | **required** | `https://` origins of the web console, without path or final slash. No `*` and no `http://` |
| `SOCKET_IO_CORS_ORIGINS` | optional | The ones of `CORS_ORIGINS` |
| `DEVICE_JWT_EXPIRES_IN` | optional | `24h`. A number and its unit: `s`, `m`, `h` or `d` |
| `SOCKET_IO_PING_INTERVAL_MS`, `SOCKET_IO_PING_TIMEOUT_MS` | optional | `10000` each. [REALTIME.md](REALTIME.md) |
| `REMOTE_SESSION_DISCONNECT_GRACE_MS`, `REMOTE_SESSION_CONNECTING_TTL_MS`, `REMOTE_SESSION_STARTUP_RECOVERY_MS` | optional | `60000`, `120000`, `90000` |
| `ICE_STUN_URLS`, `TURN_ENABLED`, `ICE_TURN_URLS`, `TURN_AUTH_SECRET`, `TURN_CREDENTIAL_TTL_SECONDS` | optional | No STUN and no TURN. [ICE_TURN_CONFIGURATION.md](ICE_TURN_CONFIGURATION.md) |

* These rules only apply with `NODE_ENV=production`. Development works as before.
* `NODE_ENV`, `PORT`, `LISTEN_ADDRESS` and `TZ` have no effect here.
  `DATABASE_SYNCHRONIZE=true` stops the backend from starting.
* A missing or invalid value also stops it. `journalctl` says which one.
* Changing `JWT_SECRET_KEY` logs out every technician. Changing `DEVICE_JWT_SECRET` makes
  every tablet log in again with its credential; it does not lose its enrollment.
* Before restarting after an edit, check the file with the release's own rules:
  [Checking the file](PRODUCTION_ENVIRONMENT.md#checking-the-file).
* `bootstrap:admin:production` and `reset:admin-password` need the development tools: they
  run from the development computer, not on the VPS.

Types, defaults, rules and which ones are secret: [PRODUCTION_ENVIRONMENT.md](PRODUCTION_ENVIRONMENT.md#inventory).

---

## Health checks

| | Answers `200` when | Who uses it |
|---|---|---|
| `GET /health` | the process serves HTTP | an external monitor, through Nginx |
| `GET /health/ready` | PostgreSQL also answers and has every column this version uses | the deployment, on loopback. Nginx answers `404` |

Neither says anything about the version, the configuration or Neon. The reason of a `503`
is in `journalctl`.

A release is good when `/health/ready` answers `200` within 90 s **and** the same process
is still there, and ready, 10 s later.

Do not point a monitor at `/health/ready`: every request is a query, and Neon would never
suspend.

---

## Rollback

**Automatic**, when the new release does not become ready. `current` goes back to the
previous release, the service restarts and is checked again. The job ends in red either
way:

| The job says | The backend |
|---|---|
| *No desplegado* | never stopped |
| *la versión anterior está activa de nuevo* | works, with the previous version |
| *no está listo. Tampoco con la versión anterior* | is down, and probably not because of the release: PostgreSQL or a variable |
| *No había una versión anterior* | is down; the first deployment failed |
| *Resultado desconocido* | the connection was cut. The server finishes on its own, rollback included |

**By hand**, when the release is ready but does something wrong:

```bash
rc-backend-deploy status              # what is installed and what worked
rc-backend-deploy activate <commit>   # minutes faster than a revert
```

Then revert the change in `main`: otherwise the next merge brings it back.

**The database does not go back.** No rollback undoes a migration, and that is why they
have to be compatible with the previous release.

---

## Migrations

The backend used to adapt the schema at start (`synchronize`). With automatic deployments
that is dangerous: it also **deletes** the columns the code no longer declares, so a
rollback would have destroyed the data of the newer version. With `NODE_ENV=production`
it is off, and cannot be turned on. Development works as before.

Now a person applies the change, before the release that needs it:

1. **See what is missing.** From the branch, against a copy of production (a Neon
   branch): `npm run schema:diff`. Review it: TypeORM proposes deleting whatever it does
   not know, and does not notice a changed condition in a partial index.
2. **Keep it compatible with the version that is running.** It will run with the new
   schema until the deployment ends, and again after a rollback.

   | | |
   |---|---|
   | Safe | a table, an index (`CONCURRENTLY`), a column that is nullable or has a default |
   | In two releases | deleting or renaming. First a release that no longer uses it; the SQL, when there is no longer any intention of going back |

3. **Write it** in [migrations/](../migrations/README.md#writing-a-migration), with its
   entry in the registry of `npm run db:migrate:production`.
4. **Rehearse it** on a Neon branch of production: `npm run db:migrate:production` with
   `--env-file` pointing to the branch (`--check`, `--execute`, `--verify`), and start both
   versions against it.
5. **Back up.** Create a Neon branch of production, or `pg_dump`, and write down the
   time.
6. **Apply it** to production: `npm run db:migrate:production -- --check`, review, then
   `--execute --confirm <token>`. Each migration in its own transaction, with the role that
   owns the tables. `CREATE INDEX CONCURRENTLY` goes by hand, on its own.
   [How](../migrations/README.md#applying-them-to-production).
7. **Merge.** Only now: with `BACKEND_AUTO_DEPLOY`, the merge deploys.

If somebody forgets steps 1 to 6, the new release finds columns missing, is not considered
ready and the previous one comes back. That barrier is not free: until the rollback (up to
90 s) the new release answers `500` to everything that reads the tables it expects, and its
startup recovery may close the live assistances as `SYSTEM`. It only looks at missing
tables and columns, not at types, indexes or constraints.

The reviewed SQL of each migration is kept in [migrations/](../migrations/README.md), with
its way back when there is one. Pending for the production database created on
2026-12-17: `20261222_admin_deletion.up.sql` (deleting users and devices), before the
release that brings `DELETE /auth/users/:id` and `DELETE /devices/:id`. Its deployment on
2026-12-23 failed for that reason and went back to `f9e9e80`. Also pending, before the
release that brings `PUT /device/applications` and `GET /devices/:id/applications`:
`20261223_device_application_inventory.up.sql` (two new tables, nothing existing changes),
with its own [step-by-step procedure](../migrations/README.md#20261223_device_application_inventory-step-by-step).
The command applies, in order, whichever of the two is still pending; `--check` says
which.

A further step, when wanted: the role in `DATABASE_URL` without permission to change
tables.

---

## Updating

* **The backend**: merge to `main`.
* **The service, the command, the sudo rule or the CI key**: deployments do not change
  them. `git pull` in `/root/rc-setup` and run `setup-vps.sh` again; it keeps the
  variables. It does not restart the service:
  `systemctl restart remote-control-backend`.
* **Rotating the key**: new pair, `setup-vps.sh` with the new `.pub` (it replaces the
  previous one), and the secret in GitHub. To cut access right away:
  `rm /var/lib/rc-backend-deploy/.ssh/authorized_keys`.
* **Node, to another major version**: in the workflow, in `setup-vps.sh` and on the VPS
  together. In between, the server refuses the packages and the backend keeps running.
* **The actions**: their commit and the comment with the version, from the official
  repository.

## Troubleshooting

| Symptom | Where to look |
|---|---|
| `Falta configurar en GitHub: ...` | The name, and whether it is in the environment or the repository |
| `VPS_SSH_PRIVATE_KEY no es una clave privada valida` | The whole file has to be pasted, with its first and last lines |
| `Host key verification failed` | The server is not the expected one. Was it recreated? Verify the fingerprint again (step 4). Never turn the check off |
| `Permission denied (publickey)` | `journalctl -u ssh`. Run `setup-vps.sh` again with the right `.pub`; check `AllowUsers` |
| `Connection timed out` | Port 22 at the DigitalOcean firewall |
| `main ya esta en ...` | A newer commit exists: run the workflow again, not the old run |
| `otra version de Node o arquitectura` | Node on the VPS and in the workflow do not match |
| `El proceso termino al arrancar` | `journalctl -u remote-control-backend`: a variable, or Neon unreachable |
| `No quedo lista en 90 s` | The same: `Not ready: ...` says whether PostgreSQL does not answer or a column is missing |
| `hay otro despliegue en marcha` | Wait. The lock disappears with the process that holds it |
| `ya esta instalada con otro contenido` | That commit was rebuilt with another Node version. If it is not the active one, delete its directory as root |
| Nginx answers `502` | The backend is down or restarting: `rc-backend-deploy status` |
| `429` without a `code` | The limits of Nginx: `grep limiting /var/log/nginx/error.log` |
| `429` with `AUTH_RATE_LIMITED` for everybody at once | Nginx is not sending the client's address in `X-Forwarded-For` |
| The console logs in but receives no events | The `Upgrade` headers in Nginx, and `SOCKET_IO_CORS_ORIGINS` |

---

## What was validated

2026-12-16. Nothing was run on the VPS, on GitHub or against Neon.

**In a disposable Ubuntu 24.04** (WSL: systemd 255, OpenSSH 9.6, sudo 1.9.15, Nginx 1.24,
Node 24.24, coturn 4.19.2), on a development computer:

* The steps of `verify`, in order and in a clean clone: lint, unit tests, PostgreSQL
  tests on the same image, build, package and start.
* `infra/backend/lab/lab.sh`, 109 checks, with the same scripts the workflow and the VPS
  use:

  | | |
  |---|---|
  | Package | same commit, same bytes; no sources, tools or variables in it |
  | Build or tests failing | the step fails, and nothing is packaged |
  | Installation and update | v1 → v2; same release again; only loopback; as `rc-backend` |
  | Rollback | release that does not start, that dies after 8 s, that needs a migration; none before it to go back to |
  | SSH | another server identity, unauthorized key, server down, connection cut halfway: the server finishes the rollback on its own |
  | Missing secrets | named, before connecting |
  | Two at once | the second one is refused |
  | PostgreSQL down | both releases fail, it says so, and the service recovers when PostgreSQL does |
  | Permissions | no shell, tunnel, file copy, Docker, other service or variables for `deploy` |
  | Variables | the same file after every deployment |
  | Schema | no DDL in PostgreSQL's log after creating it |
  | Secrets | none of the planted values in any log or package |
  | Login limit | applied through Nginx, also when the client forges its address |
  | Isolation | same Nginx process and same coturn container; SSH and firewall unchanged |

* A technician and a tablet (Socket.IO clients) through Nginx with an `ACTIVE` session,
  during a deployment: 0.44 s of `502`, both back in 1 s, `lastDisconnectedAt` stored, and
  the session still `ACTIVE` after the recovery window.
* A restart of the machine: the backend starts on its own. It uses about 50 MB.

**The workflow file** was only checked locally: syntax, triggers, permissions, pinned
versions, and the condition of `deploy` with every combination of event, branch and
variable.

**Not validated**: GitHub Actions itself (runner, environment, secrets, concurrency, the
PostgreSQL service); the network between GitHub and the VPS; Neon; the real domain and
certificate; the memory of the VPS with coturn and Nginx under load; the real console and
tablet. The [first deployment](#5-the-first-deployment) is that test.
