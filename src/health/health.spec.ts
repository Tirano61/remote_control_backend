import { INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getDataSourceToken } from '@nestjs/typeorm';
import type { Server } from 'http';
import * as request from 'supertest';
import { HealthController } from './health.controller';
import { READINESS_TIMEOUT_MS, ReadinessService } from './readiness.service';

/** Una entidad minima, con lo unico que lee el servicio. */
const entityMetadatas = [
  {
    schema: undefined,
    tableName: 'devices',
    columns: [
      { databaseName: 'id', isVirtualProperty: false },
      { databaseName: 'publicId', isVirtualProperty: false },
      { databaseName: 'computed', isVirtualProperty: true },
    ],
  },
];

describe('health', () => {
  const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>();
  let app: INestApplication<Server>;
  let errors: jest.SpyInstance;

  beforeEach(async () => {
    query.mockReset().mockResolvedValue([]);
    errors = jest.spyOn(Logger.prototype, 'error').mockImplementation();
    jest.spyOn(Logger.prototype, 'log').mockImplementation();

    const moduleRef = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        ReadinessService,
        { provide: getDataSourceToken(), useValue: { entityMetadatas, query } },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await app.close();
  });

  const ready = () => request(app.getHttpServer()).get('/health/ready');

  it('GET /health responde sin tocar la base de datos', async () => {
    query.mockRejectedValue(new Error('down'));

    await request(app.getHttpServer())
      .get('/health')
      .expect(200, { status: 'ok' });

    expect(query).not.toHaveBeenCalled();
  });

  it('GET /health/ready comprueba el esquema una vez y luego solo la conexion', async () => {
    await ready().expect(200, { status: 'ready' });
    await ready().expect(200, { status: 'ready' });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0][1]).toEqual([
      [null, null],
      ['devices', 'devices'],
      ['id', 'publicId'],
    ]);
    expect(query.mock.calls[1]).toEqual(['SELECT 1']);
  });

  it('un esquema incompleto es 503 y vuelve a 200 cuando llega la migracion', async () => {
    query.mockResolvedValue([{ column: 'devices.publicId' }]);

    // El motivo queda en el log del servidor, nunca en la respuesta.
    await ready().expect(503, {
      message: 'Service Unavailable',
      statusCode: 503,
    });
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining('lacks devices.publicId'),
    );

    query.mockResolvedValue([]);
    await ready().expect(200);
  });

  it('un fallo de PostgreSQL es 503, se registra una vez y sin el mensaje del driver', async () => {
    query.mockRejectedValue(
      Object.assign(new Error('connect ECONNREFUSED db.example.net user=x'), {
        code: 'ECONNREFUSED',
      }),
    );

    await ready().expect(503);
    await ready().expect(503);

    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledWith(
      'Not ready: PostgreSQL check failed (ECONNREFUSED)',
    );
  });

  it('una base que no contesta es 503, y las peticiones comparten una sola consulta', async () => {
    const service = app.get(ReadinessService);
    jest.useFakeTimers();
    query.mockReturnValue(new Promise(() => undefined));

    const answers = Promise.all([service.isReady(), service.isReady()]);
    await jest.advanceTimersByTimeAsync(READINESS_TIMEOUT_MS);

    expect(await answers).toEqual([false, false]);
    expect(query).toHaveBeenCalledTimes(1);
  });
});
