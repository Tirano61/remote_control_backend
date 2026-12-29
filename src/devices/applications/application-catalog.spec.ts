import {
  APPLICATION_CATALOG_ENTRIES,
  ApplicationCatalog,
  catalogProblems,
  CatalogApplication,
  DEVICE_APPLICATIONS_MAX_PACKAGES,
} from './application-catalog';
import { DeviceApplicationsResponseDto } from './dto/device-applications.dto';
import {
  DeviceApplicationInventoryStatus,
  DeviceApplicationState,
} from './enums/device-application-state.enum';

/**
 * El catalogo privado de aplicaciones (`application-catalog.ts`) y como se
 * muestra un inventario con el. Si el fichero queda invalido, esta prueba falla
 * antes de que el backend se niegue a arrancar.
 */
describe('APPLICATION_CATALOG_ENTRIES', () => {
  it('es valido: el backend arranca con el', () => {
    expect(catalogProblems(APPLICATION_CATALOG_ENTRIES)).toEqual([]);
    expect(
      () => new ApplicationCatalog(APPLICATION_CATALOG_ENTRIES),
    ).not.toThrow();
  });

  it('los paquetes confirmados y su nombre, y solo esos', () => {
    expect(
      Object.fromEntries(
        APPLICATION_CATALOG_ENTRIES.map(({ packageId, name }) => [
          packageId,
          name,
        ]),
      ),
    ).toEqual({
      'com.balanzashook.feedmanga': 'Feed Manga',
      'com.darioramirez.st456_administrador': 'ST456-ADMIN',
      'com.dramirez.agropen_hook': 'AgroPen Hook',
      'com.dramirez.balanzagarra': 'Pesaje Atriles',
      'com.dramirez.certificaciones': 'TG30-VTV',
      'com.dramirez.cuatroplatosejes': 'Platos',
      'com.dramirez.g1.ble': 'G1-BLE',
      'com.dramirez.h1_elite': 'H1-Elite',
      'com.dramirez.haciendawifi': 'X1',
      'com.dramirez.hookgpsscan': 'HOOK GPScan',
      'com.dramirez.jaguar2': 'Jaguar BT',
      'com.dramirez.jaguarakron': 'Jaguar Akron',
      'com.dramirez.jaguarbleombu': 'Jaguar Ombu',
      'com.dramirez.jaguarblewifi': 'Jaguar BLE',
      'com.dramirez.nueveplatoscestari': 'Platos Tester',
      'com.dramirez.st.remoto': 'ST Remoto',
      'com.dramirez.st407administrador': 'ST407-ADMIN',
      'com.dramirez.st457_wifi': 'HCS1',
      'com.dramirez.st7mixer': 'ST7 Mixers',
      'com.dramirez.st_hacienda_palermo': 'H1',
      'com.dramirez.stonemixer': 'ST-ONE Mixer',
      'com.dramirez.tg30arg': 'TG-30-AR',
      'com.dramirez.yaguar': 'Jaguar',
      'com.example.dramirez.garrraspuertoserie': 'Garras Puerto Serie',
      'com.example.garra_ble_flutter_apk': 'Garra-BLE',
      'com.example.rotoenfardadora_ble_wifi': 'ROTOagro',
      'st455.wifi_celdainalambricaysmarttv': 'ST455-Wifi vieja',
    });
  });

  it('sin variantes debug ni otros proyectos (TeamFlow)', () => {
    for (const { packageId } of APPLICATION_CATALOG_ENTRIES) {
      expect(packageId).not.toMatch(/\.debug$|teamflow/i);
    }
  });

  it('cabe entero en un inventario', () => {
    expect(APPLICATION_CATALOG_ENTRIES.length).toBeLessThanOrEqual(
      DEVICE_APPLICATIONS_MAX_PACKAGES,
    );
  });

  it('ningun nombre deja ver el packageId', () => {
    for (const { packageId, name } of APPLICATION_CATALOG_ENTRIES) {
      expect(name).not.toContain(packageId);
      expect(name).not.toMatch(/com\.dramirez/);
    }
  });
});

