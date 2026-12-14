import {
  createParamDecorator,
  ExecutionContext,
  InternalServerErrorException,
} from '@nestjs/common';
import { DEVICE_CREDENTIAL_REQUEST_PROPERTY } from '../guards/device-jwt.guard';

/**
 * Id de la credencial con la que se autentico el Device JWT de la peticion.
 *
 * Lo deja `DeviceJwtGuard` junto al dispositivo. Sirve para volver a comprobar,
 * en el momento de escribir, que esa credencial sigue siendo la vigente (un
 * re-enrolamiento la revoca). No es un secreto: es el id de la fila, el mismo
 * que lleva el payload del token.
 */
export const GetDeviceCredentialId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const request = ctx.switchToHttp().getRequest<Record<string, unknown>>();
    const credentialId = request[DEVICE_CREDENTIAL_REQUEST_PROPERTY];

    if (typeof credentialId !== 'string')
      throw new InternalServerErrorException(
        'Device credential not found (request)',
      );

    return credentialId;
  },
);
