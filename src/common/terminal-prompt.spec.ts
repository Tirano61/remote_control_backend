import { PassThrough } from 'stream';
import {
  createTerminalPrompt,
  PromptCancelledError,
  TerminalPrompt,
} from './terminal-prompt';

/**
 * Lo que se teclea llega como en un terminal en modo raw: caracteres sueltos,
 * `\r` para Intro, `\x7f` o `\b` para el retroceso, secuencias de escape para las
 * flechas. Lo que importa: la contrasena no se escribe en la salida, y lo
 * devuelto es lo que el usuario cree haber escrito.
 */
describe('createTerminalPrompt', () => {
  let input: PassThrough;
  let output: PassThrough;
  let shown: string;
  let prompt: TerminalPrompt;

  /** Teclea despues de que la pregunta este esperando. */
  const type = async (keys: string) => {
    await new Promise((resolve) => setImmediate(resolve));
    input.write(keys);
  };

  beforeEach(() => {
    input = new PassThrough();
    output = new PassThrough();
    shown = '';
    output.on('data', (chunk: Buffer) => (shown += chunk.toString()));
    prompt = createTerminalPrompt(input, output);
  });

  it('una contrasena no aparece en la salida, ni siquiera en parte', async () => {
    const answer = prompt.askSecret('Password: ');

    await type('Secret-Value-1234\r');

    await expect(answer).resolves.toBe('Secret-Value-1234');
    expect(shown).toBe('Password: \n');
  });

  it('el retroceso borra, igual con DEL (\\x7f) que con BS (\\b, el de Windows)', async () => {
    const first = prompt.askSecret('P: ');
    await type('Abx\x7fc\r');
    await expect(first).resolves.toBe('Abc');

    const second = prompt.askSecret('P: ');
    await type('Abx\bc\r');
    await expect(second).resolves.toBe('Abc');
  });

  it('las flechas mueven el cursor y no acaban dentro de la contrasena', async () => {
    const answer = prompt.askSecret('P: ');

    // "Ac", flecha izquierda, "b": queda "Abc". Flecha arriba: sin historial.
    await type('Ac\x1b[Db\x1b[A\r');

    await expect(answer).resolves.toBe('Abc');
  });

  it('lo pegado de un gestor de contrasenas, con su salto de linea final', async () => {
    const answer = prompt.askSecret('P: ');

    await type('Pasted-From-Manager-99\n');

    await expect(answer).resolves.toBe('Pasted-From-Manager-99');
    expect(shown).not.toContain('Pasted');
  });

  it('Ctrl+C cancela, sin devolver lo escrito', async () => {
    const answer = prompt.askSecret('P: ');

    await type('Half-Typed\x03');

    await expect(answer).rejects.toBeInstanceOf(PromptCancelledError);
    expect(shown).not.toContain('Half');
  });

  it('si la entrada se cierra antes de Intro, se cancela', async () => {
    const answer = prompt.askSecret('P: ');

    await type('Half-Typed');
    input.end();

    await expect(answer).rejects.toBeInstanceOf(PromptCancelledError);
  });

  it('una pregunta normal si muestra lo que se escribe', async () => {
    const answer = prompt.ask('Email: ');

    await type('admin@example.net\r');

    await expect(answer).resolves.toBe('admin@example.net');
    expect(shown).toContain('Email: ');
    expect(shown).toContain('admin@example.net');
  });

  it('varias preguntas seguidas sobre la misma entrada, sin mezclarse', async () => {
    const email = prompt.ask('Email: ');
    await type('a@example.net\r');
    await expect(email).resolves.toBe('a@example.net');

    const password = prompt.askSecret('Password: ');
    await type('First-Secret-12\r');
    await expect(password).resolves.toBe('First-Secret-12');

    const repeated = prompt.askSecret('Again: ');
    await type('First-Secret-12\r');
    await expect(repeated).resolves.toBe('First-Secret-12');

    expect(shown).not.toContain('First-Secret');
  });
});
