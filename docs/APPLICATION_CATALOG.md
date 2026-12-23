# Application catalog

The backend keeps a **private catalog** of the Balanzas Hook Android applications that
*Asistencia remota* (`remote_control_device`) may report as installed on a tablet. It maps
each Android `applicationId` (here called `packageId`) to the commercial name the console
shows.

```text
src/devices/applications/application-catalog.ts    APPLICATION_CATALOG_ENTRIES
```

What it is used for:

* `PUT /device/applications` accepts **only** packages in the catalog. Any other package
  makes the whole inventory fail with `400 DEVICE_APPLICATIONS_UNKNOWN_PACKAGE`, and
  nothing of it is stored.
* `GET /devices/:id/applications` lists **one entry per catalog application**, by name,
  with what the device's last inventory says about it.

What it is not:

* It is not editable from the console or any endpoint, there is no administration screen
  and no `superadmin` role. It changes only through a reviewed change to this repository,
  and a deployment.
* It is not published. No endpoint returns it, and no response for the console carries a
  `packageId`. The console only ever sees names, and only as part of a device's inventory,
  to authenticated `admin` and `tecnico` users. The tablet never receives it either: it
  sends the packages its own build knows (see [Coordination with Asistencia remota](#coordination-with-asistencia-remota)).
* It does not store names in PostgreSQL. Inventories store `packageId`s; the name is
  looked up on every read. A corrected name therefore shows on every inventory already
  stored, as soon as the release with the correction is running.

The rules the file must follow are checked when the backend starts, and by
`application-catalog.spec.ts` before that: a catalog that breaks them stops the backend
from starting.

| Rule | Why |
|---|---|
| `packageId` is an Android package name (two or more dot-separated segments, each starting with a letter, then letters, digits or `_`), at most 255 characters, and not repeated | It is what Android reports; a repeated one would be ambiguous |
| `name` is one line of printable text, 1–64 characters, no leading or trailing spaces, and not repeated (case-insensitive) | Two applications shown with the same name could not be told apart |
| At most 100 entries | An inventory carries at most 100 packages, and the whole catalog must fit in one |

---

## Current entries

**Every name is pending confirmation.** Each is the launcher label (`application-label`)
of the APK installed on the test tablet on 2026-12-23, read from the APK itself. That is
what a customer sees under the icon, but nobody has confirmed it is the commercial name.
Where the projects disagree with the label, it is noted.

| `packageId` | Name shown | Installed on the test tablet | Confidence |
|---|---|---|---|
| `com.dramirez.agropen_hook` | AgroPen Hook | 3.0.5 (17) | Consistent everywhere |
| `com.dramirez.st_hacienda_palermo` | H1 | 3.1.0 (19) | Consistent; maybe "H1 Palermo"? |
| `com.dramirez.yaguar` | Jaguar | 3.0.1 (26) | **Conflicting** |
| `com.dramirez.jaguarblewifi` | Jaguar BLE | 3.3.9 (19) | Consistent |
| `com.dramirez.jaguar2` | Jaguar BT | 3.4.1 (18) | **Conflicting** |
| `com.dramirez.nueveplatoscestari` | Platos Tester | 1.0.1 (1) | **Conflicting** |
| `com.dramirez.st.remoto` | ST Remoto | 5.1.1 (53) | **Conflicting** |
| `com.dramirez.st7mixer` | ST7 Mixers | 2.0.1 (14) | Consistent |
| `com.dramirez.haciendawifi` | X1 | 3.0.4 (27) | Consistent |

The versions are `versionName (versionCode)` as installed on the test tablet (`T10A`) on
2026-12-23. They are only evidence; the backend stores whatever each tablet reports.

### Evidence

Gathered on 2026-12-23 from three sources, without inferring anything from the
`packageId` itself:

1. **The tablet.** `adb shell dumpsys package <packageId>` for the installed version, and
   `aapt2 dump badging` on a copy of each installed `base.apk` for its launcher label. The
   copies were deleted afterwards.
2. **The Android projects** on the development computer (GitHub organisation
   `Balanzas-Hook`): `applicationId` in `android/app/build.gradle(.kts)`, `android:label`
   in `AndroidManifest.xml` on the checked-out branch **and** on the default branch of
   `origin`.
3. **Other names in the same project**, which disagree in several cases:
   `CFBundleDisplayName` (iOS), the `MaterialApp` `title`, the README title and the
   `pubspec.yaml` description.

| `packageId` | Repository | Tablet label | `android:label` (checked out / default branch) | Other names in the project |
|---|---|---|---|---|
| `com.dramirez.agropen_hook` | `AgroPen-App` | AgroPen Hook | AgroPen Hook / AgroPen Hook (`main`) | README "AgroPen Hook"; pubspec "AgroPen Hook - Sistema de medicion de suelos". The iOS name says "H1": a leftover of the project it was copied from |
| `com.dramirez.st_hacienda_palermo` | `H1-palermo-flutter-APK` | H1 | H1 / H1 (`main`) | iOS "H1". Another project, `H1-elite-APK`, is `com.dramirez.h1_elite` (not on the tablet) |
| `com.dramirez.yaguar` | `yaguar-flutter-APK` | Jaguar | Jaguar / Jaguar (`nuevasPantallas`) | iOS "Jaguar"; `MaterialApp` "Yaguar"; README "Yaguar WIFI" |
| `com.dramirez.jaguarblewifi` | `jaguar_ble_wifi` | Jaguar BLE | Jaguar BLE / Jaguar BLE (`main`) | iOS "Jaguar Ble"; pubspec "App de pesada de granos con conexión BLE/WiFi" |
| `com.dramirez.jaguar2` | `jaguar-bluetooth-APK` | Jaguar BT | Jaguar BT / Jaguar BT (`vistaNueva`) | iOS "Jaguar"; `MaterialApp` "Yaguar"; README "Jaguar — Balanza para tolvas conectada por bluetooth" |
| `com.dramirez.nueveplatoscestari` | `9-platos-cestari-apk` | Platos Tester | Platos Tester / Platos Tester (`main`) | `MaterialApp` and README "Platos Cestari"; iOS "4 Platos" (a leftover) |
| `com.dramirez.st.remoto` | `Remoto-567---Flutter-` | ST Remoto | ST Remoto (`RemotoBLE`) / **Remoto ST567** (`MixerFijo`) | iOS and `MaterialApp` "ST Remoto"; README "remoto_st567" |
| `com.dramirez.st7mixer` | `ST7-Mixer-APk` (`st7-mixer-apk`) | ST7 Mixers | ST7 Mixers / ST7 Mixers (`main`) | iOS "ST7 Mixers"; README "st_1_cargadescarga" (the package name) |
| `com.dramirez.haciendawifi` | `X1-Flutter-APK` | X1 | X1 / X1 (`main`) | iOS "X1" |

Each `packageId` appears in exactly one project (apart from a deleted copy of
`jaguar_ble_wifi` in the recycle bin).

### Decisions pending

1. **Confirm or correct every name.** Especially the four marked *Conflicting*:
   * `com.dramirez.yaguar`: "Jaguar" (launcher) or "Yaguar WIFI" (README)?
   * `com.dramirez.jaguar2`: "Jaguar BT" (launcher), "Jaguar" (iOS, README) or "Yaguar"
     (app title)?
   * `com.dramirez.nueveplatoscestari`: "Platos Tester" (launcher) or "Platos Cestari"
     (README and app title)?
   * `com.dramirez.st.remoto`: "ST Remoto" (installed build) or "Remoto ST567" (default
     branch)?
   * and whether `com.dramirez.st_hacienda_palermo` is just "H1".
2. **Other Balanzas Hook applications.** These `applicationId`s exist in projects on the
   development computer but were not on the test tablet, so they are **not** in the
   catalog: `com.dramirez.cuatroplatosejes`, `com.dramirez.g1.ble`,
   `com.dramirez.h1_elite`, `com.dramirez.hookgpsscan`, `com.dramirez.stonemixer`,
   `com.dramirez.st407administrador`, `com.dramirez.tg30arg`,
   `com.dramirez.certificaciones`, `com.dramirez.jaguarakron`,
   `com.dramirez.jaguarbleombu`, `com.dramirez.st457_wifi`. Whether any of them belongs
   in the catalog, and with what name, is a decision to make.

### Excluded on purpose

| `packageId` | Found on the tablet as | Why it is not in the catalog |
|---|---|---|
| `com.dramirez.medidasequipos.debug` | "Medidas de equipos" 1.0.0 (1) | Debug variant (project `medidas_equipos`, release id `com.dramirez.medidasequipos`) |
| `com.dramirez.balanzagarra.debug` | "Balanza de garra (debug)" 1.0.0 (1) | Debug variant (project `pesaje_atriles`, release id `com.dramirez.balanzagarra`) |
| `com.dramirez.teamflow` | "TeamFlow" 2.0.0 (2) | Another project, not a Balanzas Hook scale application |

A test fails if a `.debug` package or TeamFlow is added.

---

## Changing the catalog

All changes are a normal change to `application-catalog.ts`, reviewed and deployed like
any other. Nothing in PostgreSQL changes: no migration is needed.

### Correct a name

1. Change `name` in its entry (keep the comment with its evidence up to date).
2. Update the table above.
3. `npm test` (the catalog spec checks the rules).

Once deployed, every inventory already stored shows the new name: names are not stored.

### Add an application

1. Find the `applicationId` of the **release** build in its project
   (`android/app/build.gradle(.kts)`), not of a debug or flavour variant, and check that no
   other project uses it.
2. Add `{ packageId, name }` with a comment naming the project and the evidence of the
   name. The order of the file does not matter: the console shows them sorted by name.
3. Update the table above and the expected list in `application-catalog.spec.ts`.
4. Deploy the backend **before** releasing a version of Asistencia remota that queries
   the new package (see below).

Before it reports the package, every device shows the new application as `UNKNOWN`:
"no information", never "not installed".

### Remove an application

Only when **no released version** of Asistencia remota queries it any more. A tablet whose
version still queries a removed package gets `400 DEVICE_APPLICATIONS_UNKNOWN_PACKAGE` on
every inventory, and its stored inventory stops being updated until it installs a version
that no longer queries it. An application that is simply discontinued should **stay**:
tablets that still have it installed keep showing it.

Inventories already stored keep their rows for a removed package; the console just stops
showing it.

---

## Coordination with Asistencia remota

Android 11 and later only let an application see the packages it declares. Asistencia
remota declares the exact `packageId`s it checks in its manifest:

```xml
<queries>
    <package android:name="com.dramirez.jaguar2" />
    <package android:name="com.dramirez.yaguar" />
    <!-- ... one per application it checks -->
</queries>
```

and asks Android only about those (`PackageManager.getPackageInfo(packageId, 0)`). It does
not ask for `QUERY_ALL_PACKAGES`, and the scale applications themselves do not change.

Rules:

1. **The packages a version of Asistencia remota declares must all be in the backend
   catalog when that version is released.** Otherwise every inventory of that version is
   refused with `400 DEVICE_APPLICATIONS_UNKNOWN_PACKAGE` (listing the unknown ones in
   `unknownPackageIds`). So: add to the catalog, deploy the backend, then release the app.
2. The catalog may know **more** packages than a version declares: that is the normal
   case for older versions. A package a version does not declare is never sent, and the
   console shows it as `UNKNOWN` ("no information"), **never** as not installed. The
   absence of a package from a version's manifest is not evidence that it is not
   installed.
3. A version sends **every** package it declares, each with `installed: true` or
   `false`: a package it declares and leaves out of an inventory also ends up `UNKNOWN`.
4. Never remove from the catalog a package that a released version still declares
   (see [Remove an application](#remove-an-application)).

Keep track of which packages each release of Asistencia remota declares, for example in
its changelog:

```text
Asistencia remota  declares
x.y.z              com.dramirez.st.remoto, com.dramirez.jaguar2, ... (n packages)
```

The request format is in [ENDPOINTS.md](ENDPOINTS.md#put-deviceapplications).