describe('catalogProblems', () => {
  const ok: CatalogApplication = { packageId: 'com.example.one', name: 'One' };

  it.each([
    ['un solo segmento', { packageId: 'one', name: 'One' }],
    ['con espacio', { packageId: 'com.example. one', name: 'One' }],
    ['demasiado largo', { packageId: `com.${'a'.repeat(252)}`, name: 'One' }],
  ])('packageId invalido (%s)', (_, entry) => {
    expect(catalogProblems([entry])).toEqual([
      `Invalid packageId: ${JSON.stringify(entry.packageId)}.`,
    ]);
  });

  it.each([
    ['vacio', ''],
    ['con espacio al final', 'One '],
    ['de dos lineas', 'One\nTwo'],
    ['demasiado largo', 'x'.repeat(65)],
  ])('nombre invalido (%s)', (_, name) => {
    expect(catalogProblems([{ ...ok, name }])).toEqual([
      `Invalid name for com.example.one: ${JSON.stringify(name)}.`,
    ]);
  });

  it('packageId repetido', () => {
    expect(catalogProblems([ok, { ...ok, name: 'Other' }])).toEqual([
      'Repeated packageId: com.example.one.',
    ]);
  });

  it('nombre repetido, sin distinguir mayusculas', () => {
    expect(
      catalogProblems([ok, { packageId: 'com.example.two', name: 'ONE' }]),
    ).toEqual(['Repeated name: ONE.']);
  });

  it(`mas de ${DEVICE_APPLICATIONS_MAX_PACKAGES} entradas`, () => {
    const entries = Array.from(
      { length: DEVICE_APPLICATIONS_MAX_PACKAGES + 1 },
      (_, index) => ({
        packageId: `com.example.a${index}`,
        name: `A ${index}`,
      }),
    );

    expect(catalogProblems(entries)).toEqual([
      `The catalog has ${entries.length} entries; an inventory carries at most ${DEVICE_APPLICATIONS_MAX_PACKAGES}.`,
    ]);
  });
});

describe('ApplicationCatalog', () => {
  const catalog = new ApplicationCatalog([
    { packageId: 'com.example.st', name: 'ST Remoto' },
    { packageId: 'com.example.st7', name: 'ST7 Mixers' },
    { packageId: 'com.example.agropen', name: 'AgroPen Hook' },
    { packageId: 'com.example.x10', name: 'X10' },
    { packageId: 'com.example.x9', name: 'X9' },
  ]);

  it('ordena por nombre (los numeros como numeros)', () => {
    expect(catalog.applications.map(({ name }) => name)).toEqual([
      'AgroPen Hook',
      'ST Remoto',
      'ST7 Mixers',
      'X9',
      'X10',
    ]);
  });

  it('has: solo los paquetes del catalogo, exactos', () => {
    expect(catalog.has('com.example.st')).toBe(true);
    expect(catalog.has('com.example.ST')).toBe(false);
    expect(catalog.has('com.example.st.debug')).toBe(false);
  });

  it('no se puede modificar desde fuera', () => {
    expect(Object.isFrozen(catalog.applications)).toBe(true);
    expect(Object.isFrozen(catalog.applications[0])).toBe(true);
  });

  it('uno invalido no se construye', () => {
    expect(
      () =>
        new ApplicationCatalog([
          { packageId: 'com.example.a', name: 'A' },
          { packageId: 'com.example.a', name: 'B' },
        ]),
    ).toThrow(/Invalid application catalog: Repeated packageId/);
  });
});

