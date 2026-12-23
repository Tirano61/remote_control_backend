import {
  Injectable,
  InternalServerErrorException,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { CreateUserDto } from './dto/create_user.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { User } from './entities/user.entity';
import { hashPassword, verifyPassword } from './password';
import { LoginUserDto } from './dto/login_user.dto';
import { JWTPayloadInterface } from './interfaces/jwt-payload.interface';
import { JwtService } from '@nestjs/jwt';
import { UserEmailTakenException } from './user-email-taken.exception';
import {
  AdministeredUserResponse,
  toAdministeredUser,
} from './users/administered-user';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  /// Inyectado el repositorio de la tabla de usuarios
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    private readonly jwtService: JwtService,
  ) {}

  /**
   * Alta administrativa. No devuelve ningun token: quien llama es el
   * administrador, y recibiria una credencial ajena. La cuenta nueva obtiene el
   * suyo en `POST /auth/login`, con su contrasena.
   */
  async createUser(
    createUserDto: CreateUserDto,
  ): Promise<AdministeredUserResponse> {
    try {
      const { password, roles, ...userData } = createUserDto;
      const user = this.userRepository.create({
        ...userData,
        password: hashPassword(password),
        // Sin roles explicitos se respeta el default de la columna (`user`),
        // que no habilita ningun endpoint de tecnico ni de administracion.
        ...(roles ? { roles: [...new Set(roles)] } : {}),
      });

      await this.userRepository.save(user);

      return toAdministeredUser(user);
    } catch (error) {
      this.handleDBError(error as { code?: string });
    }
  }

  async loginUser(loginUserDto: LoginUserDto) {
    const { email, password } = loginUserDto;

    // Solo cuentas no eliminadas: una eliminada puede compartir el email con
    // una nueva (el indice unico solo cubre las no eliminadas).
    const user = await this.userRepository.findOne({
      where: { email, deletedAt: IsNull() },
      select: {
        id: true,
        email: true,
        password: true,
        fullName: true,
        roles: true,
        isActive: true,
        tokenVersion: true,
      },
    });

    const matches = await verifyPassword(password, user?.password);

    if (!user || !matches)
      throw new UnauthorizedException('Credentials are not valid');

    if (!user.isActive)
      throw new UnauthorizedException('User is inactive, talk with an admin');

    return {
      ...this.toPublicUser(user),
      token: this.signFor(user),
    };
  }

  checkAuthStatus(user: User) {
    return {
      ...this.toPublicUser(user),
      token: this.signFor(user),
    };
  }

  /**
   * Comprobaciones que hay detrás de un JWT de usuario ya verificado.
   *
   * Es la única fuente de verdad de "este token identifica a un usuario válido":
   * la usan tanto la estrategia de Passport (HTTP) como la autenticación del
   * socket del técnico, así que las reglas no se duplican entre transportes.
   *
   * La generación del token tiene que ser la vigente de la cuenta: cada cambio
   * de `isActive` hecho por `PATCH /auth/users/:id` la incrementa, así que un
   * token anterior a una desactivación no revive al reactivar la cuenta.
   */
  async validateJwtPayload(payload: JWTPayloadInterface): Promise<User> {
    const { id } = payload;
    const user = await this.userRepository.findOneBy({ id });

    if (!user) throw new UnauthorizedException('Token not valid');

    if (!user.isActive)
      throw new UnauthorizedException('User is inactive, talk with an admin ');

    // Sin el campo, generacion 0: la de toda cuenta cuyo `isActive` nunca
    // cambio por la API (y la de los tokens firmados antes de que existiera).
    if ((payload.tokenVersion ?? 0) !== (user.tokenVersion ?? 0))
      throw new UnauthorizedException('Token not valid');

    return user;
  }

  /**
   * Autentica un JWT de usuario recibido fuera de Passport, como el del
   * handshake de Socket.IO.
   *
   * Verifica firma y vencimiento y después revalida el estado actual del
   * usuario: el mismo camino que sigue la estrategia HTTP.
   */
  async authenticateToken(token: string): Promise<User> {
    let payload: JWTPayloadInterface;

    try {
      payload = await this.jwtService.verifyAsync<JWTPayloadInterface>(token);
    } catch {
      throw new UnauthorizedException('Token not valid');
    }

    return this.validateJwtPayload(payload);
  }

  /** User JWT de la cuenta, con su generación vigente. */
  private signFor(user: Pick<User, 'id' | 'tokenVersion'>): string {
    const payload: JWTPayloadInterface = {
      id: user.id,
      tokenVersion: user.tokenVersion ?? 0,
    };

    return this.jwtService.sign(payload);
  }

  /**
   * Representación del propio usuario en `POST /auth/login` y
   * `GET /auth/check-status`: sin el hash de la contraseña, la generación de
   * sus tokens ni `deletedAt` (quien llega aquí nunca está eliminado, y la
   * columna no es parte de este contrato).
   */
  private toPublicUser(user: User) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { password, tokenVersion, deletedAt, ...publicUser } = user;

    return publicUser;
  }

  private handleDBError(error: { code?: string }): never {
    // `email` es la unica restriccion de unicidad de la tabla.
    if (error.code === '23505') throw new UserEmailTakenException();

    this.logger.error(error);

    throw new InternalServerErrorException('Please check server logs');
  }
}
