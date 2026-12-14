import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/** Longitud maxima de `appVersion`. */
export const DIAGNOSTICS_APP_VERSION_MAX_LENGTH = 64;

/** Longitud maxima de `appBuildNumber`. */
export const DIAGNOSTICS_APP_BUILD_NUMBER_MAX_LENGTH = 32;

/**
 * Version legible de la aplicacion (`versionName` de Android).
 *
 * No se exige SemVer: Android acepta cualquier texto. Solo se rechaza lo que no
 * es un texto de una linea que se pueda mostrar: caracteres de control o de
 * formato (`\p{C}`, que incluye los de direccion bidi), separadores de linea y
 * espacios al principio o al final. No se recorta nada: lo que se guarda es
 * exactamente lo recibido.
 */
export const DIAGNOSTICS_APP_VERSION_PATTERN =
  /^[^\s\p{C}](?:[^\p{C}\p{Zl}\p{Zp}]*[^\s\p{C}])?$/u;

/**
 * Numero de compilacion.
 *
 * En Android, `package_info_plus` entrega el `versionCode` como texto decimal
 * (`"42"`). Se guarda como TEXTO, sin convertirlo a entero, y se admite un
 * juego de caracteres algo mas amplio (`1.4.0.42`, `42-hotfix`) para no
 * rechazar un diagnostico entero por un formato de compilacion distinto. Sin
 * espacios ni otros simbolos.
 */
export const DIAGNOSTICS_APP_BUILD_NUMBER_PATTERN = /^[0-9A-Za-z._+-]+$/;

/**
 * Diagnostico basico que publica la propia tablet con
 * `POST /device/diagnostics`.
 *
 * Todos los campos son opcionales y cada uno es una LECTURA:
 *
 * - ausente o `null`: no hay lectura de ese dato en esta publicacion; el
 *   backend conserva el ultimo valor conocido. `null` NUNCA borra un valor.
 * - con valor: reemplaza el ultimo valor conocido.
 *
 * Al menos uno tiene que llegar con valor (lo comprueba el servicio).
 *
 * No hay `deviceId` ni ningun otro identificador: el dispositivo es el del
 * Device JWT. Tampoco hay hora: la de recepcion la pone el backend. Con
 * `forbidNonWhitelisted`, cualquier otra propiedad hace fallar la peticion
 * entera con `400`.
 *
 * Sin conversiones implicitas (el `ValidationPipe` global no usa `transform`):
 * `"78"` no es un nivel de bateria ni `"true"` un booleano.
 */
export class PublishDeviceDiagnosticsDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(DIAGNOSTICS_APP_VERSION_MAX_LENGTH)
  @Matches(DIAGNOSTICS_APP_VERSION_PATTERN, {
    message:
      'appVersion must be a single line of printable text without leading or trailing spaces',
  })
  appVersion?: string | null;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(DIAGNOSTICS_APP_BUILD_NUMBER_MAX_LENGTH)
  @Matches(DIAGNOSTICS_APP_BUILD_NUMBER_PATTERN, {
    message:
      'appBuildNumber may only contain letters, digits and the characters . _ + -',
  })
  appBuildNumber?: string | null;

  /** Porcentaje de bateria: entero de 0 a 100. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  batteryLevel?: number | null;

  /** `true` si el dispositivo esta cargando. Solo un booleano JSON. */
  @IsOptional()
  @IsBoolean()
  isCharging?: boolean | null;
}
