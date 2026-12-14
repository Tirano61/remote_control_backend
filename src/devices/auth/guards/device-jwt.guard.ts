import { ExecutionContext, Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { AuthenticatedDevice } from '../device-auth.service';
import { DEVICE_JWT_STRATEGY } from '../strategies/device-jwt.strategy';

/** Propiedad de la request donde queda el dispositivo autenticado. */
export const DEVICE_REQUEST_PROPERTY = 'device';

/**
 * Propiedad de la request donde queda el id de la credencial con la que se
 * autentico el Device JWT. La lee `@GetDeviceCredentialId()`.
 */
export const DEVICE_CREDENTIAL_REQUEST_PROPERTY = 'deviceCredentialId';

/**
 * Guard de la estrategia `device-jwt`.
 *
 * Deja el dispositivo autenticado en `request.device` en vez de
 * `request.user`: mezclar ambos en la misma propiedad invitaria a tratar un
 * dispositivo como si fuera un tecnico.
 *
 * La estrategia devuelve el dispositivo junto con la credencial concreta del
 * token (lo mismo que obtiene el handshake de Socket.IO). Aqui se separan:
 * `request.device` sigue siendo el `Device` de siempre y la credencial queda en
 * {@link DEVICE_CREDENTIAL_REQUEST_PROPERTY}, para los flujos que necesitan
 * revalidarla al escribir.
 */
@Injectable()
export class DeviceJwtGuard extends AuthGuard(DEVICE_JWT_STRATEGY) {
  getAuthenticateOptions() {
    return { property: DEVICE_REQUEST_PROPERTY };
  }

  handleRequest<TUser = unknown>(
    err: unknown,
    user: unknown,
    info: unknown,
    context: ExecutionContext,
    status?: unknown,
  ): TUser {
    // Sin dispositivo, o con error, lanza el 401 (o el error) de siempre.
    const { device, credentialId } = super.handleRequest<AuthenticatedDevice>(
      err,
      user,
      info,
      context,
      status,
    );

    context.switchToHttp().getRequest<Record<string, unknown>>()[
      DEVICE_CREDENTIAL_REQUEST_PROPERTY
    ] = credentialId;

    return device as TUser;
  }
}
