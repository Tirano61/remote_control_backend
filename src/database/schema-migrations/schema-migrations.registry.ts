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

export type CatalogObjectKind = 'column' | 'index' | 'constraint';

export interface CatalogChange {
  readonly kind: CatalogObjectKind;
  /** Tabla del esquema de la conexion (`current_schema()`). */
  readonly table: string;
  /** Columna, indice o restriccion (CHECK, UNIQUE, clave foranea...). */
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
];
