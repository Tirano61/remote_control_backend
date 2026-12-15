# ICE configuration and ephemeral TURN credentials

How the backend tells each end of a remote session which STUN/TURN servers to
use, how it mints the temporary TURN credentials, how to configure it, and what
it does not guarantee.

The REST contract (request, response, errors) is in
[ENDPOINTS.md](ENDPOINTS.md#get-remote-sessionsidice-config). Nothing here
changes the Socket.IO contract in [REALTIME.md](REALTIME.md).

Where a statement says *measured*, it was checked against **coturn 4.19.2**
(Alpine package, local, UDP and TCP on port 3478) with credentials issued by this
backend over HTTP. No public TURN server was deployed, and `turns:` (TLS) was not
tested.

---

## Architecture

```text
remote_control_web                         remote_control_device
      │ GET /remote-sessions/:id/ice-config        │ GET /device/remote-sessions/:id/ice-config
      │ (User JWT)                                 │ (Device JWT)
      └──────────────► remote_control_backend ◄────┘
                       authorizes against PostgreSQL,
                       signs with TURN_AUTH_SECRET
                                 ┆ same secret, no connection between them
                              coturn
      └────────── TURN allocation with that credential ──────────┘
```

* The backend is **not** a STUN or TURN server and never talks to coturn. The two
  only share a secret: the backend signs, coturn recomputes the signature.
* Nothing is stored: no table, no column, no cache. A credential exists only in
  the response that carries it.
* TURN relays packets that are already encrypted between both ends (DTLS-SRTP).
  A TURN credential lets its holder reserve a relay, nothing else: it does not
  join a session, pass signaling or decrypt media.

Code:

```text
src/config/ice.config.ts                  environment variables, validated at start-up
src/remote-sessions/ice/
  ice-config.service.ts                   authorization and response
  turn-credentials.ts                     the HMAC credential
  ice-config-rate-limit.ts                limit and its 429
  *-ice-config.controller.ts              the two endpoints
```

## Endpoints

```text
GET /remote-sessions/:id/ice-config          User JWT — roles admin, tecnico
GET /device/remote-sessions/:id/ice-config   Device JWT
```

Both use the same service. They are reads: they do not create or change the
session, write to PostgreSQL, emit events or take part in signaling.

### Response without TURN

```json
{
  "iceServers": [{ "urls": ["stun:turn.example.net:3478"] }],
  "iceTransportPolicy": "all",
  "expiresAt": null,
  "ttlSeconds": null
}
```

With no STUN either, `iceServers` is `[]`: the same configuration the clients
use today. `expiresAt` and `ttlSeconds` are `null` exactly when the response has
no credential; nothing in it expires.

### Response with TURN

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
      "credential": "<base64, 28 characters>"
    }
  ],
  "iceTransportPolicy": "all",
  "expiresAt": "2026-12-15T14:40:00.000Z",
  "ttlSeconds": 3600
}
```

`iceServers` and `iceTransportPolicy` have the names and types of
`RTCConfiguration`. *Measured*: Chrome 159 accepts the whole body as the argument
of `new RTCPeerConnection(...)` and connects, also with the relay forced, over
TURN/UDP and TURN/TCP.

`iceTransportPolicy` is always `all`: direct paths first, the relay when there is
no other.

---

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `ICE_STUN_URLS` | empty | Comma-separated `stun:` / `stuns:` URLs, at most 8 |
| `TURN_ENABLED` | `false` | `true` or `false` |
| `ICE_TURN_URLS` | empty | Comma-separated `turn:` / `turns:` URLs, at most 8. Required with `TURN_ENABLED=true` |
| `TURN_AUTH_SECRET` | empty | Same value as coturn's `static-auth-secret`. Required with `TURN_ENABLED=true` |
| `TURN_CREDENTIAL_TTL_SECONDS` | `3600` | Integer from 300 to 86400 |

Valid combinations: nothing, STUN only, TURN only, STUN + TURN.

Rules, checked once at start-up. **An invalid value stops the application from
starting**, with an error that names the variable (and the position in a list)
and never repeats the value:

* **URLs**: `stun:host[:port]`, `turn:host[:port][?transport=udp|tcp]`, and their
  `stuns:` / `turns:` forms. Lowercase scheme; the host is a DNS name, an IPv4 or
  an IPv6 in brackets; no user, path or other parameter. A single malformed URL
  makes `new RTCPeerConnection(...)` throw in the browser, which would break every
  session, including the ones that need no relay. Repeated URLs are sent once.
* **`TURN_AUTH_SECRET`**: at least 32 printable ASCII characters, no spaces, and
  different from `JWT_SECRET_KEY` and `DEVICE_JWT_SECRET` (this secret also lives
  on the coturn host). Anyone who receives a credential can try secrets offline
  against it, so it has to be random: `openssl rand -hex 32`.
* **`TURN_ENABLED=false`** (or absent): the other TURN variables are neither
  validated nor used, no credential is issued and no TURN URL is sent. Relaying
  can be switched off without deleting the rest.

At start-up the log says what is in force, without URLs or secrets:

```text
[IceConfigService] ICE configuration: 1 STUN URL(s), 2 TURN URL(s) with 3600 s credentials
```

Changing any of these variables needs a restart.

---

## Credential format

The "TURN REST API" scheme that coturn implements with `use-auth-secret`:

```text
username   = "<expiry, Unix seconds>:<subject>"
credential = base64( HMAC-SHA1( TURN_AUTH_SECRET, username ) )