describe('DeviceApplicationsResponseDto.from', () => {
  const catalog = new ApplicationCatalog([
    { packageId: 'com.example.bravo', name: 'Bravo' },
    { packageId: 'com.example.alfa', name: 'Alfa' },
    { packageId: 'com.example.charlie', name: 'Charlie' },
  ]);
  const reportedAt = new Date('2026-12-23T15:00:00.000Z');

  it('nunca recibido: NEVER_REPORTED y todo UNKNOWN', () => {
    expect(DeviceApplicationsResponseDto.from(null, [], catalog)).toEqual({
      status: DeviceApplicationInventoryStatus.NEVER_REPORTED,
      reportedAt: null,
      applications: ['Alfa', 'Bravo', 'Charlie'].map((name) => ({
        name,
        state: DeviceApplicationState.UNKNOWN,
        versionName: null,
        versionCode: null,
      })),
    });
  });

  it('parcial: instalada, no detectada y sin informacion, con la version solo de la instalada', () => {
    const response = DeviceApplicationsResponseDto.from(
      reportedAt,
      [
        {
          packageId: 'com.example.bravo',
          installed: true,
          versionName: '3.4.1',
          versionCode: '18',
        },
        {
          packageId: 'com.example.alfa',
          installed: false,
          versionName: null,
          versionCode: null,
        },
      ],
      catalog,
    );

    expect(response).toEqual({
      status: DeviceApplicationInventoryStatus.REPORTED,
      reportedAt,
      applications: [
        {
          name: 'Alfa',
          state: DeviceApplicationState.NOT_DETECTED,
          versionName: null,
          versionCode: null,
        },
        {
          name: 'Bravo',
          state: DeviceApplicationState.INSTALLED,
          versionName: '3.4.1',
          versionCode: '18',
        },
        {
          name: 'Charlie',
          state: DeviceApplicationState.UNKNOWN,
          versionName: null,
          versionCode: null,
        },
      ],
    });
  });

  it('comprobacion vacia: REPORTED sin ninguna INSTALLED', () => {
    const response = DeviceApplicationsResponseDto.from(
      reportedAt,
      catalog.applications.map(({ packageId }) => ({
        packageId,
        installed: false,
        versionName: null,
        versionCode: null,
      })),
      catalog,
    );

    expect(response.status).toBe(DeviceApplicationInventoryStatus.REPORTED);
    expect(response.applications.map(({ state }) => state)).toEqual([
      DeviceApplicationState.NOT_DETECTED,
      DeviceApplicationState.NOT_DETECTED,
      DeviceApplicationState.NOT_DETECTED,
    ]);
  });

  it('nunca lleva un packageId; un paquete guardado que ya no esta en el catalogo no sale', () => {
    const response = DeviceApplicationsResponseDto.from(
      reportedAt,
      [
        {
          packageId: 'com.example.retired',
          installed: true,
          versionName: '1.0.0',
          versionCode: '1',
        },
      ],
      catalog,
    );

    expect(JSON.stringify(response)).not.toMatch(/com\.example|packageId/);
    expect(response.applications).toHaveLength(3);
    expect(
      response.applications.every(
        ({ state }) => state === DeviceApplicationState.UNKNOWN,
      ),
    ).toBe(true);
    for (const application of response.applications)
      expect(Object.keys(application).sort()).toEqual([
        'name',
        'state',
        'versionCode',
        'versionName',
      ]);
  });

  it('el nombre es el del catalogo al leer: corregirlo corrige lo ya guardado', () => {
    const stored = [
      {
        packageId: 'com.example.alfa',
        installed: true,
        versionName: '1.0.0',
        versionCode: '1',
      },
    ];
    const renamed = new ApplicationCatalog([
      { packageId: 'com.example.alfa', name: 'Alfa Pro' },
    ]);

    expect(
      DeviceApplicationsResponseDto.from(reportedAt, stored, renamed)
        .applications,
    ).toEqual([
      {
        name: 'Alfa Pro',
        state: DeviceApplicationState.INSTALLED,
        versionName: '1.0.0',
        versionCode: '1',
      },
    ]);
  });
});
