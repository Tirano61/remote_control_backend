import { TokenBucketLimit } from '../common/token-bucket-rate-limiter';

/**
 * Mensajes de signaling (`remote-session:join` y `webrtc:*`) por identidad: 300
 * seguidos y, despues, 20 por segundo.
 *
 * Cada uno hace tres consultas, y sin limite una sola tablet podia ocupar todo el
 * pool de PostgreSQL. Es una red de seguridad, no un regulador: una negociacion
 * son unas decenas de mensajes por extremo (un candidato ICE por interfaz,
 * protocolo y servidor), asi que caben varias seguidas sin acercarse.
 *
 * Por identidad y no por socket: reconectar no devuelve las fichas.
 */
export const SIGNALING_RATE_LIMIT: TokenBucketLimit = {
  capacity: 300,
  refillIntervalMs: 50,
};
