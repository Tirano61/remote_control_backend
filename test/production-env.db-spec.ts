import { readFileSync } from 'fs';
import { join } from 'path';
import { ValidRoles } from '../src/auth/interfaces/valid-roles';
import { startRevocationApp } from './support/revocation-app';

/**
 * `infra/backend/backend.env.example` deja vacias las variables opcionales, y
 * systemd las pasa asi, vacias. Tiene que ser lo mismo que no ponerlas: una que no lo
 * respete puede arrancar bien y fallar despues.
 */
describe('variables de produccion', () => {
  const template = readFileSync(
    join(__dirname, '../infra/backend/backend.env.example'),
    'utf8',
  );
  const variables = [...template.matchAll(/^([A-Z_]+)=(.*)$/gm)]
    .map(([, name, value]) => ({ name, value: value.trim() }))
    // La conexion es la de la prueba, y los secretos los pone `startRevocationApp`.
    .filter(
      ({ name }) =>
        !['DATABASE_URL', 'JWT_SECRET_KEY', 'DEVICE_JWT_SECRET'].includes(name),
    );
  const original = { ...process.env };

  afterEach(() => {
    process.env = original;
  });

  it('con las opcionales vacias, una tablet se enrola, inicia sesion y se conecta', async () => {
    expect(variables.map(({ name }) => name)).toContain(
      'DEVICE_JWT_EXPIRES_IN',
    );
    for (const { name, value } of variables) process.env[name] = value;

    const rc = await startRevocationApp();

    try {
      const admin = await rc.seedTechnician([ValidRoles.admin]);
      const { device } = await rc.enrollDevice();
      const secret = await rc.reEnroll(admin, device);
      const token = await rc.loginDevice(device.id, secret);

      expect(await rc.connectDevice(token).outcome).toEqual({
        connected: true,
      });
    } finally {
      await rc.close();
    }
  });
});