subject    = technician-<remote session id>
           | device-<remote session id>
```

The algorithm is coturn's, not a choice of this backend. Reproduce it with:

```bash
printf '%s' '<username>' | openssl dgst -sha1 -hmac '<secret>' -binary | openssl base64
```

The subject:

* ties coturn's logs to the session and the end that used the relay. It carries no
  name, email, `publicId`, technician id or device id. The session id is not a
  secret and authorizes nothing, but on non-TLS transports the username travels in
  clear text;
* does not change when the credential is renewed. coturn applies `user-quota` to
  this part, so the quota is per participant and session (*measured*);
* uses only `[a-z0-9-]`. coturn refuses usernames with spaces, quotes or `\`.

Altering the expiry, the participant or the password gives `401` (*measured*).

---

## Authorization

| Who asks | Result |
|---|---|
| The session's technician, session `CONNECTING` or `ACTIVE` | `200` |
| The session's device, session `CONNECTING` or `ACTIVE` | `200` |
| Another technician or device, or an `admin` who is not its technician | `404`, like a session that does not exist |
| Either participant, session `CLOSED` | `409` |
| Deactivated technician or device, superseded User JWT, credential revoked by a re-enrollment, expired token, token of the other identity | `401` |
| User without role `admin` / `tecnico` | `403` |

The participant always comes from the token. Identifiers in the query string or
the body are not read.

### Checked when issuing, not only when the request arrives

The guards validate the token first. Then a short transaction locks with
`FOR SHARE` and re-reads:

1. the identity row: the user is active with the same token generation, or the
   device is active and — in a separate statement — its credential is still the
   current one;
2. the session row, with the ownership in the `WHERE`.

`FOR SHARE` conflicts with the locks that the deactivations, the re-enrollment and
every close take on those rows, so each pair is strictly ordered:

```text
revocation or close commits first   the request waits, reads the new state
                                    -> 401 / 409, nothing issued
the request locks first             the revocation or close waits for it
                                    -> issued BEFORE they were confirmed
