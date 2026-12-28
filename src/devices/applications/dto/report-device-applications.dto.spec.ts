import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { DEVICE_APPLICATIONS_MAX_PACKAGES } from '../application-catalog';
import { ReportDeviceApplicationsDto } from './report-device-applications.dto';

/**
 * Validacion del body de `PUT /device/applications`.
 *
 * Pasa por un `ValidationPipe` con las mismas opciones que `main.ts`
 * (`whitelist` + `forbidNonWhitelisted`, sin `transform`): lo que se prueba es
 * exactamente lo que rechaza o deja pasar la aplicacion. Que el paquete este en
 * el catalogo lo comprueba el servicio, no el DTO.
 */
describe('ReportDeviceApplicationsDto', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
  });

  const validate = (body: unknown): Promise<unknown> =>
    pipe.transform(body, {
      type: 'body',
      metatype: ReportDeviceApplicationsDto,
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

  const rejected = async (body: unknown, fragment: string) => {
    const errors = await errorsOf(body);
    expect(errors).not.toBeNull();
    expect(errors!.join(' | ')).toContain(fragment);
  };

  const app = (extra: object = {}) => ({
    packageId: 'com.dramirez.jaguar2',
    installed: true,
    versionName: '3.4.1',
    versionCode: '18',
    ...extra,
  });

  it('inventario valido: instalada con version, sin version y no detectada', async () => {
    await accepted({
      applications: [
        app(),
        { packageId: 'com.dramirez.yaguar', installed: true },
        {
          packageId: 'com.dramirez.st.remoto',
          installed: true,
          versionName: null,
          versionCode: null,
        },
        { packageId: 'com.dramirez.x1', installed: false },
        {
          packageId: 'com.dramirez.h1',
          installed: false,
          versionName: null,
          versionCode: null,
        },
      ],
    });
  });

  it('lo validado es lo enviado: no agrega ni quita propiedades', async () => {
    const body = {
      applications: [app(), { packageId: 'a.b', installed: false }],
    };

    expect(await validate(body)).toEqual(body);
  });

  describe('applications', () => {
    it.each([
      ['ausente', {}],
      ['null', { applications: null }],
      ['un objeto', { applications: app() }],
      ['un texto', { applications: 'com.dramirez.jaguar2' }],
    ])('%s: 400', async (_, body) => {
      await rejected(body, 'applications');
    });

    it('vacio: 400 (un inventario consulta al menos un paquete)', async () => {
      await rejected(
        { applications: [] },
        'applications must contain at least 1 elements',
      );
    });

    it(`hasta ${DEVICE_APPLICATIONS_MAX_PACKAGES} paquetes; uno mas, 400`, async () => {
      const many = (count: number) =>
        Array.from({ length: count }, (_, index) => ({
          packageId: `com.example.app${index}`,
          installed: false,
        }));

      await accepted({ applications: many(DEVICE_APPLICATIONS_MAX_PACKAGES) });
      await rejected(
        { applications: many(DEVICE_APPLICATIONS_MAX_PACKAGES + 1) },
        `applications must contain no more than ${DEVICE_APPLICATIONS_MAX_PACKAGES} elements`,
      );
    });

    it('un packageId repetido: 400, aunque cambie el resto', async () => {
      await rejected(
        {
          applications: [
            app(),
            { packageId: 'com.dramirez.jaguar2', installed: false },
          ],
        },
        'applications must not repeat a packageId',
      );
    });

    it.each([
      ['null', null],
      ['un numero', 1],
      ['un texto', 'com.dramirez.jaguar2'],
      ['una lista', [app()]],
    ])('un elemento que no es un objeto (%s): 400', async (_, item) => {
      await rejected({ applications: [app(), item] }, 'applications');
    });

    it('una lista dentro de la lista: 400 aunque sus elementos sean validos', async () => {
      await rejected(
        { applications: [app(), [app({ packageId: 'com.example.other' })]] },
        'each value in applications must be an object',
      );
    });
  });

  describe('packageId', () => {
    it.each([
      'com.dramirez.st.remoto',
      'com.dramirez.st_hacienda_palermo',
      'a.b',
      'A1.b_2.C3',
    ])('%s: valido', async (packageId) => {
      await accepted({ applications: [app({ packageId })] });
    });

    it.each([
      ['ausente', undefined],
      ['vacio', ''],
      ['un solo segmento', 'jaguar2'],
      ['segmento que empieza con digito', 'com.1dramirez.app'],
      ['segmento vacio', 'com..app'],
      ['punto final', 'com.app.'],
      ['espacio', 'com.dramirez.jaguar 2'],
      ['guion', 'com.dra-mirez.app'],
      ['salto de linea', 'com.dramirez.app\n'],
      ['un numero', 42],
      ['demasiado largo', `com.${'a'.repeat(252)}`],
    ])('%s: 400', async (_, packageId) => {
      await rejected({ applications: [app({ packageId })] }, 'packageId');
    });

    it('255 caracteres: valido', async () => {
      await accepted({
        applications: [app({ packageId: `com.${'a'.repeat(251)}` })],
      });
    });
  });

  describe('installed', () => {
    it.each([
      ['ausente', undefined],
      ['null', null],
      ['texto "true"', 'true'],
      ['1', 1],
      ['0', 0],
    ])('%s: 400', async (_, installed) => {
      await rejected(
        {
          applications: [{ packageId: 'com.dramirez.jaguar2', installed }],
        },
        'installed must be a boolean value',
      );
    });
  });

  describe('versionName y versionCode', () => {
    it('con installed: false y una version: 400 (no hay version de lo que no esta)', async () => {
      await rejected(
        { applications: [app({ installed: false, versionCode: null })] },
        'versionName is only allowed when installed is true',
      );
      await rejected(
        { applications: [app({ installed: false, versionName: null })] },
        'versionCode is only allowed when installed is true',
      );
    });

    it.each(['3.4.1', '1.0.25-beta', '2026.12 beta', 'v3', 'x'.repeat(64)])(
      'versionName %s: valido',
      async (versionName) => {
        await accepted({ applications: [app({ versionName })] });
      },
    );

    it.each([
      ['vacio', ''],
      ['espacio al principio', ' 3.4.1'],
      ['salto de linea', '3.4\n1'],
      ['caracter de control', '3.4.1\u0007'],
      ['override bidi', '3.4.1\u202e'],
      ['demasiado largo', 'x'.repeat(65)],
      ['un numero', 3.4],
    ])('versionName %s: 400', async (_, versionName) => {
      await rejected({ applications: [app({ versionName })] }, 'versionName');
    });

    it.each(['0', '18', '52', '9223372036854775807'])(
      'versionCode %s: valido',
      async (versionCode) => {
        await accepted({ applications: [app({ versionCode })] });
      },
    );

    it.each([
      ['un numero JSON', 18],
      ['vacio', ''],
      ['cero a la izquierda', '018'],
      ['negativo', '-1'],
      ['decimal', '1.5'],
      ['mas de 19 digitos', '1'.repeat(20)],
      ['espacio', ' 18'],
    ])('versionCode %s: 400', async (_, versionCode) => {
      await rejected({ applications: [app({ versionCode })] }, 'versionCode');
    });
  });

  describe('propiedades que el cliente no puede enviar', () => {
    it.each([
      ['name', { name: 'Jaguar BT' }],
      ['deviceId', { deviceId: '550e8400-e29b-41d4-a716-446655440000' }],
      ['reportedAt', { reportedAt: '2026-12-23T00:00:00.000Z' }],
      ['state', { state: 'INSTALLED' }],
    ])('%s dentro de un paquete: 400', async (property, extra) => {
      await rejected(
        { applications: [app(extra)] },
        `property ${property} should not exist`,
      );
    });

    it.each([
      ['deviceId', '550e8400-e29b-41d4-a716-446655440000'],
      ['publicId', '384-729-142'],
      ['reportedAt', '2026-12-23T00:00:00.000Z'],
      ['names', { 'com.dramirez.jaguar2': 'Otra' }],
    ])('%s junto a applications: 400', async (property, value) => {
      await rejected(
        { applications: [app()], [property]: value },
        `property ${property} should not exist`,
      );
    });
  });
});
