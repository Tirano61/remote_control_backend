import { IsDeviceAlias } from '../device-alias.rules';

/**
 * Body de `PUT /device/alias`.
 *
 * `alias` es obligatorio: `null` o un texto vacio lo quitan, pero un body sin el
 * campo es `400` y no un borrado accidental. No hay ningun otro campo: el
 * dispositivo es el del Device JWT.
 */
export class SetDeviceAliasDto {
  @IsDeviceAlias()
  alias: string | null;
}

/** El alias que quedo guardado, ya normalizado. */
export class DeviceAliasResponseDto {
  alias: string | null;
}
