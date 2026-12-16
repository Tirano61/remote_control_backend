import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';

/**
 * Coste bcrypt de la aplicacion: el mismo que ya usaba `AuthService` al crear
 * usuarios.
 */
const PASSWORD_SALT_ROUNDS = 10;

/**
 * Unico punto donde se hashea una contrasena de usuario.
 *
 * Existe para que el alta por API (`POST /auth/register`) y el alta por consola
 * del primer administrador (`npm run bootstrap:admin`) produzcan exactamente el
 * mismo formato de hash. Con dos algoritmos o dos costes distintos, un usuario
 * creado por un camino podria no poder autenticarse por el otro.
 */
export const hashPassword = (plainPassword: string): string =>
  bcrypt.hashSync(plainPassword, PASSWORD_SALT_ROUNDS);

/** Hash que no corresponde a ninguna contrasena. Se calcula una sola vez. */
let decoyHash: Promise<string> | undefined;

/**
 * Comprueba una contrasena contra el hash de la cuenta, o contra uno de
 * descarte si no hay cuenta: entonces siempre es `false`, pero tarda lo mismo.
 * Sin eso, el tiempo del login dice que emails existen (40 ms frente a 1).
 *
 * Asincrono: `compareSync` paraba el proceso entero durante cada intento.
 */
export const verifyPassword = async (
  plainPassword: string,
  hash: string | undefined,
): Promise<boolean> => {
  decoyHash ??= bcrypt.hash(randomUUID(), PASSWORD_SALT_ROUNDS);

  const matches = await bcrypt.compare(
    plainPassword,
    hash ?? (await decoyHash),
  );

  return hash !== undefined && matches;
};
