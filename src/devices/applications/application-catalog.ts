import { DIAGNOSTICS_APP_VERSION_PATTERN } from '../diagnostics/dto/publish-device-diagnostics.dto';

/**
 * Una aplicacion de Balanzas Hook que la tablet puede informar.
 *
 * `packageId` es el `applicationId` de Android: un dato INTERNO, que solo viaja
 * entre la tablet y el backend. La consola recibe `name`.
 */
export interface CatalogApplication {
  readonly packageId: string;
  /** Nombre comercial, tal como lo muestra la consola. */
  readonly name: string;
}

/**
 * CATALOGO PRIVADO de aplicaciones: que `packageId` acepta el backend en
 * `PUT /device/applications` y con que nombre lo muestra.
 *
 * Se mantiene SOLO con cambios en este fichero, revisados como cualquier otro
 * cambio del repositorio: no hay pantalla ni endpoint que lo edite, y ninguno lo
 * devuelve entero. Como agregar o corregir una entrada, la evidencia de cada
 * nombre y como coordinarlo con las versiones de Asistencia remota:
 * docs/APPLICATION_CATALOG.md.
 *
 * Reglas que comprueba `ApplicationCatalog` al arrancar (un catalogo que no las
 * cumple impide arrancar al backend, y falla su prueba unitaria antes):
 *
 * - `packageId` con el formato de Android, sin repetir;
 * - `name` de una linea, sin repetir (sin distinguir mayusculas);
 * - como mucho `DEVICE_APPLICATIONS_MAX_PACKAGES` entradas.
 *
 * Quitar una entrada hace que las tablets cuya version de Asistencia remota
 * todavia consulta ese paquete reciban `400` en cada inventario: solo se quita
 * una entrada que ninguna version publicada consulta.
 *
 * NOMBRES CONFIRMADOS por el responsable el 2026-12-29. Donde el nombre no es la
 * etiqueta del lanzador (`android:label`), el comentario de la entrada la dice.
 * Las variantes debug (`com.dramirez.medidasequipos.debug`,
 * `com.dramirez.balanzagarra.debug`) y TeamFlow (`com.dramirez.teamflow`)
 * quedan fuera a proposito.
 */
export const APPLICATION_CATALOG_ENTRIES: readonly CatalogApplication[] = [
  // Repositorio AgroPen-App.
  { packageId: 'com.dramirez.agropen_hook', name: 'AgroPen Hook' },
  // Repositorio H1-palermo-flutter-APK.
  { packageId: 'com.dramirez.st_hacienda_palermo', name: 'H1' },
  // Repositorio yaguar-flutter-APK (su README dice "Yaguar WIFI").
  { packageId: 'com.dramirez.yaguar', name: 'Jaguar' },
  // Repositorio jaguar_ble_wifi.
  { packageId: 'com.dramirez.jaguarblewifi', name: 'Jaguar BLE' },
  // Repositorio jaguar-bluetooth-APK.
  { packageId: 'com.dramirez.jaguar2', name: 'Jaguar BT' },
  // Repositorio 9-platos-cestari-apk (su README y su titulo: "Platos Cestari").
  { packageId: 'com.dramirez.nueveplatoscestari', name: 'Platos Tester' },
  // Repositorio Remoto-567---Flutter- (su rama por defecto: "Remoto ST567").
  { packageId: 'com.dramirez.st.remoto', name: 'ST Remoto' },
  // Repositorio ST7-Mixer-APk.
  { packageId: 'com.dramirez.st7mixer', name: 'ST7 Mixers' },
  // Repositorio X1-Flutter-APK.
  { packageId: 'com.dramirez.haciendawifi', name: 'X1' },
  // Repositorio CuatroPlatos-apk (su README: "Cuatro Platos").
  { packageId: 'com.dramirez.cuatroplatosejes', name: 'Platos' },
  // Repositorio G1-BLE-Flutter.
  { packageId: 'com.dramirez.g1.ble', name: 'G1-BLE' },
  // Repositorio H1-elite-APK.
  { packageId: 'com.dramirez.h1_elite', name: 'H1-Elite' },
  // Repositorio Hook_GpsScan_APK (su README: "Hook GPS Scan").
  { packageId: 'com.dramirez.hookgpsscan', name: 'HOOK GPScan' },
  // Repositorio ST-one-Mixer-APk.
  { packageId: 'com.dramirez.stonemixer', name: 'ST-ONE Mixer' },
  // Repositorio ST407-Administrador-APK.
  { packageId: 'com.dramirez.st407administrador', name: 'ST407-ADMIN' },
  // Repositorio St456Administrador (`darioramirez`, no `dramirez`).
  { packageId: 'com.darioramirez.st456_administrador', name: 'ST456-ADMIN' },
  // Repositorio TG30-Flutter-APK.
  { packageId: 'com.dramirez.tg30arg', name: 'TG-30-AR' },
  // Repositorio TG30-VTV-Flutter-.
  { packageId: 'com.dramirez.certificaciones', name: 'TG30-VTV' },
  // Proyecto jaguar-bluetooth-akron-apk.
  { packageId: 'com.dramirez.jaguarakron', name: 'Jaguar Akron' },
  // Repositorio jaguar_ble_ombu (su etiqueta: "Jaguar Auto").
  { packageId: 'com.dramirez.jaguarbleombu', name: 'Jaguar Ombu' },
  // Repositorio pesaje_atriles (su etiqueta: "Balanza de garra").
  { packageId: 'com.dramirez.balanzagarra', name: 'Pesaje Atriles' },
  // Repositorio garra_ble_flutter_apk (su etiqueta: "ST455-Forest").
  { packageId: 'com.example.garra_ble_flutter_apk', name: 'Garra-BLE' },
  // Repositorio rotoenfardadora_ble_wifi.
  { packageId: 'com.example.rotoenfardadora_ble_wifi', name: 'ROTOagro' },
  // Sin proyecto revisado: ID publicado en Play Store, confirmado por el responsable.
  { packageId: 'com.balanzashook.feedmanga', name: 'Feed Manga' },
  // Repositorios GarraSerieAtriles-APK y GarraSerieAtrilesArauco: comparten ID
  // (con tres `r`), asi que se muestran como una sola aplicacion.
  {
    packageId: 'com.example.dramirez.garrraspuertoserie',
    name: 'Garras Puerto Serie',
  },
  // Repositorio HCS1 (su etiqueta: "ST457-WIFI").
  { packageId: 'com.dramirez.st457_wifi', name: 'HCS1' },
  // Repositorio ST455-wifi-celddaInalambica (su etiqueta: "ST455-Wifi") y su rama
  // `Camara`: comparten ID, asi que se muestran como una sola aplicacion.
  {
    packageId: 'st455.wifi_celdainalambricaysmarttv',
    name: 'ST455-Wifi vieja',
  },
];

