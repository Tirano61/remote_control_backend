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

**Every name was confirmed by the owner on 2026-12-29.** Usually it is the launcher
label, what a customer sees under the icon; where the confirmed name is different, the
label is in bold in the evidence.

There are 27 entries. The first nine were found installed on the test tablet on 2026-12-23:

| `packageId` | Name shown | Installed on the test tablet |
|---|---|---|
| `com.dramirez.agropen_hook` | AgroPen Hook | 3.0.5 (17) |
| `com.dramirez.st_hacienda_palermo` | H1 | 3.1.0 (19) |
| `com.dramirez.yaguar` | Jaguar | 3.0.1 (26) |
| `com.dramirez.jaguarblewifi` | Jaguar BLE | 3.3.9 (19) |
| `com.dramirez.jaguar2` | Jaguar BT | 3.4.1 (18) |
| `com.dramirez.nueveplatoscestari` | Platos Tester | 1.0.1 (1) |
| `com.dramirez.st.remoto` | ST Remoto | 5.1.1 (53) |
| `com.dramirez.st7mixer` | ST7 Mixers | 2.0.1 (14) |
| `com.dramirez.haciendawifi` | X1 | 3.0.4 (27) |

The versions are `versionName (versionCode)` as installed on the test tablet (`T10A`) on
2026-12-23. They are only evidence; the backend stores whatever each tablet reports.

The other eighteen were added on 2026-12-29 from their Android projects, not from a tablet:

| `packageId` | Name shown | Project | `android:label` | Other names and notes |
|---|---|---|---|---|
| `com.dramirez.cuatroplatosejes` | Platos | `CuatroPlatos-apk` | Platos | README "Cuatro Platos"; iOS "4 Platos" |
| `com.dramirez.g1.ble` | G1-BLE | `G1-BLE-Flutter` | G1-BLE | README "X1-BLE-APK"; iOS "G1" |
| `com.dramirez.h1_elite` | H1-Elite | `H1-elite-APK` | H1-Elite | README "H1 Elite" |
| `com.dramirez.hookgpsscan` | HOOK GPScan | `Hook_GpsScan_APK` | HOOK GPScan | README "Hook GPS Scan"; iOS "X1" (a leftover) |
| `com.dramirez.stonemixer` | ST-ONE Mixer | `ST-one-Mixer-APk` | ST-ONE Mixer | – |
| `com.dramirez.st407administrador` | ST407-ADMIN | `ST407-Administrador-APK` | ST407-ADMIN | README "ST407 Administrador APK" |
| `com.darioramirez.st456_administrador` | ST456-ADMIN | `St456Administrador` | ST456-ADMIN | – |
| `com.dramirez.tg30arg` | TG-30-AR | `TG30-Flutter-APK` | TG-30-AR | iOS "TG-30" |
| `com.dramirez.certificaciones` | TG30-VTV | `TG30-VTV-Flutter-` | TG30-VTV | iOS "TG-30-AR" |
| `com.dramirez.jaguarakron` | Jaguar Akron | `jaguar-bluetooth-akron-apk` | Jaguar Akron | iOS "Jaguar" |
| `com.dramirez.jaguarbleombu` | Jaguar Ombu | `jaguar_ble_ombu` | **Jaguar Auto** | iOS "Jaguar Auto"; pubspec "App de pesada de granos con conexión BLE/WiFi Ombu" |
| `com.dramirez.balanzagarra` | Pesaje Atriles | `pesaje_atriles` | **Balanza de garra** | iOS "Pesaje Atriles" |
| `com.example.garra_ble_flutter_apk` | Garra-BLE | `garra_ble_flutter_apk` | **ST455-Forest** | iOS "Garra Ble Flutter Apk" |
| `com.example.rotoenfardadora_ble_wifi` | ROTOagro | `rotoenfardadora_ble_wifi` | ROTOagro | README and iOS "RotoEnfardadora BLE" |
| `com.balanzashook.feedmanga` | Feed Manga | Not checked | Not checked | `packageId` as published on Google Play, confirmed by the owner |
| `com.example.dramirez.garrraspuertoserie` | Garras Puerto Serie | `GarraSerieAtriles-APK` | Garras Puerto Serie | Also `GarraSerieAtrilesArauco`: same id and label |
| `com.dramirez.st457_wifi` | HCS1 | `HCS1` | **ST457-WIFI** | README "ST457 TABLET" |
| `st455.wifi_celdainalambricaysmarttv` | ST455-Wifi vieja | `ST455-wifi-celddaInalambica` | **ST455-Wifi** | Also the `Camara` branch (project folder `CAMARA`): same id and label |

### Evidence of the first nine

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

### Projects that share a `packageId`

Android treats two builds with the same `applicationId` as the same application, so the
catalog has one entry for both and the console cannot tell them apart by name:

* `com.example.dramirez.garrraspuertoserie`: `GarraSerieAtriles-APK` and
  `GarraSerieAtrilesArauco`.
* `st455.wifi_celdainalambricaysmarttv`: `ST455-wifi-celddaInalambica` and its `Camara`
  branch.

### Earlier `applicationId`s, not in the catalog

Other branches of these projects build with a different `applicationId`, which Android
treats as another application. A tablet that still has one of those builds is **not**
detected by the entry of the current one:

| Earlier `applicationId` | Current entry |
|---|---|
| `com.dramirez.cuatroplatos` | Platos |
| `com.dramirez.terneros.ble` | G1-BLE |
| `com.darioramirez.st407_administrador` | ST407-ADMIN |
| `com.dramirez.remoto.st457` | ST Remoto |
| `com.example.dramirez.at455wifi` | ST455-Wifi vieja |

### Excluded on purpose

| `packageId` | Found on the tablet as | Why it is not in the catalog |
|---|---|---|
| `com.dramirez.medidasequipos.debug` | "Medidas de equipos" 1.0.0 (1) | Debug variant (project `medidas_equipos`, release id `com.dramirez.medidasequipos`) |
| `com.dramirez.balanzagarra.debug` | "Balanza de garra (debug)" 1.0.0 (1) | Debug variant (project `pesaje_atriles`); the release id, `com.dramirez.balanzagarra`, is in the catalog |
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
   (`android/app/build.gradle(.kts)`), not of a debug or flavour variant, and check whether
   another project uses it (see [Projects that share a `packageId`](#projects-that-share-a-packageid)).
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
