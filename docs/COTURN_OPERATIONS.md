# coturn: operations

Running the TURN server once it is deployed. Deployment:
[COTURN_DEPLOYMENT.md](COTURN_DEPLOYMENT.md). Reasons behind the limits:
[COTURN_SECURITY.md](COTURN_SECURITY.md).

Commands run on the server, as an administrator, from the deployment directory:

```bash
dc() { docker compose --env-file coturn.env "$@"; }
```

**Signals are always sent from inside**, with `dc exec -T coturn sh -c 'kill -USR2 1'`
and never with `docker kill -s`. Docker marks a container that received **any**
signal that way as stopped by hand, and `restart: unless-stopped` stops working:
after the next crash or reboot, coturn does not come back. Measured with both.

---

## Monitoring

| Question | How |
|---|---|
| Is it running? | `dc ps`: `healthy`. The check asks for a STUN answer over UDP every 30 s |
| Is it reachable? | Only from outside: `turnutils_stunclient` and `openssl s_client` from another network |
| Did it start well? | `dc logs coturn \| grep -E 'WARN\|ERROR'`. `Cannot bind` and `Certificate file not found` do **not** stop it |

### Metrics

`http://127.0.0.1:9641/metrics`, Prometheus format, without authentication and only
on loopback. Remotely, through SSH:

```bash
ssh -L 9641:127.0.0.1:9641 <server>
```

| Metric | Use |
|---|---|
| `sum(turn_total_allocations)` | Live allocations, with `protocol` `udp` or `tcp` (TLS counts as `tcp`) |
| `turn_auth_credential_failures{cause=…}` | `integrity_mismatch`: a different secret on each side. `expired`: clocks, or an old credential |
| `turn_unauthenticated_401_dropped_responses` | Somebody is sending a flood |
| `turn_total_traffic_rcvb`, `_sentb` | Bytes exchanged with clients |
| `turn_total_traffic_peer_rcvb`, `_peer_sentb` | Bytes exchanged with destinations |

Each `401` that starts a normal authentication counts in
`turn_unauthenticated_401_requests`: that one growing is not a problem.

**The traffic metrics only count finished allocations** (measured: 0 while one was
live). For the bandwidth of this moment, read the host's network card:
`/proc/net/dev`, `vnstat` or the provider's panel.

Do not enable `prometheus-username-labels`: every session would create new series.

### What leaves no trace

Measured at the production log level. Neither the log nor the metrics say that

* a quota was reached (`486`);
* a TLS handshake failed.

So they are watched from outside: allocations against the quota, and a periodic TLS
connection.

### Alerts to start with

| Alert | Threshold |
|---|---|
| Container not `healthy` | 2 minutes |
| STUN or TLS from outside | 2 failures in a row |
| `sum(turn_total_allocations)` | 280 (70 % of `TURN_TOTAL_QUOTA`) |
| `integrity_mismatch` growing | any sustained growth |
| Outgoing bandwidth | 70 % of the plan, and the monthly volume |
| Certificate | 14 days before it expires |
| Clock | NTP out of sync. The backend computes the expiry and coturn judges it |

### Logs

```bash
dc logs --since 1h coturn
```

| Line | Meaning |
|---|---|
| `credentials … are wrong (message integrity …)` | Different secrets, or an invented credential |
| `credentials … have expired` | Old credential, or clocks |
| `A peer IP … denied in the range` | **Normal** with private addresses: every tablet announces one |
| `401 rate-limit exceeded from …` | A flood, or many clients behind one address |

The username ends in `technician-<session id>` or `device-<session id>`: it is how
a line is matched with the backend's log.

A successful connection logs nothing. To follow one, add `verbose` to the template,
render, restart, and **undo it**: it records the addresses of clients and
candidates.

---

## Secrets

### Generating and distributing the secret

```bash
openssl rand -hex 32
```

* Generate it on the server itself, and write it with an editor. Not as an argument
  of a command: it stays in the shell's history and is visible in the process list.
* It goes to two places: `coturn.env` (0600) and the backend's secret store. Take it
  through the password manager or an SSH session. Not by chat, email, tickets or
  git.
* Never the same as `JWT_SECRET_KEY` or `DEVICE_JWT_SECRET`. The backend does not
  start if it is.

### Rotating it

