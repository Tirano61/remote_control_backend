import { validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { CreateUserDto } from './create_user.dto';
import { LoginUserDto } from './login_user.dto';
import { PASSWORD_MAX_LENGTH, PASSWORD_PATTERN } from './password.rules';

/** El patron que habia antes de acotarlo. */
const ORIGINAL = /(?:(?=.*\d)|(?=.*\W+))(?![.\n])(?=.*[A-Z])(?=.*[a-z]).*$/;

describe('PASSWORD_PATTERN', () => {
  it('hasta 50 caracteres acepta exactamente lo mismo que el patron original', () => {
    const alphabet = ['a', 'Z', '7', '.', '\n', ' ', 'ñ', '-', '\r'];
    let accepted = 0;

    // Combinaciones sistematicas, no aleatorias: un fallo se puede repetir.
    for (let seed = 0; seed < 20_000; seed++) {
      let value = '';
      for (let n = seed; n > 0; n = Math.floor(n / alphabet.length))
        value += alphabet[n % alphabet.length];

      expect([value, PASSWORD_PATTERN.test(value)]).toEqual([
        value,
        ORIGINAL.test(value),
      ]);
      if (PASSWORD_PATTERN.test(value)) accepted++;
    }

    expect(accepted).toBeGreaterThan(100);
    expect(PASSWORD_PATTERN.test('Aa1'.padEnd(PASSWORD_MAX_LENGTH, 'x'))).toBe(
      true,
    );
  });

  it.each([LoginUserDto, CreateUserDto])(
    'una contrasena de 90 KB se rechaza sin parar el proceso (%p)',
    (dto) => {
      const started = process.hrtime.bigint();
      const errors = validateSync(
        plainToInstance(dto, {
          email: 'a@b.com',
          password: 'a'.repeat(90_000),
        }),
      );
      const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

      expect(errors.map(({ property }) => property)).toContain('password');
      // Con el patron original, 90 KB tardaban unos 7 s.
      expect(elapsedMs).toBeLessThan(500);
    },
  );
});
