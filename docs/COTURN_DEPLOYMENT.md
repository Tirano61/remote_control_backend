# coturn: architecture, configuration and deployment

How to run the TURN server that `remote_control_backend` issues credentials for:
what is in `infra/coturn`, how each topology is configured, what has to exist
before a public deployment, and what was and was not validated.

**No TURN server is deployed.** Everything below was run on one machine, in an
isolated lab. That shows the configuration does what it says. It does not show
that two Internet networks connect through it, nor that a public server with it
is secure.

Related documents:

* [COTURN_SECURITY.md](COTURN_SECURITY.md): destinations, quotas, hardening, and
  what is not covered.
* [COTURN_OPERATIONS.md](COTURN_OPERATIONS.md): monitoring, secret rotation,
  certificates, updates, rollback and bandwidth.
* [ICE_TURN_CONFIGURATION.md](ICE_TURN_CONFIGURATION.md): how the backend issues
  the credentials (Prompt 42). Nothing in that contract changed.

---

## Architecture

```text
remote_control_web                                   remote_control_device
      │  ice-config (User JWT)        ice-config (Device JWT)  │
      └───────────────► remote_control_backend ◄───────────────┘
                          TURN_AUTH_SECRET
                                 ┆  the same value, no connection
                          static-auth-secret
      ┌──────────────────────► coturn ◄────────────────────────┐
      │  UDP 3478, TCP 3478, TLS 5349 or 443                   │
      └── packets already encrypted end to end (DTLS-SRTP) ────┘
                    one UDP relay port per allocation
```

* coturn is a separate Linux host. It is never part of NestJS.
* The backend never contacts it. With coturn down it keeps issuing
  configurations, and connections that need no relay are not affected.
* Both clients receive its public URLs from the backend, at run time. Nothing is
  compiled into them.

## Files

```text
infra/coturn/
  compose.yaml               production template: host network, hardened
  turnserver.conf.template   coturn 4.19.2 configuration, without values
  peer-policy.conf           destinations the relay refuses
  coturn.env.example         variables of one deployment
  firewall/coturn-egress.nft second barrier, in the kernel
  bin/render-config.sh       validates the variables and writes generated/
  bin/render-config.test.sh  its 46 tests
  bin/install-certificate.sh certificate renewal without a restart
  lab/                       the isolated lab (README.md)
test/coturn/                 npm run test:coturn
```

`generated/`, `*.env`, certificates and keys are ignored by git.

`render-config.sh` exists because **coturn does not refuse a bad configuration**.
Without a certificate it logs a warning and keeps running with no TLS; without
quotas it has no limits; with a private address it announces candidates nobody can
reach. The script refuses to write the file in all those cases, and never prints
the secret.

---

## Configuration

`turnserver.conf.template`, and why:

