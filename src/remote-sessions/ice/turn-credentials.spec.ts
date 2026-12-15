import { createHmac } from 'crypto';
import { issueTurnCredential } from './turn-credentials';

const SECRET = 'vector-secret-0123456789-0123456789';
const SESSION = '3d1b9e64-9a0f-4c88-9d0a-6f2a5c7e8b10';
const NOW = new Date('2026-12-15T13:40:00.000Z');

describe('issueTurnCredential', () => {
  /**
   * Vectores calculados FUERA de Node, con OpenSSL:
   *
   *   printf '%s' '<username>' | openssl dgst -sha1 -hmac '<secret>' -binary | openssl base64
   */
  it.each([
    ['technician', 'Bem6JkDIklb7VHVg55zY5TCkcag='],
    ['device', 'zHs7Y+Wm53OvF5recwZhVHj+4H0='],
  ] as const)('HMAC-SHA1 de coturn para %s', (participant, credential) => {
    expect(
      issueTurnCredential(SECRET, participant, SESSION, 3_600, NOW),
    ).toEqual({
      username: `1797345600:${participant}-${SESSION}`,
      credential,
      expiresAt: new Date('2026-12-15T14:40:00.000Z'),
    });
  });

  it('el username es "<segundos>:<identificador>" y solo lleva extremo y sesion', () => {
    const { username } = issueTurnCredential(
      SECRET,
      'technician',
      SESSION,
      300,
      NOW,
    );

    // coturn rechaza espacios, comillas y `\`, y separa por el PRIMER `:`.
    expect(username).toMatch(/^\d{10}:[a-z0-9-]+$/);
    // STUN limita USERNAME a 508 bytes en coturn.
    expect(Buffer.byteLength(username)).toBeLessThan(100);
  });

  it('expiresAt es exactamente el instante del username, sin milisegundos', () => {
    const { username, expiresAt } = issueTurnCredential(
      SECRET,
      'device',
      SESSION,
      300,
      new Date(NOW.getTime() + 999),
    );

    expect(expiresAt.getTime()).toBe(Number(username.split(':')[0]) * 1_000);
    expect(expiresAt.toISOString()).toBe('2026-12-15T13:45:00.000Z');
  });

  it('renovar cambia el vencimiento y la firma, no el identificador', () => {
    const first = issueTurnCredential(SECRET, 'device', SESSION, 300, NOW);
    const renewed = issueTurnCredential(
      SECRET,
      'device',
      SESSION,
      300,
      new Date(NOW.getTime() + 60_000),
    );

    expect(renewed.username).not.toBe(first.username);
    expect(renewed.credential).not.toBe(first.credential);
    expect(renewed.username.split(':')[1]).toBe(first.username.split(':')[1]);
    expect(renewed.expiresAt.getTime() - first.expiresAt.getTime()).toBe(
      60_000,
    );
  });

  it('la firma depende del secreto', () => {
    const { username, credential } = issueTurnCredential(
      SECRET,
      'device',
      SESSION,
      300,
      NOW,
    );

    expect(credential).not.toBe(
      createHmac('sha1', `${SECRET}x`).update(username).digest('base64'),
    );
  });
});
