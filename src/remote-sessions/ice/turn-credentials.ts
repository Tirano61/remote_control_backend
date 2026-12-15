import { createHmac } from 'crypto';

/** Extremo de la sesion para el que se emite la credencial. */
export type TurnParticipant = 'technician' | 'device';

/** Credencial temporal de TURN. Solo existe en la respuesta: no se guarda. */
export interface TurnCredential {
  username: string;
  credential: string;
  expiresAt: Date;
}

/**
 * Credencial temporal de TURN, en el formato "TURN REST API" que acepta coturn
 * con `use-auth-secret`:
 *
 * ```text
 * username   = "<vencimiento, segundos Unix>:<identificador>"
 * credential = base64(HMAC-SHA1(TURN_AUTH_SECRET, username))
 * ```
 *
 * No es un esquema propio: el formato, el separador `:` y el algoritmo los fija
 * coturn, que recalcula la firma con su copia del secreto. No hay ninguna
 * llamada a coturn ni nada que persistir.
 *
 * El identificador es `technician-<sessionId>` o `device-<sessionId>`:
 *
 * - relaciona los registros de coturn con la sesion y el extremo, sin nombre,
 *   email, `publicId` ni el id del tecnico o del dispositivo;
 * - no cambia al renovar, y coturn aplica `user-quota` a esta parte (la de
 *   despues del separador), asi que la cuota es por participante y sesion;
 * - solo usa `[a-z0-9-]`. coturn rechaza espacios, comillas y `\`, y un segundo
 *   `:` seria ambiguo.
 *
 * NO autoriza nada en este backend: conocer o fabricar un identificador no da
 * acceso a la sesion. La autorizacion es la del endpoint que la emite.
 */
export const issueTurnCredential = (
  authSecret: string,
  participant: TurnParticipant,
  remoteSessionId: string,
  ttlSeconds: number,
  now: Date,
): TurnCredential => {
  const expiresAtSeconds = Math.floor(now.getTime() / 1_000) + ttlSeconds;
  const username = `${expiresAtSeconds}:${participant}-${remoteSessionId}`;

  return {
    username,
    credential: createHmac('sha1', authSecret)
      .update(username, 'utf8')
      .digest('base64'),
    expiresAt: new Date(expiresAtSeconds * 1_000),
  };
};
