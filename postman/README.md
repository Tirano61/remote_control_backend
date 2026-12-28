# Postman — remote_control_backend

Local manual testing of the backend. The contract these files follow is
[../docs/ENDPOINTS.md](../docs/ENDPOINTS.md); if a request here ever disagrees
with that file, the file wins and the collection is the one to fix.

```text
remote_control_backend.postman_collection.json    Collection v2.1
remote_control_backend.postman_environment.json   Environment
```

No real credential is stored in either file.

---

## 1. Run the backend

```powershell
npm install
npm run start:dev
```

The server listens on `PORT` (default `3000`) and registers no global prefix.

## 2. Create the first administrator

`POST /auth/register` requires an `admin` token, so a brand new database has
nobody who can create users. The first administrator is created from the console,
never through an endpoint:

```powershell
$env:BOOTSTRAP_ADMIN_EMAIL = "admin@example.com"
$env:BOOTSTRAP_ADMIN_PASSWORD = "<password>"
$env:BOOTSTRAP_ADMIN_FULL_NAME = "Administrator"
npm run bootstrap:admin
```

On Linux/macOS, or in Git Bash:

```bash
BOOTSTRAP_ADMIN_EMAIL=admin@example.com \
BOOTSTRAP_ADMIN_PASSWORD="<password>" \
BOOTSTRAP_ADMIN_FULL_NAME="Administrator" \
npm run bootstrap:admin
```

The variables can also be filled in the local `.env`, but the command line keeps
the password out of every file. Running the script a second time does not create
another administrator.

The password must satisfy the same rules as `POST /auth/register` (6–50
characters, with an uppercase letter, a lowercase letter and a digit or symbol):
otherwise the account would be created and could not log in, because
`POST /auth/login` validates the same pattern.

### Reset administrator password

If the administrator password is lost and **no administrator can log in**, it is
also recovered from the console. There is no forgot-password endpoint and no reset
token. While another administrator can still log in, that one sets a new password
for the account instead, with `PATCH /auth/users/:id/password` (*Change user
password* in this collection, or from `remote_control_web` once it offers it):

```powershell
$env:RESET_ADMIN_EMAIL = "admin@example.com"
$env:RESET_ADMIN_PASSWORD = "<new-password>"
npm run reset:admin-password
```

On Linux/macOS, or in Git Bash:

```bash
RESET_ADMIN_EMAIL=admin@example.com \
RESET_ADMIN_PASSWORD="<new-password>" \
npm run reset:admin-password
```

The variables are deliberately **not** the `BOOTSTRAP_ADMIN_*` ones: those tend
to stay written in a deployment's `.env`, and sharing them would let a bare
`npm run reset:admin-password` silently put the old password back in place.

The script only changes the password of an account that already exists and already
holds the `admin` role. It also invalidates every token issued before: whoever was
logged in as that administrator has to log in again. It never creates the user, never
grants the role and never touches `email`, `fullName`, `roles` or `isActive`:

```text
email not registered        Administrator not found.                     exit 1
email is not an admin       User exists but is not an administrator.     exit 1
admin, but isActive false   password changed, warns that login still 401 exit 0
```

The new password must satisfy the same rules as `POST /auth/login`, which is
checked before connecting to the database — the value itself is never printed,
not even in the validation error. Afterwards, log in with it from
`01 - Authentication / Login user` to confirm.

## 3. Import the collection

Postman → *Import* → `remote_control_backend.postman_collection.json`.

## 4. Import the environment

Postman → *Import* → `remote_control_backend.postman_environment.json`, then
select it in the environment selector (top right). Nothing works without it: the
requests are built entirely out of its variables.

## 5. Configure `baseUrl`

Default:

```text
baseUrl = http://localhost:3000
```

For a VS Code Dev Tunnel, replace that single variable — no request has a
hardcoded host:

```text
baseUrl = https://w4qb7jsw-3000.brs.devtunnels.ms
```

(that URL is an example of a development tunnel, not a secret). The tunnel has to
be **public**, or Postman gets the tunnel's login page instead of the API. The
same value is what the Flutter clients use as their API base URL.

## 6. Configure the user credentials

Fill in the environment:

```text
userEmail      the email given to npm run bootstrap:admin
userPassword   its password
```

Both start empty on purpose. Do not commit them back into this repository.

It has to be an **administrator**: creating users and devices, editing a device and
generating its activation code answer `403` to a `tecnico`. Logged in as a `tecnico`,
the flow works from step 05 on, with a device that is already enrolled.

## 7. Log in

Run `01 - Authentication / Login user`. Its test script stores `userToken`, which
every technician/admin request uses as `Authorization: Bearer {{userToken}}`.

