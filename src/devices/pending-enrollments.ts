import { EntityManager } from 'typeorm';
import { DeviceEnrollment } from './entities/device-enrollment.entity';

/**
 * Invalida todos los codigos de activacion del dispositivo que no se usaron.
 *
 * Es definitivo: `revokedAt` no se borra nunca, asi que un codigo invalidado no
 * vuelve a servir aunque no haya vencido. `usedAt` no se toca: el codigo no se
 * uso, y los que si se usaron no entran en el filtro.
 *
 * Se llama SIEMPRE dentro de la transaccion que tiene bloqueada la fila del
 * dispositivo (`FOR NO KEY UPDATE`). Ese lock lo toman tambien la generacion y
 * la activacion, de modo que ningun codigo nace ni se consume entre medias.
 */
export const revokePendingEnrollments = async (
  manager: EntityManager,
  deviceId: string,
  now: Date,
): Promise<void> => {
  await manager
    .createQueryBuilder()
    .update(DeviceEnrollment)
    .set({ revokedAt: now })
    .where('"deviceId" = :deviceId', { deviceId })
    .andWhere('"usedAt" IS NULL')
    .andWhere('"revokedAt" IS NULL')
    .execute();
};
