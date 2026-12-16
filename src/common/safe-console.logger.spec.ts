import { QueryFailedError } from 'typeorm';
import { SafeConsoleLogger } from './safe-console.logger';

describe('SafeConsoleLogger', () => {
  const HASH = '$2b$10$abcdefghijklmnopqrstuv';
  const EMAIL = 'ana@acme.com';

  const printed = (log: (logger: SafeConsoleLogger) => void): string => {
    const lines: string[] = [];
    const write = (chunk: unknown) => {
      lines.push(String(chunk));
      return true;
    };
    const spies = [
      jest.spyOn(process.stdout, 'write').mockImplementation(write),
      jest.spyOn(process.stderr, 'write').mockImplementation(write),
    ];

    try {
      log(new SafeConsoleLogger('Test', { colors: false }));
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }

    return lines.join('');
  };

  const failedInsert = () =>
    new QueryFailedError(
      'INSERT INTO users(email, password) VALUES ($1, $2)',
      [EMAIL, HASH],
      Object.assign(new Error('null value in column "fullName"'), {
        code: '23502',
        table: 'users',
        detail: `Failing row contains (${EMAIL}, ${HASH}, null)`,
      }),
    );

  it('un error de PostgreSQL se registra sin los datos de la consulta', () => {
    const output = printed((logger) => logger.error(failedInsert()));

    expect(output).not.toContain(HASH);
    expect(output).not.toContain(EMAIL);
    expect(output).toContain('23502');
    expect(output).toContain('table: users');
    expect(output).toContain('null value in column "fullName"');
    // La traza, para saber de donde viene.
    expect(output).toContain('safe-console.logger.spec');
  });

  it('el resto de mensajes sale como siempre', () => {
    const output = printed((logger) => {
      logger.error('un texto', 'una traza');
      logger.error(new TypeError('otro error'));
    });

    expect(output).toContain('un texto');
    expect(output).toContain('una traza');
    expect(output).toContain('TypeError: otro error');
  });
});