/**
 * Cuantos paquetes puede traer un inventario. Holgado: es un limite de tamanyo
 * de la peticion, no del catalogo, que tiene que caber entero en un inventario.
 */
export const DEVICE_APPLICATIONS_MAX_PACKAGES = 100;

/** Longitud maxima de un `packageId`. */
export const ANDROID_PACKAGE_ID_MAX_LENGTH = 255;

/**
 * Nombre de paquete de Android: dos o mas segmentos separados por `.`, cada uno
 * empieza con una letra y sigue con letras, digitos o `_`.
 */
export const ANDROID_PACKAGE_ID_PATTERN =
  /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;

/** Longitud maxima de un nombre comercial. */
export const APPLICATION_NAME_MAX_LENGTH = 64;

/**
 * Una linea de texto imprimible sin espacios al principio ni al final: la
 * misma regla que la version de la aplicacion en el diagnostico.
 */
export const APPLICATION_NAME_PATTERN = DIAGNOSTICS_APP_VERSION_PATTERN;

const collator = new Intl.Collator('es', { numeric: true });

/** Clave de unicidad de un nombre: sin distinguir mayusculas ni la forma Unicode. */
const nameKey = (name: string): string => name.normalize('NFC').toLowerCase();

/** Los problemas de un catalogo; vacio si es valido. */
export const catalogProblems = (
  entries: readonly CatalogApplication[],
): string[] => {
  const problems: string[] = [];
  const packageIds = new Set<string>();
  const names = new Set<string>();

  if (entries.length > DEVICE_APPLICATIONS_MAX_PACKAGES)
    problems.push(
      `The catalog has ${entries.length} entries; an inventory carries at most ${DEVICE_APPLICATIONS_MAX_PACKAGES}.`,
    );

  for (const { packageId, name } of entries) {
    if (
      typeof packageId !== 'string' ||
      packageId.length > ANDROID_PACKAGE_ID_MAX_LENGTH ||
      !ANDROID_PACKAGE_ID_PATTERN.test(packageId)
    )
      problems.push(`Invalid packageId: ${JSON.stringify(packageId)}.`);
    else if (packageIds.has(packageId))
      problems.push(`Repeated packageId: ${packageId}.`);

    if (
      typeof name !== 'string' ||
      name.length > APPLICATION_NAME_MAX_LENGTH ||
      !APPLICATION_NAME_PATTERN.test(name)
    )
      problems.push(`Invalid name for ${packageId}: ${JSON.stringify(name)}.`);
    else if (names.has(nameKey(name))) problems.push(`Repeated name: ${name}.`);

    packageIds.add(packageId);
    if (typeof name === 'string') names.add(nameKey(name));
  }

  return problems;
};

/**
 * El catalogo ya comprobado, para consultarlo.
 *
 * Es un proveedor de Nest (`DevicesModule` lo crea con
 * `APPLICATION_CATALOG_ENTRIES`); las pruebas lo pueden sustituir por otro.
 */
export class ApplicationCatalog {
  /** Todas las entradas, ordenadas por nombre: el orden en que se muestran. */
  readonly applications: readonly CatalogApplication[];

  private readonly byPackageId: ReadonlyMap<string, CatalogApplication>;

  constructor(entries: readonly CatalogApplication[]) {
    const problems = catalogProblems(entries);

    if (problems.length > 0)
      throw new Error(`Invalid application catalog: ${problems.join(' ')}`);

    this.applications = Object.freeze(
      entries
        .map(({ packageId, name }) => Object.freeze({ packageId, name }))
        .sort(
          (a, b) =>
            collator.compare(a.name, b.name) ||
            (a.packageId < b.packageId ? -1 : 1),
        ),
    );
    this.byPackageId = new Map(
      this.applications.map((application) => [
        application.packageId,
        application,
      ]),
    );
  }

  /** `true` si el backend acepta este paquete en un inventario. */
  has(packageId: string): boolean {
    return this.byPackageId.has(packageId);
  }
}
