/** Un elemento de `iceServers`, con la forma de `RTCIceServer`. */
export class IceServerDto {
  urls: string[];

  /** Solo en los servidores TURN. */
  username?: string;

  /** Solo en los servidores TURN. Temporal y de un unico participante. */
  credential?: string;
}

/**
 * Configuracion ICE de un participante.
 *
 * `iceServers` e `iceTransportPolicy` tienen los nombres y tipos de
 * `RTCConfiguration`: se pasan tal cual a `RTCPeerConnection` en el navegador y
 * a `createPeerConnection` de `flutter_webrtc`.
 */
export class IceConfigResponseDto {
  /** Vacio cuando no hay ningun servidor configurado. */
  iceServers: IceServerDto[];

  /** Siempre `all`: primero las rutas directas, el relay como alternativa. */
  iceTransportPolicy: 'all';

  /**
   * Vencimiento de la credencial TURN, en hora del servidor. `null` si la
   * respuesta no lleva credencial: entonces nada de lo que contiene vence.
   */
  expiresAt: Date | null;

  /**
   * La misma vigencia en segundos desde la emision, para el cliente que no puede
   * fiarse de su reloj. `null` en los mismos casos que `expiresAt`.
   */
  ttlSeconds: number | null;
}
