import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { PublishDeviceDiagnosticsDto } from './publish-device-diagnostics.dto';

/**
 * Validacion del body de `POST /device/diagnostics`.
 *
 * Pasa por un `ValidationPipe` con las mismas opciones que `main.ts`
 * (`whitelist` + `forbidNonWhitelisted`, sin `transform`): lo que se prueba es
 * exactamente lo que rechaza o deja pasar la aplicacion.
 */
describe('PublishDeviceDiagnosticsDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
  });

  const validate = (body: unknown): Promise<unknown> =>
    pipe.transform(body, {
      type: 'body',
      metatype: PublishDeviceDiagnosticsDto,
    });

  /** Mensajes del `400`, o `null` si el body es valido. */
  const errorsOf = async (body: unknown): Promise<string[] | null> => {
    try {
      await validate(body);
      return null;
    } catch (error) {
      expect(error).toBeInstanceOf(BadRequestException);
      const response = (error as BadRequestException).getResponse() as {
        message: string | string[];
      };
      return ([] as string[]).concat(response.message);
    }
  };

  const accepted = async (body: unknown) =>
    expect(await errorsOf(body)).toBeNull();

  const rejected = async (body: unknown, field: string) => {
    const errors = await errorsOf(body);
    expect(errors).not.toBeNull();
    expect(errors!.join(' | ')).toContain(field);
  };

  it('publicacion completa valida', async () => {
    await accepted({
      appVersion: '1.4.0',
      appBuildNumber: '42',
      batteryLevel: 78,
      isCharging: true,
    });
  });

  describe('appVersion', () => {
    it('ausente: valido (los demas campos bastan)', async () => {
      await accepted({ batteryLevel: 50 });
    });

    it.each([
      ['SemVer', '1.4.0'],
      ['dos numeros', '1.4'],
      ['pre-release y build', '1.4.0-beta.2+7'],
      ['con espacios internos y texto libre', '2026.12 Recepcion (beta)'],
      ['acentos', 'versión-ñ'],
      ['un caracter', '7'],
      ['64 caracteres', 'v'.repeat(64)],
    ])('%s: valido', async (_title, appVersion) => {
      await accepted({ appVersion });
    });

    it.each([
      ['vacia', ''],
      ['solo espacios', '   '],
      ['espacio inicial', ' 1.4.0'],
      ['espacio final', '1.4.0 '],
      ['salto de linea', '1.4.0\nmalicioso'],
      ['tabulador', '1.4\t0'],
      ['caracter de control', '1.4.0\u0000'],
      ['override bidi (U+202E)', '1.4.0‮exe'],
      ['ancho cero (U+200B)', '1.4​.0'],
      ['separador de linea (U+2028)', '1.4 0'],
      ['65 caracteres', 'v'.repeat(65)],
    ])('%s: 400', async (_title, appVersion) => {
      await rejected({ appVersion }, 'appVersion');
    });

    it.each([
      ['numero', 1.4],
      ['objeto', { major: 1 }],
      ['array', ['1.4.0']],
      ['booleano', true],
    ])('%s en lugar de texto: 400', async (_title, appVersion) => {
      await rejected({ appVersion }, 'appVersion');
    });
  });

  describe('appBuildNumber', () => {
    it.each([
      ['versionCode de Android', '42'],
      ['versionCode largo', '2100000000'],
      ['versionCode con major (long)', '4294967338'],
      ['con puntos', '1.4.0.42'],
      ['con sufijo', '42-hotfix_2+b'],
      ['32 caracteres', '9'.repeat(32)],
    ])('%s: valido', async (_title, appBuildNumber) => {
      await accepted({ appBuildNumber });
    });

    it.each([
      ['33 caracteres', '9'.repeat(33)],
      ['vacio', ''],
      ['con espacio', '42 43'],
      ['con barra', '42/43'],
      ['con salto de linea', '42\n'],
      ['con comillas', '"42"'],
    ])('%s: 400', async (_title, appBuildNumber) => {
      await rejected({ appBuildNumber }, 'appBuildNumber');
    });

    it.each([
      ['numero JSON (no se convierte)', 42],
      ['objeto', { code: 42 }],
      ['array', ['42']],
    ])('%s: 400', async (_title, appBuildNumber) => {
      await rejected({ appBuildNumber }, 'appBuildNumber');
    });
  });

  describe('batteryLevel', () => {
    it.each([0, 1, 50, 99, 100])('%p: valido', async (batteryLevel) => {
      await accepted({ batteryLevel });
    });

    it.each([
      ['negativo', -1],
      ['mayor que 100', 101],
      ['decimal', 78.5],
      ['decimal casi entero', 99.999],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['texto numerico', '78'],
      ['booleano', true],
      ['objeto', { level: 78 }],
    ])('%s: 400', async (_title, batteryLevel) => {
      await rejected({ batteryLevel }, 'batteryLevel');
    });
  });

  describe('isCharging', () => {
    it.each([true, false])('%p: valido', async (isCharging) => {
      await accepted({ isCharging });
    });

    it.each([
      ['"true"', 'true'],
      ['"false"', 'false'],
      ['1', 1],
      ['0', 0],
      ['objeto', {}],
    ])('%s: 400', async (_title, isCharging) => {
      await rejected({ isCharging }, 'isCharging');
    });
  });

  describe('campos ausentes y null', () => {
    it('null en cualquier campo pasa la validacion (significa "sin lectura")', async () => {
      await accepted({
        appVersion: null,
        appBuildNumber: null,
        batteryLevel: null,
        isCharging: false,
      });
    });

    it('el DTO no decide si hay alguna lectura: eso es del servicio', async () => {
      await accepted({});
    });
  });

  describe('campos desconocidos (forbidNonWhitelisted)', () => {
    it.each([
      'deviceId',
      'publicId',
      'credentialId',
      'deviceSecret',
      'token',
      'reportedAt',
      'diagnosticsReportedAt',
      'updatedAt',
      'isOnline',
      'isActive',
      'manufacturer',
    ])('%s: 400', async (field) => {
      await rejected(
        { batteryLevel: 50, [field]: 'x' },
        `property ${field} should not exist`,
      );
    });

    it('un body que no es un objeto: 400', async () => {
      await expect(validate([{ batteryLevel: 50 }])).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });
});
