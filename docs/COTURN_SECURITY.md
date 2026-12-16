# coturn: security

What the TURN server could be abused for, what stops it, and what nothing here
stops. Deployment: [COTURN_DEPLOYMENT.md](COTURN_DEPLOYMENT.md). Daily use:
[COTURN_OPERATIONS.md](COTURN_OPERATIONS.md).

*Measured* means observed with coturn 4.19.2 in the isolated lab. A lab does not
prove that a public server is secure.

---

## What TURN gives access to

A TURN credential lets its holder reserve a relay and choose where it sends
packets. It does not join a remote session, pass signaling, see the screen or
control a tablet: those are the backend's authorization and the DTLS keys of both
ends, and coturn takes part in neither.

| Risk | Answer |
|---|---|
| Using the server without permission | Credentials signed by the backend for a participant of a live session. No anonymous access |
| Reaching the server's private network through it | [Destinations](#destinations), twice |
| Consuming its bandwidth or ports | [Quotas](#quotas) |
| Using it to attack a third party | Bandwidth per allocation; `401` rate limit for spoofed sources |
| A leaked credential | Short validity. It cannot be revoked one by one |
| A leaked secret | Anybody can sign credentials: [rotate at once](COTURN_OPERATIONS.md#if-the-secret-leaked) |
| A vulnerability in coturn | Pinned and updated version, no privileges, kernel barrier |

## Authentication

`use-auth-secret` with the backend's secret. *Measured*, over UDP, TCP and TLS:
no credentials, an altered credential, another participant's username, a longer
expiry and an expired credential all get `401`.

Two limits of the scheme, both *measured*:

* **A closed session does not cancel its credential.** The backend issues nothing
  more (`409`), but coturn accepts the one already issued until it expires. It
  buys relay bandwidth, not access to the tablet.
* **An allocation outlives its credential.** coturn checks the expiry when the
  allocation is created, not on its refreshes, even after the nonce is renewed.
  Removing the secret does not end it either. Only a restart does.

STUN answers without credentials. It is how a client learns its public address,
and it reveals nothing else.

---

## Destinations

`peer-policy.conf`, in every deployment.

| Denied | |
|---|---|
| Loopback | `127.0.0.0/8`, `::1`; also by coturn itself |
| "This network" | `0.0.0.0/8`, `::` (by coturn itself). Linux routes `0.0.0.0` to loopback |
| Private | `10/8`, `172.16/12`, `192.168/16`, `fc00::/7` |
| Carrier NAT | `100.64/10`: also internal networks of some providers |
| Link-local | `169.254/16`, `fe80::/10`, with the cloud metadata address |
| Platform services | `192.0.0.0/24`, `168.63.129.16` (Azure's, a public address) |
| Reserved, documentation, benchmarking, multicast | the rest of IANA's special-purpose registry |
| IPv6 | **everything outside `2000::/3`**, and inside it Teredo, 6to4 and documentation |

Encodings of an IPv4 inside an IPv6 (`::ffff:10.0.0.1`, `64:ff9b::`, `2002::`) are
refused too (*measured*).

Three things that are easy to get wrong:

* **An IPv6 range must not start at `::`.** coturn reads that as "no lower bound",
  and every IPv4 sorts before any IPv6: `::-1fff:…` denies **the whole IPv4
  Internet**. *Measured*: the first version of this file did it, and only a test
  with public addresses outside the ranges showed it. The range starts at `::1`.
* **`allowed-peer-ip` wins over `denied-peer-ip`.** One line opens a hole in the
  whole list. `render-config.sh` refuses them outside the lab.
* **Ranges are `A-B`.** CIDR is not accepted, and coturn does not start with it.

### The server's own address is reachable

coturn allows its own relay address as a destination: the public one is not in any
denied range, and behind NAT it allows the private part of `external-ip` by itself,
**even though `10/8` is denied** (*measured*). Two relays of the same server need it
to talk to each other, which happens when both ends are on networks without UDP.

The consequence: any other UDP service of the host listening on that address can be
reached through the relay. *Measured* with one on port 5353. Hence a dedicated host,
and the next section.

### Second barrier, in the kernel

`firewall/coturn-egress.nft` limits what the coturn **user** can send, whatever its
configuration says:

* to the host itself, only the relay ports, the TURN ports and the metrics;
* nothing to a private or reserved range.

*Measured*: the packet to port 5353 arrived without it and was dropped with it;
relay to relay, the three transports and the health check kept working.

It is not redundant. Five advisories of coturn were ways around its own list:
CVE-2020-26262, CVE-2026-27624, CVE-2026-53450, CVE-2026-73212 and CVE-2026-73213.
All are fixed in 4.19.2.

It does not open ports and does not replace the inbound firewall.

### Do not deny more

Clients are seen at their public addresses, so no legitimate destination is in the
list. Clients also announce private addresses (the tablet, its Wi-Fi one). coturn
answers `403` to those and logs `A peer IP … denied`: it is **normal**, not an
attack.

An installation where a client can only be reached at a private address (a VPN, or
a TURN server inside an office) is another topology and needs its own policy.

### Do not force `iceTransportPolicy: relay`

The backend sends `all`. With `relay`, this policy breaks connections:

| ICE policy | Private destinations | Negotiations that passed through `failed` |
|---|---|---|
| `relay` | denied | 46 of 48 |
| `all` | denied | **0 of 48** |
| either | allowed | 0 of 96 |

*Measured* in Chrome, with a private candidate that arrives first. With `relay` the
client has no other pair while the rest of the candidates arrive: the `403` ends
its only one, and `connectionState` goes through `failed`. Chrome recovers by
itself, but **both applications tear the connection down when they see it**, and
the console repeats the cycle. With `all`, its own candidates are still trying.

If `relay` is ever wanted (to hide addresses, for example), first either the
clients have to tolerate that state, or the private ranges have to be denied only
in the kernel, which is silent.

The same could happen to a browser whose company policy forbids it direct UDP
(`WebRtcIPHandling`), because it has no candidates of its own. Not tested.

---

## Quotas

| Variable | Value | What it limits |
|---|---|---|
| `TURN_USER_QUOTA` | 40 | Simultaneous allocations of one participant in one session |
| `TURN_TOTAL_QUOTA` | 400 | Simultaneous allocations of the server |
| `TURN_MAX_BPS` | 1500000 | **Bytes** per second, per allocation and direction: 12 Mbit/s |
| relay ports | 1024 | One per allocation |
| `max-allocate-lifetime` | 600 s | What an abandoned allocation can last |

`render-config.sh` refuses zero, which coturn reads as unlimited.

### An assistance is not one allocation

A client reserves one per URL and network interface, sometimes two for TLS, and
keeps some of them even when the direct path wins. *Measured* with the three URLs:

```text
technician, a PC with two interfaces   8
the other end                          5
still reserved after connecting directly, both ends   8
```

And after losing the network nobody releases them: over UDP they stay until they
expire, up to 600 s. Over TCP and TLS they go when the server sees the connection
close, which a network that vanishes in silence also delays.

```text
user-quota  >=  allocations per negotiation × (1 + network losses in 10 minutes)
            40  =            8              × (1 + 4)

total-quota >=  assistances × 13 × 3 (margin for abandoned ones)
           400  ≈      10      × 13 × 3
```

Renewing credentials gives no extra quota: it counts the participant, not the
credential (*measured*).

**Too tight is worse than too loose.** Going over the limit (`486`) refuses the
recovery of a legitimate assistance, and
[leaves no trace in the log](COTURN_OPERATIONS.md#what-leaves-no-trace). Raise
`TURN_USER_QUOTA` for PCs with many virtual adapters or VPNs.

### What they do not limit

* **Total bandwidth.** One credential could use 40 × 12 Mbit/s, more than the
  server has. The real ceiling is the network card, the provider's plan and the
  bandwidth alert.
* `bps-capacity` looks like the answer and is not. It **reserves** `max-bps` for
  each allocation, including the idle ones. *Measured* with room for two and a
  half: the third got half the speed, and the fourth `486`.
* `max-bps` allows twice the highest peak seen on the T10A (6 Mbit/s). Lowering it
  degrades scrolling before it saves anything.

---

## Container

| | |
|---|---|
| User | A dedicated one, not root, and not `nobody`: the firewall and the file permissions identify it |
| Filesystem | Read only. `/tmp` and `/var/lib/coturn` in memory: nothing persists |
| Capabilities | All dropped but `NET_BIND_SERVICE`, without which the image does not start |
| `no-new-privileges` | yes |
| Limits | CPU, memory, processes and open files |
| Image | Official, pinned by version and digest. Never `latest` |
| Administration | No telnet CLI, no web panel, no database |

## Secrets and personal data

Where the secret is:

```text
the backend's environment
coturn.env                    0600, the administrator
generated/turnserver.conf     0400, the coturn user
```

It is not in the repository, the image, the arguments of any process, the
container's environment, `docker inspect` or any log (*measured* for the last two).

The log at the production level (`info`, without `verbose`) has:

* no credential, secret, token or SDP;
* the username on authentication errors: an expiry and the id of the session, which
  authorizes nothing;
* the address of refused destinations.

With `verbose` it also records the address of every client and of every candidate
it was allowed to reach. Use it for a diagnosis, for minutes, and turn it off. IP
addresses are personal data: logs are kept for at most 50 MB.

## Not covered

* Denial of service by volume. That is the provider's.
* A compromised host: whoever is root there has the secret. That is why it is
  different from the JWT secrets, which the backend enforces.
* Who uses the relay for what: coturn only sees encrypted packets.
* Revoking one credential.
* An external security review, and any test from the Internet.
