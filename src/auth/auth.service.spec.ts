import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { Repository } from 'typeorm';
import { AuthService } from './auth.service';
import { User } from './entities/user.entity';
import { ValidRoles } from './interfaces/valid-roles';

/**
 * Generacion de los User JWT (`tokenVersion`).
 *
 * Un token solo vale mientras su generacion coincida con la de la cuenta. Es lo
 * que impide que un token emitido antes de una desactivacion vuelva a servir
 * cuando la cuenta se reactiva: hay que iniciar sesion de nuevo.
 */

const PASSWORD = 'Abc12345';

describe('AuthService (generacion de tokens)', () => {
  let service: AuthService;
  let user: User;
  const sign = jest.fn(() => 'signed-jwt');
  const verifyAsync = jest.fn();

  const userRepository = {
    findOneBy: jest.fn(() => Promise.resolve({ ...user } as User)),
    findOne: jest.fn(() =>
      Promise.resolve({
        ...user,
        password: bcrypt.hashSync(PASSWORD, 4),
      } as User),
    ),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    user = {
      id: randomUUID(),
      email: 'ana@acme.com',
      fullName: 'Ana Tecnica',
      isActive: true,
      roles: [ValidRoles.tecnico],
      tokenVersion: 3,
      created_at: new Date(),
      updated_at: new Date(),
    } as User;

    service = new AuthService(
      userRepository as unknown as Repository<User>,
      { sign, verifyAsync } as unknown as JwtService,
    );
  });

  describe('validateJwtPayload', () => {
    it('acepta un token de la generacion vigente', async () => {
      await expect(
        service.validateJwtPayload({ id: user.id, tokenVersion: 3 }),
      ).resolves.toMatchObject({ id: user.id });
    });

    it('rechaza un token de una generacion anterior (emitido antes de una desactivacion)', async () => {
      await expect(
        service.validateJwtPayload({ id: user.id, tokenVersion: 2 }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('un token sin generacion cuenta como 0: vale para una cuenta que nunca cambio', async () => {
      user.tokenVersion = 0;

      await expect(
        service.validateJwtPayload({ id: user.id }),
      ).resolves.toMatchObject({ id: user.id });
    });

    it('un token sin generacion no vale si la cuenta ya cambio de estado', async () => {
      await expect(
        service.validateJwtPayload({ id: user.id }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('una cuenta inactiva se rechaza aunque la generacion coincida', async () => {
      user.isActive = false;

      await expect(
        service.validateJwtPayload({ id: user.id, tokenVersion: 3 }),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('el handshake (authenticateToken) aplica la misma regla', async () => {
      verifyAsync.mockResolvedValue({ id: user.id, tokenVersion: 1 });

      await expect(
        service.authenticateToken('jwt-anterior'),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe('emision', () => {
    it('login firma con la generacion vigente y no la devuelve', async () => {
      const response = await service.loginUser({
        email: user.email,
        password: PASSWORD,
      });

      expect(sign).toHaveBeenCalledWith({ id: user.id, tokenVersion: 3 });
      expect(response).not.toHaveProperty('tokenVersion');
      expect(response).not.toHaveProperty('password');
      expect(response.token).toBe('signed-jwt');
    });

    it('una cuenta que no existe cuesta lo mismo que una contrasena incorrecta', async () => {
      const compare = jest.spyOn(bcrypt, 'compare');
      const login = (email: string) =>
        service.loginUser({ email, password: 'Otra12345' });

      userRepository.findOne.mockResolvedValueOnce(null as unknown as User);
      await expect(login('nadie@acme.com')).rejects.toThrow(
        'Credentials are not valid',
      );
      await expect(login(user.email)).rejects.toThrow(
        'Credentials are not valid',
      );

      // Las dos comparan, y contra un hash bcrypt de verdad.
      expect(compare).toHaveBeenCalledTimes(2);
      for (const [, hash] of compare.mock.calls)
        expect(hash).toMatch(/^\$2b\$\d\d\$.{53}$/);
      compare.mockRestore();
    });

    it('check-status renueva con la generacion vigente y no la devuelve', () => {
      const response = service.checkAuthStatus({ ...user } as User);

      expect(sign).toHaveBeenCalledWith({ id: user.id, tokenVersion: 3 });
      expect(response).not.toHaveProperty('tokenVersion');
    });
  });
});
