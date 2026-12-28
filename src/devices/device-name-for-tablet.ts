import { Device } from './entities/device.entity';

/**
 * El `name` que recibe la TABLET (activacion, login y check-status): el
 * administrativo o, si no tiene, el `publicId`.
 *
 * `name` admite NULL (`POST /devices` acepta un body vacio y `PATCH` acepta
 * `null`), pero las apps Android instaladas exigen ahi un texto no vacio: con
 * `null` no pueden leer la respuesta, y en la activacion eso ocurre con el
 * codigo ya consumido y el `deviceSecret` perdido. Para ellas es un texto que se
 * muestra, y el `publicId` ya lo muestran.
 *
 * No se guarda: la API administrativa sigue devolviendo `name: null`.
 */
export const deviceNameForTablet = (
  device: Pick<Device, 'name' | 'publicId'>,
): string => (device.name?.trim() ? device.name : device.publicId);
