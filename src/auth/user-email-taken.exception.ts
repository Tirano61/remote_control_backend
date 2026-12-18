import { BadRequestException, HttpStatus } from '@nestjs/common';

/** Codigo de `POST /auth/register` cuando el email ya tiene una cuenta. */
export const USER_EMAIL_TAKEN = 'USER_EMAIL_TAKEN';

/**
 * Sigue siendo el `400` de siempre, ahora distinguible de un dato invalido: el
 * cliente decide por `code`, nunca por el texto.
 */
export class UserEmailTakenException extends BadRequestException {
  constructor() {
    super({
      statusCode: HttpStatus.BAD_REQUEST,
      code: USER_EMAIL_TAKEN,
      message: 'There is already an account with that email',
      error: 'Bad Request',
    });
  }
}
