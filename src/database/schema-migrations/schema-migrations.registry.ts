/**
 * Las migraciones de esquema revisadas, en el orden en que se aplican. Cada una es
 * un fichero de `migrations/` con la forma `BEGIN; ... COMMIT;` (ver
 * `migrationBody`) y la lista de objetos del catalogo que crea o quita.
 *
 * Con esa lista el ejecutor (`npm run db:migrate:production`) sabe, mirando solo
 * el catalogo, en que estado esta cada una:
 *
 *   pendiente  todos los objetos como ANTES (lo que crea no existe, lo que quita si)
 *   aplicada   todos como DESPUES
 *   a medias   cualquier otra cosa: no se toca, porque no es ningun estado conocido
 *
 * No hay una tabla de migraciones aplicadas: una base creada con
 * `npm run db:bootstrap:production` despues de una migracion ya la tiene, y el
 * catalogo lo dice igual. Los nombres son los del fichero, no los de las
 * entidades: el fichero no cambia aunque cambie el codigo.
 *
 * Una migracion nueva: su fichero, su entrada aqui (al final) y que
 * `schema-migrations.cli.spec.ts` y `test/schema-migrations.db-spec.ts` pasen.
 * Guia: migrations/README.md.
 */

export type CatalogObjectKind = 'table' | 'column' | 'index' | 'constraint';

export interface CatalogChange {
  readonly kind: CatalogObjectKind;
  /** Tabla del esquema de la conexion (`current_schema()`). */
  readonly table: string;
  /**
   * Columna, indice o restriccion (CHECK, UNIQUE, clave foranea...). Con
   * `kind: 'table'`, la propia tabla: el mismo nombre que `table`.
   *
   * Una tabla que la migracion CREA se declara como `table` (ademas de sus
   * columnas y restricciones): antes de aplicarla no existe ni tiene dueno, y el
   * ejecutor pide entonces permiso para crear en el esquema.
   */
  readonly name: string;
  /** Lo que la migracion hace con el. */
  readonly change: 'adds' | 'drops';
}

export interface SchemaMigration {
  /** El nombre del fichero sin `.up.sql`. Ordena las migraciones. */
  readonly name: string;
  /** Relativo a la raiz del repositorio. */
  readonly file: string;
  readonly changes: readonly CatalogChange[];
}

export const SCHEMA_MIGRATIONS: readonly SchemaMigration[] = [
  {
    // Eliminacion administrativa de usuarios y dispositivos (borrado logico).
    name: '20261222_admin_deletion',
    file: 'migrations/20261222_admin_deletion.up.sql',
    changes: [
      { kind: 'column', table: 'users', name: 'deletedAt', change: 'adds' },
      { kind: 'column', table: 'devices', name: 'deletedAt', change: 'adds' },
      {
        kind: 'index',
        table: 'users',
        name: 'IDX_users_email_live',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'users',
        name: 'UQ_97672ac88f789774dd47f7c8be3',
        change: 'drops',
      },
      {
        kind: 'constraint',
        table: 'users',
        name: 'CHK_users_deleted_inactive',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'devices',
        name: 'CHK_devices_deleted_inactive',
        change: 'adds',
      },
    ],
  },
  {
    // Inventario de aplicaciones por dispositivo: dos tablas nuevas.
    name: '20261223_device_application_inventory',
    file: 'migrations/20261223_device_application_inventory.up.sql',
    changes: [
      {
        kind: 'table',
        table: 'device_application_inventories',
        name: 'device_application_inventories',
        change: 'adds',
      },
      {
        kind: 'column',
        table: 'device_application_inventories',
        name: 'deviceId',
        change: 'adds',
      },
      {
        kind: 'column',
        table: 'device_application_inventories',
        name: 'reportedAt',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'device_application_inventories',
        name: 'PK_device_application_inventories',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'device_application_inventories',
        name: 'FK_device_application_inventories_device',
        change: 'adds',
      },
      {
        kind: 'table',
        table: 'device_applications',
        name: 'device_applications',
        change: 'adds',
      },
      {
        kind: 'column',
        table: 'device_applications',
        name: 'deviceId',
        change: 'adds',
      },
      {
        kind: 'column',
        table: 'device_applications',
        name: 'packageId',
        change: 'adds',
      },
      {
        kind: 'column',
        table: 'device_applications',
        name: 'installed',
        change: 'adds',
      },
      {
        kind: 'column',
        table: 'device_applications',
        name: 'versionName',
        change: 'adds',
      },
      {
        kind: 'column',
        table: 'device_applications',
        name: 'versionCode',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'device_applications',
        name: 'PK_device_applications',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'device_applications',
        name: 'CHK_device_applications_version_when_installed',
        change: 'adds',
      },
      {
        kind: 'constraint',
        table: 'device_applications',
        name: 'FK_device_applications_inventory',
        change: 'adds',
      },
    ],
  },
  {
    // Alias del dispositivo, editable desde la tablet: una columna.
    name: '20261228_device_alias',
    file: 'migrations/20261228_device_alias.up.sql',
    changes: [
      { kind: 'column', table: 'devices', name: 'alias', change: 'adds' },
    ],
  },
];