```

Identity first, session second is the order the revocations use, and the support
request is never locked, so they cannot deadlock with each other. Two ICE
requests never wait for each other. Back from the transaction, the in-process
revocation barrier (`IdentityRevocationService`) is checked once more, with no
`await` before returning.

What this does not cover: a response already written to the network arrives when it
arrives. "Issued before the revocation" can be read by the client a moment after
it.

### Revocation does not reach coturn

**An issued credential stays valid in coturn until it expires, even if the session
is closed or its owner is revoked** (*measured*: after closing the session the
endpoint answers `409`, and coturn still accepts an unexpired credential). The
scheme has no way to revoke one credential; only rotating the secret invalidates
them, all at once.

What that credential allows is consuming relay bandwidth until it expires. Access
to the tablet is cut by the mechanisms that already existed and do not depend on
TURN: the session closes, signaling rejects every message, the sockets of a
revoked identity are closed, and the clients tear down the peer connection (see
[REALTIME.md](REALTIME.md#webrtc-is-not-cut-by-this-event-alone)). Bound the rest
with a short TTL and coturn's quotas.

---

## Expiry and renewal

Four different things:

| | What it is | Who decides |
|---|---|---|
| 1. Validity of the credential | Until when coturn accepts it for a **new** allocation | `TURN_CREDENTIAL_TTL_SECONDS` |
| 2. Life of an existing allocation | A relay already reserved, kept alive by the client's periodic refreshes | coturn and the client's WebRTC stack |
| 3. Renewing the configuration | Asking the endpoint again: another username, another expiry | the client, while the session is live |
| 4. WebRTC renegotiation | A new `RTCPeerConnection`, or an ICE restart: the only moment a new credential is used | the clients |

*Measured* with a 300 s credential, over UDP and TCP, 25 s after it expired:

```text
existing allocation   refresh, permission and new channel   accepted
new allocation        expired credential                    401
new allocation        renewed credential                    accepted
existing allocation   refresh with the RENEWED credential   441
```

coturn checks the expiry when it looks up the key, which it then keeps for that
TURN session. So with coturn a relayed connection survives the expiry of the
credential it was created with, and a renewed credential is of no use to it: it
belongs to the next negotiation.

**This does not guarantee a long session.** It was observed for seconds after the
expiry, not for hours, on one version of one server. If coturn restarts, the
network changes or the allocation is lost, the client needs a new negotiation and
for that a valid credential. Another TURN server may check the expiry on every
refresh and drop the relay at `expiresAt`; with one of those, the TTL has to cover
the longest assistance. What a client can rely on is that, while the session is
authorized, it can always get a fresh configuration.

### Clocks

The expiry is computed with the backend's clock and judged with coturn's: keep both
synchronized (NTP). A client should use `ttlSeconds`, counted from the moment it
received the response, rather than comparing `expiresAt` with its own clock.

---

## Rate limit

Per participant (technician or device). It counts every request that passes the
guards with a valid id, whatever the answer, so trying random session ids uses it
up too:

```text
20 requests in a burst, then one every 3 s
```

Above that: `429` with `code: ICE_CONFIG_RATE_LIMITED` and `retryAfterSeconds`. No
credential is issued, the ones already issued stay valid and the session is not
affected.

It is a safety net, not a recovery policy. One request per negotiation, the
console's recovery schedule (0, 5, 15 and 30 s, restarted on every reconnection)
and the retries of a failed request fit in it. The two ends are counted
separately. The counters live in the memory of the instance, like the presence: a
restart resets them, and several instances would count separately.

The signaling limits did not change.

---

## Security summary

* `Cache-Control: no-store` on every response that could carry a credential, and
  on the `404`, `409` and `429` of these routes. `Pragma` and `Vary` would add
  nothing: no cache may store the response.
* Credentials are never in a URL, a log line, a Socket.IO message or a SQL
  statement. The log only says which participant of which session received one.
* `TURN_AUTH_SECRET` never leaves the process; no response or error contains it.
* TURN URLs come only from the environment, never from a client.
* Clients must not persist, log or display `credential` (or `username`).

## Compatibility

Clients that do not call these endpoints are not affected: no existing route,
response, Socket.IO event or session rule changed, creating a session does not
require an ICE configuration, and the backend starts with none of these variables.
The PostgreSQL schema did not change.

---

## Contract for the clients

Common to both:

1. Ask **once per new `RTCPeerConnection`**, right before creating it, with the id
   of the live session. Every recovery builds a new connection, so every recovery
   asks again.
2. Pass `iceServers` and `iceTransportPolicy` as they come. `urls` is always a
   list. `username` and `credential` are only on the TURN entry.
3. Keep it in memory for that connection only. Do not reuse it for another one, or
   for another session.
4. A running connection does not need renewal by timer: a new credential does
   nothing for it. A client that later supports ICE restart on the same connection
   has to ask first and apply the result with `setConfiguration`.
5. Do not block the assistance on this request. Use a short timeout.

| Answer | What to do |
|---|---|
| `200` | Build the connection with it |
| `409` | The session is over: read `.../current` and stop |
| `401` | Same handling as on any other route of that identity |
| `404` | Not this participant's session; a backend older than this endpoint also answers `404`. Read `.../current`: if the session is live, negotiate with the built-in configuration |
| `429` | Wait `retryAfterSeconds`, or negotiate with the built-in configuration |
| `500`, network error, timeout | Negotiate with the built-in configuration, as today. Networks that need a relay will not connect; the next recovery asks again |

### remote_control_web

* `GET /remote-sessions/:id/ice-config` with the User JWT, before each offer. A
  simple `fetch`: the CORS configuration already allows it.
* `WebRtcIceServer` models one URL and no credentials today; it needs `List<String>`
  plus optional `username` / `credential`, kept out of `toString` and logs.
* A TURN server that refuses the credential leaves ICE in `new` with relay-only
  policy; the establishment watchdog (WEB Prompt 36) covers it.

### remote_control_device

* `GET /device/remote-sessions/:id/ice-config` with the Device JWT, before
  answering each offer that creates a peer connection. The console's answer
  deadline keeps running meanwhile (10 s for a recovery offer).
* `WebRtcIceServer` already takes a list of URLs; it needs `username` /
  `credential`, with the same care about logs. Never write them to secure storage.
* The tablet's clock may be wrong: use `ttlSeconds`, not `expiresAt`.

---

## coturn example

Illustrative; the domain, addresses and limits have to be chosen for the real
deployment. `static-auth-secret` is the value of `TURN_AUTH_SECRET`.

```text
# /etc/turnserver.conf
listening-port=3478
tls-listening-port=443
cert=/etc/coturn/fullchain.pem
pkey=/etc/coturn/privkey.pem
realm=turn.example.net
fingerprint