The token lasts 2 hours. When it expires, run *Login user* again or
`Check user status`, which stores the renewed one.

## 8. Follow the folders in order

```text
01 - Authentication
02 - Devices
03 - Device enrollment and authentication
04 - Support requests - Device
05 - Support requests - Technician
06 - Remote sessions
07 - Device diagnostics
08 - Device applications
09 - Health
10 - Device alias
```

Folder 07 is optional and not part of the end-to-end flow below: once *Device
login* stored `{{deviceToken}}`, *Publish diagnostics* sends the tablet's basic
diagnostics (`POST /device/diagnostics`) and *Get device* shows them in its
`diagnostics` field. A User JWT is rejected there with `401`; after 10
publications in a burst the backend answers `429` with
`code: DEVICE_DIAGNOSTICS_RATE_LIMITED` (then one every 6 s).

Folder 08 is optional too. Once *Device login* stored `{{deviceToken}}`, *Report
applications* sends the Balanzas Hook applications the tablet found installed
(`PUT /device/applications`), and *Get device applications* (with `{{userToken}}`, of an
`admin` or a `tecnico`) shows the device's inventory by commercial name
(`GET /devices/:id/applications`): `NEVER_REPORTED` before the first report, then
`INSTALLED`, `NOT_DETECTED` or `UNKNOWN` for each application of the backend's catalog.
Only packages of that private catalog are accepted: another one answers `400` with
`code: DEVICE_APPLICATIONS_UNKNOWN_PACKAGE` and nothing is stored. After 10 reports in a
burst the backend answers `429` with `code: DEVICE_APPLICATIONS_RATE_LIMITED`. Neither
request sets an environment variable.

Folder 09 needs no token. It says whether the backend is up and whether it can
serve requests. *Ready* answers `404` through the production proxy.

Folder 10 is optional too, and needs `{{deviceToken}}`. *Set device alias* and *Remove
device alias* (`PUT /device/alias`) change the alias of the tablet itself; *Get device*
shows it, and *Update device* changes it as an admin.

---

*List users* (01 - Authentication) is not part of the flow below either. It shows the
accounts by name (`GET /auth/users`), with the filters `role`, `isActive` and `search`
included disabled, and stores nothing. *Register user* with an email that already has
an account answers `400` with `code: USER_EMAIL_TAKEN`.

*Change user password* (01 - Authentication) is not part of the flow either. It sets
`{{managedUserNewPassword}}`, filled in by hand (10–50 characters, with an uppercase
letter, a lowercase letter and a digit or symbol), as the new password of the account
created by *Register user*. The body is only `newPassword`: your admin token is all it
takes. It answers `204` with no body. It signs that account out everywhere and
closes its live assistance, like *Deactivate user*, but leaves it active. Pointed at your own account it signs you out too: run *Login user* again with
the new password and update `userPassword`.

*Delete user* (01 - Authentication) is not part of the flow either. It deletes the
account created by *Register user* (`DELETE /auth/users/:id`, `204` with no body): it
signs it out everywhere, closes its live assistance and cancels the support requests it
had taken; the account leaves *List users* for good and keeps its sessions in the
history. Its email is free again, so *Register user* can be run again with the same body.
Run it after the other requests on that account. Pointed at your own account it answers
`409` with `code: USER_SELF_DELETION`.

*Create device to delete* and *Delete device* (02 - Devices) are not part of the flow
either: the first creates a device of its own and stores `{{disposableDeviceId}}`, the
second deletes it (`DELETE /devices/:id`, `204` with no body). `{{deviceId}}` is never
touched. A device with a live assistance answers `409` with
`code: DEVICE_ACTIVE_ASSISTANCE`.

Between steps 03 and 04, *Update device* with `"isActive": false` invalidates the
generated code for good: enabling the device again does not bring it back, and step 03
has to be repeated.

---

## End-to-end flow

```text
01  Login user                              01 - Authentication
02  Create device                           02 - Devices
03  Generate enrollment                     02 - Devices
04  Activate device                         03 - Device enrollment ...
05  Device login                            03 - Device enrollment ...
06  Device check-status                     03 - Device enrollment ...
07  Create support request                  04 - Support requests - Device
08  List support requests (status=WAITING)  05 - Support requests - Technician
09  Assign support request                  05 - Support requests - Technician
10  Accept support request                  04 - Support requests - Device
11  Create remote session                     06 - Remote sessions
12a Get current remote session - Device       06 - Remote sessions
12b Get current remote session - Technician   06 - Remote sessions
13  Activate remote session                   06 - Remote sessions
14  Close remote session                      06 - Remote sessions
15  List remote session history               06 - Remote sessions
```

