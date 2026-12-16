import type { ConfigService } from '@nestjs/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import { requireJwtSecret, resolveDeviceJwtExpiresIn } from './jwt.config';

const config = (env: Record<string, string | undefined>) =>
  ({ get: (name: string) => env[name] }) as Pick<ConfigService, 'get'>;

describe('requireJwtSecret', () => {
  const NAMES = ['JWT_SECRET_KEY', 'DEVICE_JWT_SECRET'] as const;

  it.each(NAMES)('%s: sin valor no arranca en ningun entorno', (name) => {
    for (const value of [undefined, '', '   '])
      for (const NODE_ENV of [undefined, 'production'])
        expect(() =>
          requireJwtSecret(name, config({ [name]: value, NODE_ENV })),
        ).toThrow(`${name} no está definido`);
  });

  it.each(NAMES)(
    '%s: en produccion uno corto no arranca, y el error no lo dice',
    (name) => {
      const secret = 'x'.repeat(31);
      const read = () =>
        requireJwtSecret(
          name,
          config({ [name]: secret, NODE_ENV: 'production' }),
        );

      expect(read).toThrow('32 caracteres');
      expect(read).not.toThrow(secret);
      expect(
        requireJwtSecret(
          name,
          config({ [name]: 'x'.repeat(32), NODE_ENV: 'production' }),
        ),
      ).toHaveLength(32);
    },
  );

  it('los secretos publicos de .env.template no sirven en produccion', () => {
    const template = readFileSync(
      join(__dirname, '../../.env.template'),
      'utf8',
    );

    for (const name of NAMES) {
      const secret = new RegExp(`^${name}=(.+)$`, 'm').exec(template)?.[1];

      expect(secret).toBeTruthy();
      expect(requireJwtSecret(name, config({ [name]: secret }))).toBe(secret);
      expect(() =>
        requireJwtSecret(
          name,
          config({ [name]: secret, NODE_ENV: 'production' }),
        ),
      ).toThrow('32 caracteres');
    }
  });

  it('.env.template no propone ninguna credencial de administrador', () => {
    const template = readFileSync(
      join(__dirname, '../../.env.template'),
      'utf8',
    );

    expect(template).toMatch(/^BOOTSTRAP_ADMIN_PASSWORD=$/m);
    expect(template).toMatch(/^BOOTSTRAP_ADMIN_EMAIL=$/m);
    expect(template).toMatch(/^RESET_ADMIN_PASSWORD=$/m);
  });
});

describe('resolveDeviceJwtExpiresIn', () => {
  it.each([undefined, '', '  '])('%p es 24h', (raw) =>
    expect(resolveDeviceJwtExpiresIn(raw)).toBe('24h'),
  );

  it.each(['24h', '30m', '7d', '3600s', '12 h'])('admite %p', (raw) =>
    expect(resolveDeviceJwtExpiresIn(raw)).toBe(raw),
  );

  // `24` serian 24 milisegundos: cada tablet volveria a iniciar sesion sin parar.
  it.each(['24', '0h', '-1h', 'nunca', '1.5h', '24h;'])(
    'no arranca con %p',
    (raw) =>
      expect(() => resolveDeviceJwtExpiresIn(raw)).toThrow(
        'DEVICE_JWT_EXPIRES_IN',
      ),
  );
});
