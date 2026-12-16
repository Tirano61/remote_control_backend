# coturn for remote_control

A TURN server that accepts the credentials `remote_control_backend` issues.
**Nothing here is deployed.**

* Deploying it: [docs/COTURN_DEPLOYMENT.md](../../docs/COTURN_DEPLOYMENT.md)
* Destinations, quotas, hardening:
  [docs/COTURN_SECURITY.md](../../docs/COTURN_SECURITY.md)
* Monitoring, rotation, updates, bandwidth:
  [docs/COTURN_OPERATIONS.md](../../docs/COTURN_OPERATIONS.md)

| | Production | Lab |
|---|---|---|
| Compose | `compose.yaml` | `lab/compose.yaml`, which extends it |
| Values | `coturn.env`, from `coturn.env.example` | set by whoever starts it, new every time |
| Network | the host's | two isolated ones; ports published on one private address |
| Destinations | `peer-policy.conf` | the same, plus one exception |
| Certificate | from a public CA | made at start, gone at stop |

No real secret, certificate or `.env` goes into git: `.gitignore` covers them.

## Lab

It never goes on a server that can be reached from the Internet.

`npm run test:coturn` starts it, changes it between tests and removes it. It needs:

* Docker Engine with Compose 2.24 or later;
* `DATABASE_URL` of a **local, disposable** PostgreSQL, as for `npm run test:db`.
  Never the shared one;
* Chrome, for the WebRTC part. Without it those tests are skipped, and Jest says so.
  `COTURN_LAB_CHROME` if it is not in its usual place.

| Variable | Default | When |
|---|---|---|
| `COTURN_LAB_DOCKER` | `docker` | Docker is not a command of this machine |
| `COTURN_LAB_REPO` | the current directory | Docker sees the repository at another path |
| `COTURN_LAB_ADDRESS` | `127.0.0.1` | the address where the ports are published. Always a private one |

### With Docker inside a WSL distro

How it was validated, without starting Docker Desktop or changing any setting of
Windows or WSL. From PowerShell:

```powershell
wsl --import rc-coturn-lab <empty directory> <alpine-minirootfs.tar.gz> --version 2
wsl -d rc-coturn-lab --exec apk add docker-engine docker-cli docker-cli-compose iptables
wsl -d rc-coturn-lab --exec dockerd          # leave it running; another window

$env:COTURN_LAB_DOCKER  = 'wsl.exe -d rc-coturn-lab --exec docker'
$env:COTURN_LAB_REPO    = '/mnt/d/path/of/the/repository'
$env:COTURN_LAB_ADDRESS = '<address of eth0 in the distro>'
npm run test:coturn

wsl --unregister rc-coturn-lab               # deletes it, with everything inside
```

Docker Desktop and native Linux should work with the defaults, but were not tried.

### By hand

```bash
cd infra/coturn/lab
export COTURN_UID=4321 COTURN_GID=4321 TURN_LISTENING_IP=203.0.113.10
export LAB_TURN_AUTH_SECRET=$(openssl rand -hex 32)
docker compose up -d --wait
docker compose logs coturn
docker compose down
```

The other `LAB_*` variables are in `lab/compose.yaml`.

## Validator

```bash
bin/render-config.sh --env coturn.env --check   # only validates
sh bin/render-config.test.sh                    # its tests: no Docker, no network
```
