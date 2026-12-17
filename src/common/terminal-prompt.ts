import { createInterface } from 'readline';
import { Writable } from 'stream';

/**
 * Preguntas en un terminal, para los comandos de consola.
 *
 * Existe para que una contrasena no tenga que pasar por un argumento, una
 * variable de entorno o un fichero: en los tres casos queda escrita en algun
 * sitio (el historial de PowerShell, la lista de procesos, el disco). Escrita
 * aqui no queda en ninguno.
 */
export interface TerminalPrompt {
  /** Lo que se escribe se ve. */
  ask(question: string): Promise<string>;
  /** Lo que se escribe NO se ve, ni se guarda en ningun historial. */
  askSecret(question: string): Promise<string>;
}

/** Ctrl+C, o la entrada se cerro (Ctrl+D, Ctrl+Z) antes de responder. */
export class PromptCancelledError extends Error {
  constructor() {
    super('Cancelled at the prompt.');
    this.name = 'PromptCancelledError';
  }
}

/** Una salida que lo descarta todo: el eco de lo que se teclea. */
const discard = (): Writable =>
  new Writable({
    write: (_chunk, _encoding, done) => done(),
  });

/**
 * Una pregunta con su propio `readline` en modo terminal: el editor de linea
 * de Node interpreta el retroceso, las flechas y lo pegado, y lo que devuelve
 * es lo que se ve (o se veria) escrito. Para la contrasena, el eco va a una
 * salida que no muestra nada; la pregunta si se escribe en la real.
 */
const question = (
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  text: string,
  hidden: boolean,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = createInterface({
      input,
      output: hidden ? discard() : output,
      terminal: true,
      // Ni la contrasena ni nada en la memoria de la flecha arriba.
      historySize: 0,
    });
    let answered = false;

    reader.on('SIGINT', () => reader.close());
    reader.on('close', () => {
      if (answered) return;

      output.write('\n');
      reject(new PromptCancelledError());
    });

    if (hidden) output.write(text);

    reader.question(hidden ? '' : text, (answer) => {
      answered = true;
      reader.close();

      // Con el eco descartado, el salto de linea de Intro tampoco se vio.
      if (hidden) output.write('\n');

      resolve(answer);
    });
  });

export const createTerminalPrompt = (
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): TerminalPrompt => ({
  ask: (text) => question(input, output, text, false),
  askSecret: (text) => question(input, output, text, true),
});