*Get ICE configuration - Technician* and *- Device* (06 - Remote sessions) are
optional and can be sent any time between steps 11 and 14: the STUN/TURN servers of
the session, with a temporary TURN credential if the backend has TURN enabled
(see [../docs/ICE_TURN_CONFIGURATION.md](../docs/ICE_TURN_CONFIGURATION.md)). They
store nothing, and answer `409` once the session is `CLOSED`.

Step 13 is what `remote_control_web` sends once its `RTCPeerConnection` is
connected and the `control` DataChannel is open: the session goes
`CONNECTING -> ACTIVE` and the backend stamps `connectedAt`. It takes an empty
body, it is safe to repeat (a retry answers `200` with the same `connectedAt`),
and it is not a precondition for step 14 — a session can be closed while still
`CONNECTING`.

Step 14 is safe to repeat too, from either close request: once the session is
`CLOSED`, closing it again answers `200` with the original `endedBy` and
`endedAt` and emits nothing. The collection stores the first close it sees in
`remoteSessionClose` and checks that a repeat returns the same values.

Step 15 lists the history (`GET /remote-sessions/history`), filtered by the
flow's `{{deviceId}}` so the session closed in step 14 is on the first page. A
`tecnico` sees only their own sessions and an `admin` everybody's; the other
filters (`status`, `technicianId`, `dateFrom`, `dateTo`) are included disabled.
Dates need an explicit offset. It stores nothing.

Step 12b is what `remote_control_web` uses to recover its own session: it takes
no id, only `{{userToken}}`, so a lost `remoteSessionId` is not a problem. It is
also the request to repeat after the device closes the session, which is
announced on `/technicians` with `remote-session:closed`.

### Steps 11–14 have time limits

The backend closes sessions on its own (`endedBy: "SYSTEM"`, see the automatic
close in `docs/REALTIME.md`):

```text
CONNECTING  closed 120 s after step 11 if step 13 was not sent
ACTIVE      closed 60 s after step 13 while no Socket.IO client of a side is
            joined to the session (remote-session:join)
```

Postman cannot join a session over Socket.IO. Driven only from this collection,
send steps 13 and 14 within those windows, or keep the Flutter apps joined to
the session; otherwise the session is already `CLOSED` with
`endedBy: "SYSTEM"`: step 13 answers `409`, and step 14 answers `200` with
`endedBy: "SYSTEM"` (its "closed by the technician/device" check then fails,
which is how the collection shows it). The windows are configurable with
`REMOTE_SESSION_CONNECTING_TTL_MS` and `REMOTE_SESSION_DISCONNECT_GRACE_MS`.

### Step 09 needs the device to be ONLINE

`POST /support-requests/:id/assign` answers `409` when the device is offline, and
step 11 cannot happen without step 09. A device is ONLINE only while it holds an
open Socket.IO connection to the `/devices` namespace, and **no HTTP request can
create one**: Postman alone gets as far as step 08.

To go past it, the tablet app (or any Socket.IO client authenticated with the
`deviceToken` stored by *Device login*) has to be connected. See
[../docs/REALTIME.md](../docs/REALTIME.md).

---

## Variables

Captured automatically by the test scripts:

```text
userToken          Login user, Check user status
userId             Login user, Check user status
managedUserId      Register user (the CREATED user; Deactivate user,
                   Reactivate user, Change user password and Delete user act
                   on it, never on the logged-in admin)
deviceId           Create device, Generate enrollment, Activate device
disposableDeviceId Create device to delete (Delete device acts on it, never on
                   deviceId)
publicId           Create device, Generate enrollment, Activate device
enrollmentCode     Generate enrollment
deviceSecret       Activate device
deviceToken        Device login
supportRequestId   Create support request, Get current support request
remoteSessionId    Create remote session,
                   Get current remote session - Device,
                   Get current remote session - Technician
remoteSessionConnectedAt
                   Activate remote session
```

Filled in by hand:

```text
baseUrl
userEmail
userPassword
managedUserNewPassword   only for Change user password (a secret, starts empty)
```

Nothing is written to the console by any script.

`enrollmentCode` and `deviceSecret` are shown by the backend once and only once,
in the response that creates them. They end up in the Postman environment because
this is a local testing tool; treat that environment as it deserves and never
export it with values in it.

---

## Realtime

The Socket.IO namespaces

```text
/devices
/technicians
```

are documented in [../docs/REALTIME.md](../docs/REALTIME.md). They are not
representable as HTTP requests, so this collection contains no fake REST calls
for presence, signaling or WebRTC.

---

## Keeping this in sync

A backend change that alters a route, a method, a request body, a response, the
authentication or the roles of an endpoint represented here must update this
collection in the same change, together with `docs/ENDPOINTS.md`.