| Directive | Why |
|---|---|
| `use-auth-secret`, `static-auth-secret` | The "TURN REST API" credentials the backend signs. No permanent users, no anonymous access |
| `realm` | The DNS name of the server. coturn sends it in its challenge and clients sign with it; the backend does not need to know it |
| `listening-ip`, `relay-ip`, `external-ip` | Always explicit; see *Topologies* |
| `min-port`, `max-port` | 49152–50175: 1024 relay ports, one per allocation |
| `unauthorized-ratelimit` | At most 10 `401` per second and source over UDP, where the source can be forged |
| `user-quota`, `total-quota`, `max-bps`, `max-allocate-lifetime` | [Quotas](COTURN_SECURITY.md#quotas) |
| `no-tcp-relay` | WebRTC only relays UDP |
| `no-multicast-peers`, `denied-peer-ip` | [Destinations](COTURN_SECURITY.md#destinations) |
| `prometheus-address=127.0.0.1` | The metrics have no authentication |
| no `verbose` | It logs every request and the address of every candidate |

The lab renders this same template. It can only add exceptions (`--lab`).

### Ports

| Port | Protocol | Who | Required |
|---|---|---|---|
| 3478 | UDP | clients: STUN and TURN | yes |
| 3478 | TCP | clients: TURN where UDP is blocked | yes |
| 5349 (or 443) | TCP | clients: TURN over TLS | with `turns:` |
| 49152–50175 | **UDP** | relayed media, from any address | **yes** |
| 80 | TCP | certificate validation (HTTP-01), if used | only then |
| 9641 | TCP | metrics | **never open**: loopback |
| 22 | TCP | administration | restricted to known addresses |

Opening only 3478 is the usual mistake: allocations succeed, a `relay` candidate
appears, and no packet arrives. Media goes through the relay ports.

### UDP, TCP and TLS

Three different things, all from the client to coturn. The relayed side is always
UDP.

| URL | What it solves |
|---|---|
| `turn:host:3478?transport=udp` | NAT on either side. The best path: preferred when it works |
| `turn:host:3478?transport=tcp` | Networks that block UDP. **Not encrypted**: the username travels in clear text |
| `turns:host:5349?transport=tcp` | Networks that only allow TLS. What it adds is getting through, not confidentiality: the media was already encrypted |

**443.** The networks that need TLS most often allow only 443. Set
`TURN_TLS_LISTENING_PORT=443` and the URL `turns:host:443?transport=tcp`. A host
that already serves HTTPS on that address cannot do both: use a host, or a second
IP, only for coturn. Do not put coturn behind an HTTP reverse proxy; TURN is not
HTTP.

`compose.yaml` can bind 443 without root, through `NET_BIND_SERVICE`, because it
starts `turnserver` directly. With a shell in between, the image's own entrypoint
included, `no-new-privileges` takes that permission away: coturn logs `Cannot bind
local socket to addr: Permission denied` and **keeps running without that port**.
Checked both ways with the host network.

---

## Topologies

`TURN_LISTENING_IP` is always an address of a real interface (`ip addr`). The
script refuses to announce a private or reserved address.

### Public IP on the interface (recommended)

```text
TURN_LISTENING_IP=<public address>
TURN_EXTERNAL_IP=
```

The `relay` candidates carry that address. Nothing else is needed.

### Behind NAT

Many cloud providers give the machine a private address and map a public one to
it.

```text
TURN_LISTENING_IP=<private address of the interface>
TURN_EXTERNAL_IP=<public address>
```

It renders `external-ip=<public>/<private>`. Requirements:

* the mapping must be 1:1, keeping port numbers: relay port 49200 outside is 49200
  inside;
* the provider's firewall has to allow the same ports as the host's.

The `/<private>` part matters. With it, coturn allows that address as a
destination, which is what lets two relays of the same server talk to each other
(both ends on networks without UDP). Without it, the destination policy would
refuse them. Both checked in the lab.

### Container

The production template uses `network_mode: host`:

* each published port costs Docker a rule and, by default, a process. A relay range
  is hundreds of ports, and the image's own documentation advises against it;
* a bridge adds another NAT, so the announced address would always need
  `external-ip`.

The cost is that coturn sees every network of the host. That is why the host should
be dedicated, and why there are two destination barriers.

A bridge with published ports is what the lab uses. It is valid for a small range,
with `TURN_EXTERNAL_IP` set.

### IPv6

Not configured: coturn listens and relays on IPv4. Phones on IPv6-only carriers
reach an IPv4 server through the carrier's NAT64, as long as the URL uses a **name**
and not an address. The destination policy already covers IPv6 for the day it is
enabled.

---

## DNS

One record, `turn.<domain>` → the public IPv4. No wildcard. If the domain is behind
a CDN or HTTP proxy, this record has to be **DNS only**: those proxies do not carry
TURN.

Use the name in every URL. The certificate is for the name, and the server can move
without touching the clients.

## TLS

| | |
|---|---|
| Versions | TLS 1.2 and 1.3. 1.1 is refused (checked) |
| Files | `TURN_TLS_DIR/fullchain.pem` and `privkey.pem`, mode `0400`, owned by the container's user |
| Validation | `render-config.sh` checks the pair, the name and the expiry |
| Renewal | `bin/install-certificate.sh`, without a restart: [COTURN_OPERATIONS.md](COTURN_OPERATIONS.md#certificates) |

### The certificate authority matters: not Let's Encrypt

The two clients do not trust the same authorities:

* **Chrome** uses its own root store: any public CA works.
* **The tablet** does not use Android's. Native libwebrtc verifies `turns:` against
  a list of roots compiled into the library. The one DEVICE builds with
  (`io.github.webrtc-sdk:android:150.7871.01`, from `flutter_webrtc`
  1.6.2+hotfix.2) has 36, and **ISRG Root X1 / X2, the roots of Let's Encrypt, are
  not among them**. The plugin offers no way to change the verifier.

So with a Let's Encrypt certificate `turns:` would work for the technician and
fail on the tablet, silently: one candidate less. Roots that are in the list:
DigiCert, GlobalSign (R1, R3, R6), GTS Root R1–R4, USERTrust, COMODO, Entrust, Go
Daddy, Starfield, AffirmTrust.

Candidate: Google Trust Services, free and over ACME. Whatever the CA, check that
the chain it really serves ends in one of those roots:

```bash
openssl s_client -connect turn.example.net:5349 -servername turn.example.net \
  -showcerts </dev/null 2>/dev/null | grep -E '^ *[0-9]+ s:|^ *i:'
```

This comes from reading the library. `turns:` has not been run on the T10A: that
test is required before relying on it. Updating `flutter_webrtc` can change the
list.

---

## Backend configuration

The variables are those of Prompt 42 (`src/config/ice.config.ts`), checked against
the code. Names and addresses are examples.

```text
ICE_STUN_URLS=stun:turn.example.net:3478
TURN_ENABLED=true
ICE_TURN_URLS=turn:turn.example.net:3478?transport=udp,turn:turn.example.net:3478?transport=tcp,turns:turn.example.net:5349?transport=tcp
TURN_AUTH_SECRET=<the same value as in coturn.env>
TURN_CREDENTIAL_TTL_SECONDS=3600
```

* The backend accepts any printable ASCII in the secret. `render-config.sh` only
  accepts hexadecimal and base64: `#`, quotes and `\` have a meaning in coturn's
  file.
* `iceTransportPolicy` stays `all`. Forcing `relay` breaks connections with this
  destination policy:
  [why](COTURN_SECURITY.md#do-not-force-icetransportpolicy-relay).
* Each URL is one more allocation per network interface of each client. If TLS on
  443 is available, plain TCP is the first one to drop.

---

## Before deploying

Nothing of this has been chosen, contracted or changed.

| Requirement | Detail |
|---|---|
| Server | Dedicated Linux, with a public IPv4, or a private one mapped 1:1 |
| Provider | Inbound and outbound UDP allowed, including the relay range. Know how traffic is billed |
| Resources (estimate) | 1 vCPU, 1 GB of RAM, 10 GB of disk, 100 Mbit/s symmetric for a pilot of 10 simultaneous assistances. In the lab, 5 relayed at 2 Mbit/s each used 5 % of one CPU and 29 MB. A VPS core is slower: measure again |
| Operating system | A distribution with support, Docker Engine and the Compose plugin, nftables, NTP running |
| Domain | `turn.<domain>` |
| Certificate | From a CA the tablet trusts (above) |
| Firewall | The ports of the table, at the host **and** at the provider |
| Secret | Generated once: [procedure](COTURN_OPERATIONS.md#generating-and-distributing-the-secret) |
| Monitoring | [What to watch](COTURN_OPERATIONS.md#monitoring), and who receives the alerts |
| Backend | Prompt 42 deployed, and the clients with DEVICE Prompt 49 and WEB Prompt 37 |

## Deployment

Reproduced step by step in a disposable Linux, with the host network and a
throwaway certificate.

```bash
# 1. A user of its own. Its uid goes to coturn.env.
useradd --system --no-create-home --shell /usr/sbin/nologin coturn; id coturn

# 2. The files, and the variables.
cp -r infra/coturn /opt/remote-control-coturn && cd /opt/remote-control-coturn
cp coturn.env.example coturn.env && chmod 600 coturn.env    # and fill it in

# 3. The certificate, and the configuration. Both validate before writing.
bin/install-certificate.sh coturn.env /path/of/the/certificate
bin/render-config.sh --env coturn.env

# 4. The kernel barrier. -c checks only.
nft -c -f generated/coturn-egress.nft && nft -f generated/coturn-egress.nft

# 5. The service.
docker compose --env-file coturn.env up -d --wait
docker compose --env-file coturn.env logs coturn | grep -E 'WARN|ERROR'   # nothing
```

* Make step 4 permanent by including the generated file from `/etc/nftables.conf`.
  **Load it again whenever `render-config.sh` runs with other ports**: with stale
  rules the kernel drops coturn's answers on the new port to anything local.
* Set the backend variables and restart it only after the checks below pass.

### Checks after deploying

From a machine **outside** the server's network:

```bash
IMAGE=coturn/coturn:4.19.2-r0
# STUN over UDP: prints the public address of this machine.
docker run --rm --entrypoint turnutils_stunclient $IMAGE turn.example.net

# TLS: "Verify return code: 0 (ok)".
openssl s_client -connect turn.example.net:5349 -servername turn.example.net \
  -verify_hostname turn.example.net </dev/null 2>/dev/null | grep 'Verify return'

# Closed: this must fail.
curl -m 5 http://turn.example.net:9641/metrics
```

Then, with a live session and the two real clients:

1. the console's *Conexión WebRTC* panel says *TURN* when the two ends are on
   networks with no direct path: a phone's hotspot and an office network, for
   example;
2. the same with UDP blocked on the technician's side (TCP), and with only 443
   open (TLS);
3. `turns:` on the **tablet**, with the real certificate;
4. an assistance of more than 10 minutes, and one that survives a Wi-Fi loss;
5. FINALIZAR, and `turn_total_allocations` goes back down.

Until those runs exist, "different networks" remains unproven.

---

## The lab

How to start it, with Docker on this machine or in a WSL distro:
[`infra/coturn/README.md`](../infra/coturn/README.md). It inherits the production
service, so it runs the same image, user, limits and restrictions. What differs:
its network, a throwaway certificate, and one `allowed-peer-ip` for the
documentation range that plays the part of the Internet.

The suite drives it: production modules of the backend on a local PostgreSQL, a
minimal TURN client that sees every error code, and two real peer connections in
headless Chrome.

### Results

2026-12-16. coturn 4.19.2 (official image, pinned digest), Chrome 159, Docker
29.10 in a disposable WSL distro. `npm run test:coturn`: 40 tests.

| | What | Seen |
|---|---|---|
| **A** | Valid credentials, both ends, issued by the endpoints | allocation, and data to a peer and back |
| **B** | Credential, expiry, participant or username altered | `401` each |
| **C** | Expired | `401` for a new allocation |
| **D**, **E**, **F** | UDP, TCP, TLS | allocation and data in the three; WebRTC video and control in the three |
| **G** | Pair **selected** by Chrome | `relay` → `relay`, with `relayProtocol` udp, tcp and tls |
| **H** | Traffic through coturn's network | at least the media received, in and out |
| **I**, **J** | `user-quota` and `total-quota` | `486`; per participant, not per credential; released on close. `max-bps` trims the excess |
| **K** | Forbidden destinations | `403` for 16 IPv4 and 14 IPv6, encodings of an IPv4 included; addresses just outside the ranges accepted. Control: without the policy, the internal service answers |
| **L** | Renewal | an allocation outlives its credential and its nonce; a new one needs a new credential; the renewed one does not serve the old allocation (`441`) |
| **M** | Reconnection with the previous allocation alive | both coexist; the new one works |
| **N** | Backend without TURN | `iceServers: []`, no credential |
| **O** | Logs | neither the secret nor any credential |

Infrastructure failures:

| Failure | Clients | Backend |
|---|---|---|
| coturn stopped | UDP times out, TCP and TLS refuse; a relayed connection goes to `disconnected` / `failed`; a relay-only negotiation stays in ICE `new` | keeps issuing; unaware |
| Port that does not answer | timeout, not an error | the same |
| Wrong credential, or a different secret on each side | `401`, no relay candidate | the same; coturn's log says which |
| Quota used up | `486`, one candidate less | the same |
| Drain (`SIGUSR1`) | existing relays go on, new ones get `403` | the same |
| Restart | allocations are lost; the next negotiation works | the same |

In none of them does anybody gain access: authorization is the backend's and the
clients', and none of it depends on coturn. With the session closed, or without a
token, no credential is issued.

### The production console

The lab of WEB Prompt 37 (`tool/ice_turn`), from a copy of `remote_control_web`
`13f4f99`, pointed at this coturn:

| Scenario | With this policy |
|---|---|
| D, M: relay forced, TCP | pass |
| L: nothing forced | pass |
| C, F, K: relay forced, UDP | **do not connect**; with private destinations allowed, all three pass |

That lab rewrites the backend's `all` to `relay`. That is the combination described
in [COTURN_SECURITY.md](COTURN_SECURITY.md#do-not-force-icetransportpolicy-relay),
and how it was found.

---

## Limitations

* One machine. No Internet, no carrier NAT, no real firewall, no packet loss.
* The other end was Chrome. The T10A was not used; it was validated with TURN over
  UDP and TCP in DEVICE Prompt 49 and WEB Prompt 37, **without** this destination
  policy and without TLS.
* TLS used a throwaway CA that Chrome was told to accept. With the default
  settings it refused it, as it should.
* One server: no redundancy. If it fails, so do the connections that need a relay.
* IPv4 only.
* The CPU figures are from this computer.

## Recommendations

1. A dedicated host, with a public IP on its interface.
2. TLS on 443 from the start, with a certificate the tablet accepts.
3. Keep `iceTransportPolicy: all`.
4. Start with the quotas of the template and adjust them with
   [the formula](COTURN_SECURITY.md#quotas) and real numbers.
5. Subscribe to coturn's security advisories: 19 were published in 2026.
6. Two real networks before announcing it works.
