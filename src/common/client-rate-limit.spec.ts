import { Controller, HttpCode, Post } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { Server } from 'http';
import * as request from 'supertest';
import { configureHttpApp } from '../config/http-app.config';
import {
  AUTH_RATE_LIMITED,
  clientKey,
  LimitByClient,
} from './client-rate-limit';

@Controller()
class PublicController {
  @Post('a')
  @HttpCode(200)
  @LimitByClient({ capacity: 3, refillIntervalMs: 60_000 })
  a() {
    return 'a';
  }

  @Post('b')
  @HttpCode(200)
  @LimitByClient({ capacity: 3, refillIntervalMs: 60_000 })
  b() {
    return 'b';
  }

  @Post('free')
  @HttpCode(200)
  free() {
    return 'free';
  }
}

describe('clientKey', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2'],
    ['2001:DB8:1:2::1', '2001:db8:1:2'],
    ['2001:0db8:0001:0002::1', '2001:db8:1:2'],
    ['2001:db8::1', '2001:db8:0:0'],
    ['fe80::1%eth0', 'fe80:0:0:0'],
    ['::1', '0:0:0:0'],
    [undefined, 'unknown'],
  ])('%p -> %p', (ip, key) => expect(clientKey(ip)).toBe(key));
});

describe('LimitByClient', () => {
  let app: NestExpressApplication;
  let server: Server;

  beforeEach(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [PublicController],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    configureHttpApp(app, []);
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  });

  afterEach(() => app.close());

  /** Como Nginx: la conexion llega por loopback y la direccion, en la cabecera. */
  const from = (path: string, ip: string) =>
    request(server).post(path).set('X-Forwarded-For', ip);

  it('agotados los intentos responde 429 con codigo y espera', async () => {
    for (let i = 0; i < 3; i++) await from('/a', '203.0.113.7').expect(200);

    const { body } = (await from('/a', '203.0.113.7').expect(429)) as {
      body: unknown;
    };

    expect(body).toEqual({
      statusCode: 429,
      code: AUTH_RATE_LIMITED,
      message: 'Too many attempts',
      error: 'Too Many Requests',
      retryAfterSeconds: 60,
    });
  });

  it('no afecta a otra direccion, a otro endpoint ni a las rutas sin limite', async () => {
    for (let i = 0; i < 4; i++) await from('/a', '203.0.113.7');

    await from('/a', '203.0.113.8').expect(200);
    await from('/b', '203.0.113.7').expect(200);
    for (let i = 0; i < 10; i++) await from('/free', '203.0.113.7').expect(200);
  });

  it('una direccion falsificada delante de la real no cuenta', async () => {
    // Nginx sustituye la cabecera. Si alguna vez la ampliara, la ultima seguiria
    // siendo la que puso el.
    for (let i = 0; i < 3; i++)
      await from('/a', `198.51.100.${i}, 203.0.113.7`).expect(200);

    await from('/a', '198.51.100.99, 203.0.113.7').expect(429);
  });

  it('solo se fia de X-Forwarded-For si la conexion llega por loopback', () => {
    const trust = app.getHttpAdapter().getInstance().get('trust proxy fn') as (
      address: string,
      hop: number,
    ) => boolean;

    expect(trust('127.0.0.1', 0)).toBe(true);
    expect(trust('::1', 0)).toBe(true);
    for (const address of ['203.0.113.7', '192.168.18.136', '10.0.0.2'])
      expect(trust(address, 0)).toBe(false);
  });

  it('no dice que servidor es', async () => {
    const response = await request(server).post('/free').expect(200);

    expect(response.headers).not.toHaveProperty('x-powered-by');
  });
});
