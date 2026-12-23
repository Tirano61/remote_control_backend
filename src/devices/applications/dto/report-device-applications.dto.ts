import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsObject,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  ValidateBy,
  ValidateNested,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';
import { DIAGNOSTICS_APP_VERSION_PATTERN } from '../../diagnostics/dto/publish-device-diagnostics.dto';
import {
  ANDROID_PACKAGE_ID_MAX_LENGTH,
  ANDROID_PACKAGE_ID_PATTERN,
  DEVICE_APPLICATIONS_MAX_PACKAGES,
} from '../application-catalog';

/** Longitud maxima de `versionName`. */
export const APPLICATION_VERSION_NAME_MAX_LENGTH = 64;

/**
 * `versionName` de Android: cualquier texto de una linea que se pueda mostrar,
 * la misma regla que `appVersion` del diagnostico. No se exige SemVer.
 */
export const APPLICATION_VERSION_NAME_PATTERN = DIAGNOSTICS_APP_VERSION_PATTERN;

/**
 * `versionCode` de Android (`longVersionCode`) como texto decimal, sin ceros a
 * la izquierda y de hasta 19 digitos (cabe un `long`). Texto y no numero JSON: un
 * `long` no cabe siempre en un numero de JavaScript.
 */
export const APPLICATION_VERSION_CODE_PATTERN = /^(?:0|[1-9][0-9]{0,18})$/;

/**
 * La propiedad solo puede tener valor si `installed` es `true`: un paquete que
 * no se encontro no tiene version. `null` y ausente siempre valen.
 */
const OnlyWhenInstalled = (options?: ValidationOptions): PropertyDecorator =>
  ValidateBy(
    {
      name: 'onlyWhenInstalled',
      validator: {
        validate: (value: unknown, args?: ValidationArguments) =>
          value === null ||
          value === undefined ||
          (args?.object as { installed?: unknown } | undefined)?.installed ===
            true,
        defaultMessage: (args?: ValidationArguments) =>
          `${args?.property ?? 'value'} is only allowed when installed is true`,
      },
    },
    options,
  );

/**
 * Un paquete que la tablet CONSULTO y el resultado: si lo encontro instalado y,
 * en ese caso, su version.
 *
 * No hay nombre comercial: lo pone el backend desde su catalogo. Un `name`, o
 * cualquier otra propiedad, hace fallar la peticion entera con `400`.
 */
export class ReportedApplicationDto {
  /** `applicationId` de Android. Tiene que estar en el catalogo del backend. */
  @IsString()
  @MaxLength(ANDROID_PACKAGE_ID_MAX_LENGTH)
  @Matches(ANDROID_PACKAGE_ID_PATTERN, {
    message:
      'packageId must be an Android package name such as com.example.app',
  })
  packageId: string;

  /** `true`: instalada. `false`: consultada y no encontrada. Booleano JSON. */
  @IsBoolean()
  installed: boolean;

  /** Solo con `installed: true`. Ausente o `null`: version desconocida. */
  @IsOptional()
  @OnlyWhenInstalled()
  @IsString()
  @MinLength(1)
  @MaxLength(APPLICATION_VERSION_NAME_MAX_LENGTH)
  @Matches(APPLICATION_VERSION_NAME_PATTERN, {
    message:
      'versionName must be a single line of printable text without leading or trailing spaces',
  })
  versionName?: string | null;

  /** Solo con `installed: true`. Ausente o `null`: desconocido. */
  @IsOptional()
  @OnlyWhenInstalled()
  @IsString()
  @Matches(APPLICATION_VERSION_CODE_PATTERN, {
    message:
      'versionCode must be a decimal string of up to 19 digits without leading zeros',
  })
  versionCode?: string | null;
}

/**
 * Inventario que publica la propia tablet con `PUT /device/applications`.
 *
 * `applications` son los paquetes que ESTA version de la aplicacion puede
 * consultar (los que declara en `<queries>`), cada uno con su resultado. Un
 * paquete que no esta en la lista no se consulto: el backend no lo da por
 * ausente.
 *
 * No hay `deviceId` ni hora: el dispositivo es el del Device JWT y la hora la
 * pone el backend. Sin conversiones implicitas (`"true"` no es un booleano).
 */
export class ReportDeviceApplicationsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(DEVICE_APPLICATIONS_MAX_PACKAGES)
  @ArrayUnique(
    (application: ReportedApplicationDto | null | undefined) =>
      application?.packageId,
    { message: 'applications must not repeat a packageId' },
  )
  // Sin esto una lista dentro de la lista pasaria: `ValidateNested` valida
  // tambien los elementos de un array anidado.
  @IsObject({
    each: true,
    message: 'each value in applications must be an object',
  })
  @ValidateNested({ each: true })
  @Type(() => ReportedApplicationDto)
  applications: ReportedApplicationDto[];
}
