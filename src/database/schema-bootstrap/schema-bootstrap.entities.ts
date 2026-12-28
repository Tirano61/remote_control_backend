import { getMetadataArgsStorage } from 'typeorm';
import { User } from '../../auth/entities/user.entity';
import { DeviceApplicationInventory } from '../../devices/entities/device-application-inventory.entity';
import { DeviceApplication } from '../../devices/entities/device-application.entity';
import { DeviceCredential } from '../../devices/entities/device-credential.entity';
import { DeviceEnrollment } from '../../devices/entities/device-enrollment.entity';
import { Device } from '../../devices/entities/device.entity';
import { RemoteSession } from '../../remote-sessions/entities/remote-session.entity';
import { SupportRequest } from '../../support-requests/entities/support-request.entity';

export type EntityClass = new () => object;

/**
 * Las entidades cuyo esquema crea la inicializacion de produccion.
 *
 * Es una lista explicita y no `autoLoadEntities`: obtener la de los modulos
 * exigiria importar `AppModule`, y su `ConfigModule.forRoot()` cargaria el `.env`
 * de desarrollo en el proceso. Que coincide con lo que registran los modulos lo
 * comprueba `schema-bootstrap.spec.ts`.
 */
export const SCHEMA_BOOTSTRAP_ENTITIES: readonly EntityClass[] = [
  User,
  Device,
  DeviceCredential,
  DeviceEnrollment,
  SupportRequest,
  RemoteSession,
  DeviceApplicationInventory,
  DeviceApplication,
];

/**
 * Comprueba la lista antes de conectar: sin entidades no hay nada que crear, y
 * una clase sin `@Entity` o repetida daria un plan distinto del de la aplicacion.
 *
 * Devuelve el nombre de tabla de cada una, en el mismo orden.
 */
export const assertEntities = (entities: readonly EntityClass[]): string[] => {
  if (entities.length === 0)
    throw new Error(
      'No TypeORM entity was given: there is no schema to create.',
    );

  const tables = getMetadataArgsStorage().tables;

  const names = entities.map((entity) => {
    const table = tables.find((candidate) => candidate.target === entity);

    if (!table)
      throw new Error(`${entity.name} is not a TypeORM entity (no @Entity).`);

    return table.name ?? entity.name;
  });

  const repeated = names.filter((name, index) => names.indexOf(name) !== index);

  if (repeated.length > 0)
    throw new Error(`Repeated entity tables: ${repeated.join(', ')}.`);

  return names;
};
