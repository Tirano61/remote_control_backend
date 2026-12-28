import {
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { randomInt } from 'crypto';
import * as bcrypt from 'bcrypt';
import { DeviceNotFoundException } from './device-administration.errors';
import { deviceNameForTablet } from './device-name-for-tablet';
import { ActivateDeviceDto } from './dto/activate-device.dto';
import { DevicesService } from './devices.service';
import { Device } from './entities/device.entity';
import { DeviceEnrollment } from './entities/device-enrollment.entity';
import { revokePendingEnrollments } from './pending-enrollments';
import { DeviceCredentialsService } from './auth/device-credentials.service';
import { RemoteSession } from '../remote-sessions/entities/remote-session.entity';
import { RemoteSessionsService } from '../remote-sessions/remote-sessions.service';
import {
  IdentityRevocationService,
  RevocableIdentityKind,
} from '../revocation/identity-revocation.service';

/** Respuesta del endpoint administrativo: el codigo viaja una unica vez. */
export interface EnrollmentCodeResponse {
  deviceId: string;
  publicId: string;
  enrollmentCode: string;
  expiresAt: Date;
}

/**
 * Respuesta de la tablet al activarse.
 *
 * `deviceSecret` viaja aqui y solo aqui: es la unica vez que el backend puede
 * entregarlo. Si se pierde, hay que volver a enrolar el dispositivo.
 */
export interface DeviceActivationResponse {
  activated: true;
  deviceId: string;
  publicId: string;
  /** Nunca `null` ni vacio: ver `deviceNameForTablet`. */
  name: string;
  /** El que ya tenia: el alias sobrevive al re-enrolamiento. */
  alias: string | null;
  deviceSecret: string;
}

/** Campos tecnicos que la tablet puede refrescar al activarse. */
type DeviceTechnicalInfo = Partial<
  Pick<Device, 'manufacturer' | 'model' | 'androidVersion' | 'appVersion'>
>;

@Injectable()
export class DeviceEnrollmentService {
  /** Vigencia por defecto del codigo de activacion. */
  private static readonly CODE_TTL_MINUTES = 30;

  private static readonly BCRYPT_ROUNDS = 10;

  /** Intentos fallidos tolerados antes de invalidar el codigo. */
  private static readonly MAX_FAILED_ATTEMPTS = 5;

  /**
   * Hash de descarte. Se compara contra el cuando no hay enrolamiento
   * pendiente, para que el tiempo de respuesta no delate si el `publicId`
   * existe o si el dispositivo esta activo.
   *
   * Se calcula una sola vez, la primera vez que hace falta: con bcrypt
   * asincrono ya no puede resolverse al cargar la clase.
   */
  private decoyHash: Promise<string> | null = null;

  constructor(
    private readonly dataSource: DataSource,
    private readonly devicesService: DevicesService,
    private readonly deviceCredentialsService: DeviceCredentialsService,
    private readonly remoteSessionsService: RemoteSessionsService,
    private readonly identityRevocationService: IdentityRevocationService,
  ) {}

  /**
   * Genera un nuevo codigo de activacion para un dispositivo existente.
   *
   * Invalida los codigos pendientes anteriores: solo el ultimo codigo
   * entregado puede usarse. El codigo en texto plano se devuelve una sola vez y
   * nunca se persiste ni se registra en logs.
   *
   * La decision se toma con la fila del dispositivo bloqueada, con el mismo lock
   * que la desactivacion y la activacion. Sin el, una generacion que hubiera
   * leido el dispositivo habilitado guardaria su codigo DESPUES de que la
   * desactivacion invalidara los pendientes, y ese codigo serviria al
   * rehabilitarlo. Tambien ordena dos generaciones simultaneas: la segunda
   * invalida el codigo de la primera.
   */
  async createEnrollmentCode(
    deviceId: string,
  ): Promise<EnrollmentCodeResponse> {
    // Solo para no calcular un hash en vano; la que decide es la de abajo.
    this.assertEnrollable(await this.devicesService.findEntity(deviceId));

    const code = this.generateCode();

    // Fuera de la transaccion: bcrypt tarda y no hay que retener la conexion.
    const codeHash = await bcrypt.hash(
      code,
      DeviceEnrollmentService.BCRYPT_ROUNDS,
    );

    return this.dataSource.transaction(async (manager) => {
      const device = await manager.findOne(Device, {
        where: { id: deviceId },
        lock: { mode: 'for_no_key_update' },
      });

      // Una eliminacion confirmada mientras se calculaba el hash: el codigo no
      // llega a guardarse.
      if (!device || device.deletedAt) throw new DeviceNotFoundException();

      this.assertEnrollable(device);

      // Con el lock ya obtenido: la vigencia no se gasta esperandolo.
      const now = new Date();
      const expiresAt = new Date(
        now.getTime() + DeviceEnrollmentService.CODE_TTL_MINUTES * 60_000,
      );

      await revokePendingEnrollments(manager, device.id, now);

      const enrollment = manager.create(DeviceEnrollment, {
        deviceId: device.id,
        codeHash,
        expiresAt,
        usedAt: null,
        revokedAt: null,
      });

      await manager.save(DeviceEnrollment, enrollment);

      return {
        deviceId: device.id,
        publicId: device.publicId,
        enrollmentCode: code,
        expiresAt,
      };
    });
  }

  /**
   * Consume un codigo de activacion enviado por la tablet.
   *
   * Cualquier motivo de rechazo (publicId inexistente, dispositivo inactivo,
   * codigo incorrecto, vencido o ya usado) devuelve el mismo error generico
   * para no dar informacion util a quien pruebe codigos al azar.
   *
   * Una activacion correcta es un RE-ENROLAMIENTO si el dispositivo ya tenia
   * credencial, y entonces es tambien una revocacion: la credencial anterior y
   * todo lo que se autorizo con ella dejan de valer. Por eso, en la MISMA
   * transaccion que revoca la credencial, se cierran con `endedBy: SYSTEM` sus
   * sesiones vivas: el consentimiento se dio desde la instalacion anterior. Tras
   * el commit se avisa del cierre y se levanta la barrera de revocacion, que
   * cierra los sockets de la credencial anterior e invalida sus handshakes y
   * mensajes de signaling en vuelo. Las credenciales de otros dispositivos no se
   * tocan.
   */
  async activate(
    activateDeviceDto: ActivateDeviceDto,
  ): Promise<DeviceActivationResponse> {
    let closed: RemoteSession[] = [];

    // La transaccion devuelve `null` en lugar de lanzar, para que el conteo de
    // intentos fallidos se confirme en vez de perderse en el rollback.
    const activation = await this.dataSource.transaction(async (manager) => {
      const result = await this.runActivation(manager, activateDeviceDto);

      if (result)
        closed = await this.remoteSessionsService.closeLiveSessionsWithin(
          manager,
          { deviceId: result.deviceId },
          new Date(),
        );

      return result;
    });

    if (!activation) throw new UnauthorizedException('Invalid activation');

    // La transaccion ya esta confirmada: la credencial anterior quedo revocada,
    // asi que los sockets autenticados con ella dejan de estar autorizados y se
    // cierran (lo hace la presencia al levantarse la barrera). La tablet volvera
    // a conectarse con su credencial nueva.
    this.remoteSessionsService.announceSystemClosures(closed);
    this.identityRevocationService.revoke(
      RevocableIdentityKind.DEVICE,
      activation.deviceId,
    );

    return activation;
  }

  private async runActivation(
    manager: EntityManager,
    activateDeviceDto: ActivateDeviceDto,
  ): Promise<DeviceActivationResponse | null> {
    const { publicId, code } = activateDeviceDto;
    const now = new Date();

    // Bloqueada con el mismo lock que la desactivacion: una activacion y una
    // desactivacion del mismo dispositivo no se cruzan, y `POST /remote-sessions`
    // (FOR SHARE) espera a que termine la rotacion de credencial.
    const device = await manager.findOne(Device, {
      where: { publicId },
      lock: { mode: 'for_no_key_update' },
    });

    // El publicId es un identificador, no una credencial: conocerlo no alcanza.
    // Un dispositivo eliminado esta inactivo (lo garantiza un CHECK) y ademas
    // sin codigos pendientes; se nombra igual para que la regla sea explicita.
    if (!device || device.deletedAt || !device.isActive) {
      await this.burnVerificationTime(code);
      return null;
    }

    const pending = await this.findPendingEnrollments(manager, device.id, now);

    if (pending.length === 0) {
      await this.burnVerificationTime(code);
      return null;
    }

    let enrollment: DeviceEnrollment | undefined;

    for (const candidate of pending) {
      if (await bcrypt.compare(code, candidate.codeHash)) {
        enrollment = candidate;
        break;
      }
    }

    if (!enrollment) {
      await this.registerFailedAttempts(manager, pending, now);
      return null;
    }

    // Segunda barrera ante concurrencia: solo la primera solicitud que marque
    // el codigo como usado puede continuar.
    const consumed = await manager
      .createQueryBuilder()
      .update(DeviceEnrollment)
      .set({ usedAt: now })
      .where('id = :id', { id: enrollment.id })
      .andWhere('"usedAt" IS NULL')
      .execute();

    if (consumed.affected !== 1) return null;

    const technicalInfo = this.buildTechnicalInfo(activateDeviceDto);

    if (Object.keys(technicalInfo).length > 0)
      await manager.update(Device, { id: device.id }, technicalInfo);

    // Misma transaccion que consume el codigo: la credencial anterior queda
    // revocada y la nueva emitida, o no ocurre ninguna de las dos cosas.
    const { deviceSecret } =
      await this.deviceCredentialsService.issueCredential(
        manager,
        device.id,
        now,
      );

    return {
      activated: true,
      deviceId: device.id,
      publicId: device.publicId,
      name: deviceNameForTablet(device),
      alias: device.alias,
      deviceSecret,
    };
  }

  /**
   * Enrolamientos todavia utilizables de un dispositivo.
   *
   * El bloqueo `FOR UPDATE` serializa las activaciones concurrentes del mismo
   * dispositivo: la segunda solicitud espera y vuelve a evaluar el filtro, por
   * lo que ya no encuentra el codigo como pendiente.
   */
  private findPendingEnrollments(
    manager: EntityManager,
    deviceId: string,
    now: Date,
  ): Promise<DeviceEnrollment[]> {
    return manager
      .createQueryBuilder(DeviceEnrollment, 'enrollment')
      .setLock('pessimistic_write')
      .addSelect('enrollment.codeHash')
      .where('enrollment.deviceId = :deviceId', { deviceId })
      .andWhere('enrollment.usedAt IS NULL')
      .andWhere('enrollment.revokedAt IS NULL')
      .andWhere('enrollment.expiresAt > :now', { now })
      .orderBy('enrollment.createdAt', 'DESC')
      .getMany();
  }

  /**
   * Limita los intentos por codigo: al agotarlos el codigo se invalida y hay que
   * generar uno nuevo. El limite por direccion de origen es aparte
   * (`ENROLLMENT_RATE_LIMIT`).
   */
  private async registerFailedAttempts(
    manager: EntityManager,
    pending: DeviceEnrollment[],
    now: Date,
  ): Promise<void> {
    for (const enrollment of pending) {
      const failedAttempts = enrollment.failedAttempts + 1;
      const exhausted =
        failedAttempts >= DeviceEnrollmentService.MAX_FAILED_ATTEMPTS;

      await manager.update(
        DeviceEnrollment,
        { id: enrollment.id },
        exhausted ? { failedAttempts, revokedAt: now } : { failedAttempts },
      );
    }
  }

  /** Un dispositivo deshabilitado no se enrola. */
  private assertEnrollable(device: Device): void {
    if (!device.isActive)
      throw new BadRequestException(
        `Device with id ${device.id} is not active and cannot be enrolled`,
      );
  }

  private buildTechnicalInfo(
    activateDeviceDto: ActivateDeviceDto,
  ): DeviceTechnicalInfo {
    const { manufacturer, model, androidVersion, appVersion } =
      activateDeviceDto;
    const technicalInfo: DeviceTechnicalInfo = {};

    if (manufacturer !== undefined) technicalInfo.manufacturer = manufacturer;
    if (model !== undefined) technicalInfo.model = model;
    if (androidVersion !== undefined)
      technicalInfo.androidVersion = androidVersion;
    if (appVersion !== undefined) technicalInfo.appVersion = appVersion;

    return technicalInfo;
  }

  /** Codigo numerico de 6 digitos generado con el CSPRNG del sistema. */
  private generateCode(): string {
    return randomInt(0, 1_000_000).toString().padStart(6, '0');
  }

  /** Iguala el costo de la respuesta cuando no hay nada que verificar. */
  private async burnVerificationTime(code: string): Promise<void> {
    this.decoyHash ??= bcrypt.hash(
      '000000',
      DeviceEnrollmentService.BCRYPT_ROUNDS,
    );

    await bcrypt.compare(code, await this.decoyHash);
  }
}