use-auth-secret
static-auth-secret=<TURN_AUTH_SECRET>

# Relay port range, also open in the firewall (UDP).
min-port=49152
max-port=65535
# Only behind NAT: external-ip=<public>/<private>

# The relay must not be a door into its own network.
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255

# Abuse limits. See the note about user-quota.
user-quota=40
total-quota=400
max-bps=1500000
```

```text
# Backend
ICE_STUN_URLS=stun:turn.example.net:3478
TURN_ENABLED=true
ICE_TURN_URLS=turn:turn.example.net:3478?transport=udp,turn:turn.example.net:3478?transport=tcp,turns:turn.example.net:443?transport=tcp
TURN_AUTH_SECRET=<the same secret>
```

* **`user-quota` must not be tight.** A peer connection can reserve one allocation
  per TURN URL and network interface, and one abandoned by a network loss stays
  reserved until its lifetime ends (600 s is what WebRTC clients usually ask for).
  A quota for a single connection would refuse the recovery with `486`.
* `max-bps` is in **bytes** per second and per TURN session. The WEB audit measured
  peaks near 6 Mbit/s (0.75 MB/s) while scrolling.
* Add the IPv6 ranges if the host has IPv6, and any other internal network it can
  reach. *Measured*: a `denied-peer-ip` range answers `403`.

### Check a deployment

Ask for a configuration with a live session and use its `username` and
`credential`:

```bash
turnutils_uclient -y -u '<username>' -w '<credential>' turn.example.net      # UDP
turnutils_uclient -y -t -u '<username>' -w '<credential>' turn.example.net   # TCP
```

`Total lost packets 0` means that coturn accepts this backend's credentials. A
`401` is usually a different secret on each side, or unsynchronized clocks; the
coturn log tells them apart ("credentials ... are wrong" / "have expired"). The
tool relays to its own address, so it may need the denied ranges lifted on a
private network.

### Rotating the secret

coturn accepts several secrets at once (*measured* by passing `--static-auth-secret`
twice):

1. add the new secret to coturn next to the old one, restart it;
2. change `TURN_AUTH_SECRET` and restart the backend;
3. after one TTL, remove the old secret from coturn.

Restarting coturn drops its allocations: relayed sessions have to negotiate again.
If a secret leaked, skip the grace period and remove it at once.

---

## Limitations

* No TURN server is deployed. Until there is one and the clients use these
  endpoints, connectivity is what it was: same LAN, or paths that need no relay.
* An issued credential cannot be revoked one by one.
* The validity of a credential does not guarantee the life of a relayed
  connection, in either direction.
* `turns:` was validated as a URL and accepted by Chrome, not exercised against a
  server.
* The rate limit and the last in-process check assume a single backend instance.
  The PostgreSQL locks do not.
* The backend does not know whether coturn is up: it issues configurations without
  contacting it.

## Tests

```text
src/config/ice.config.spec.ts                          configuration and its errors
src/remote-sessions/ice/turn-credentials.spec.ts       HMAC against OpenSSL vectors
src/remote-sessions/ice/ice-config.service.spec.ts     locks, barrier, limit, logs
src/remote-sessions/ice/ice-config.controllers.spec.ts HTTP, both authentications
test/ice-config.db-spec.ts                             real PostgreSQL, races (npm run test:db)
```

The checks against coturn and Chrome were manual and are not part of the suites.