`TURN_AUTH_SECRET_PREVIOUS` makes coturn accept two at once. Reproduced in the lab
with the production template.

1. In `coturn.env`: the new secret in `TURN_AUTH_SECRET`, the old one in
   `TURN_AUTH_SECRET_PREVIOUS`. Then `bin/render-config.sh --env coturn.env` and
   [restart with a drain](#restarting).
2. In the backend: the new `TURN_AUTH_SECRET`, and restart it.
3. After one `TURN_CREDENTIAL_TTL_SECONDS` (one hour by default): empty
   `TURN_AUTH_SECRET_PREVIOUS`, render and restart.

In the other order the backend would sign with a secret coturn does not know: `401`
for everybody who needs a relay.

Limitations:

* coturn reads its file only at start, so each step restarts it. Restarting drops
  the relayed connections that are alive; the direct ones are not affected.
* Changing the secret does not cut the allocations that already exist. Only the
  restart does.

**Alternative without restarts**, evaluated and not adopted. coturn can read its
secrets from a SQLite database on every authentication. Measured: adding and
removing one with `turnadmin` took effect at once, and a live allocation signed with
the removed one went on. It costs a writable file with the secret and the secret in
the arguments of `turnadmin`. It is worth it if rotating with live assistances
becomes frequent.

### If the secret leaked

No grace period: the new one in both places, `TURN_AUTH_SECRET_PREVIOUS` empty, and
`dc restart coturn`, which also ends the allocations opened with it.

---

## Certificates

```bash
certbot renew --deploy-hook '/opt/remote-control-coturn/bin/install-certificate.sh /opt/remote-control-coturn/coturn.env'
```

It copies the files with the right owner, validates them **before** replacing the
ones in use, and tells coturn to read them (`SIGUSR2`). Measured: new connections
get the new certificate, live allocations go on, and one for another name is
rejected without touching the current one.

The CA has to be one the tablet trusts:
[not Let's Encrypt](COTURN_DEPLOYMENT.md#the-certificate-authority-matters-not-lets-encrypt).
Check it again if the CA changes its chain.

---

## Restarting

| | Command | Effect |
|---|---|---|
| Drain | `dc exec -T coturn sh -c 'kill -USR1 1'` | Live relays go on, new ones get `403`. With none left, coturn ends and Docker starts it with the new configuration |
| At once | `dc restart coturn` | Every relayed connection is cut. Clients recover by themselves with new credentials |

A drain can be long, and **meanwhile nobody new gets a relay**. It waits for
assistances in progress, for those connected directly (they keep relays reserved)
and for allocations abandoned after a network loss, up to 10 minutes. Measured: 12 s
from closing the last one to accepting again.

With few assistances, the simplest is a moment without any:
`sum(turn_total_allocations)` at 0 and `dc restart coturn`.

If the ports changed, reload the kernel barrier too:
`nft -f generated/coturn-egress.nft`.

## Updating

coturn published 19 security advisories in 2026. Watch
[its releases](https://github.com/coturn/coturn/releases) and
[advisories](https://github.com/coturn/coturn/security/advisories); a serious one
does not wait for the next maintenance.

1. Read the ChangeLog: options change name and defaults between minor versions.
2. Change version **and** digest in `compose.yaml` **and** `lab/compose.yaml`:
   `docker buildx imagetools inspect coturn/coturn:<version>` prints the digest.
3. `npm run test:coturn`. It fails if a directive is no longer recognized.
4. On the server: note the current digest, copy the files, render, `dc pull`, and
   `dc up -d --wait`. It recreates the container: the same effect as a restart.
5. The [checks from outside](COTURN_DEPLOYMENT.md#checks-after-deploying).

Base image updates with the same version have another digest: the `-rN` suffix.

## Rolling back

| What | How |
|---|---|
| A version or a configuration | The previous files, `render-config.sh`, `dc up -d --wait` |
| **The whole relay** | `TURN_ENABLED=false` in the backend, and restart it. It stops sending TURN URLs; the rest works as without TURN. Connections that need a relay do not connect |
| The kernel barrier | `nft delete table inet remote_control_coturn` |

The second one is the emergency switch: it needs no change in the clients or in
coturn.

## Backup

There is no data. Keep `coturn.env` (it has the secret: encrypted, in the password
manager), the files of `infra/coturn` in use, and the record of the firewall and
DNS. `generated/` is produced again, and a certificate is issued again.

A new server: the steps of
[COTURN_DEPLOYMENT.md](COTURN_DEPLOYMENT.md#deployment), then the DNS record. A low
TTL on it (300 s) shortens the change.

---

## Problems

| Symptom | Look at |
|---|---|
| No `relay` candidate | Port 3478 from outside; `turn_auth_credential_failures`; the quotas |
| `relay` candidate, but it does not connect | **The relay ports** (UDP) in both firewalls; `TURN_EXTERNAL_IP` |
| It works over UDP and not over TLS | Certificate, name, CA (on the tablet), port 443 actually open |
| TLS works in the console and not on the tablet | The CA |
| `401` for everybody | Different secrets; clocks; the backend was not restarted |
| `401` for some | Expired credentials: the client is reusing them |
| Recoveries fail after several network losses | `TURN_USER_QUOTA` |
| Connections that repeat `failed` | Somebody forced `iceTransportPolicy: relay` |
| It did not come back after a reboot | A signal sent with `docker kill -s`. `dc up -d` |
| The console says *TURN* on one LAN | The direct path is blocked between them. It works, and it costs traffic |

---

## Bandwidth

### Overhead of the relay

Measured at coturn's network card against the media received, on a synthetic
1200×1920 scroll, both ends relayed:

| Transport | In | Out |
|---|---|---|
| UDP | +4 to 5 % | +4 to 5 % |
| TCP | +6 to 8 % | +2 to 4 % |
| TLS | +9 to 10 % | +7 % |

### Per assistance

What the tablet's screen produced, from earlier runs on the T10A (WEB Prompts 35
and 37, DEVICE Prompt 49). It varies by a factor of 100 with what is on the screen:
**there is no "bitrate of an assistance"**.

| Scenario | Reference | Video | Through the relay, per hour, **each way** |
|---|---|---|---|
| Still screen | 10–40 kbit/s | 40 kbit/s | 0.02 GB |
| Mostly looking, some actions | 14 MB in 380 s | 0.3 Mbit/s | 0.14 GB |
| Working on it | 4.4 MB in 46 s | 0.8 Mbit/s | 0.38 GB |
| Scrolling without a pause | median while scrolling | 2.1 Mbit/s | 1.0 GB |
| Worst case, sustained | highest peak | 6 Mbit/s | 2.8 GB |

```text
GB per hour, each way = Mbit/s × 0.45 × 1.05        (× 1.10 with TLS)
```

The tablet's side is an upload: its Wi-Fi or mobile plan limits it before the server
does.

### In and out

The relay receives each packet once and sends it once. The server's network carries
**twice** the video: once in, once out. It is the same when both ends use the relay,
because the step between the two relays does not leave the machine.

Providers do not bill the same thing: only outgoing traffic, both, the larger one,
or a flat rate with a cap. For the same hour at 0.8 Mbit/s:

```text
WebRTC delivered to the technician      0.36 GB   what getStats() says
billed, outgoing only                   0.38 GB
billed, both directions                 0.76 GB
```

### Simultaneous assistances

Each direction, with UDP. All of them through the relay, which is the worst case.

| Simultaneous | At 0.3 Mbit/s | At 0.8 Mbit/s | All scrolling (2.1) | All at their peak (6) |
|---|---|---|---|---|
| 1 | 0.3 Mbit/s | 0.8 | 2.2 | 6.3 |
| 5 | 1.6 | 4.2 | 11 | 32 |
| 10 | 3.2 | 8.4 | 22 | 63 |
| 25 | 7.9 | 21 | 55 | 158 |

Measured: 5 at once asking for 2 Mbit/s each, 10.8 Mbit/s in and the same out.

The peaks do not usually coincide. A 100 Mbit/s server has room for a pilot of 10
even if they did.

### Per month

```text
GB out per month = hours of assistance × fraction relayed × GB per hour

100 h, all relayed, at 0.8 Mbit/s       38 GB
100 h, 30 % relayed, at 0.8 Mbit/s      11 GB
100 h, all relayed, scrolling           99 GB
```

**The fraction that needs a relay is unknown.** It depends on the networks of the
real customers, and today nothing counts it on the backend: the console shows it one
by one. Measure it in the pilot before comparing providers.
