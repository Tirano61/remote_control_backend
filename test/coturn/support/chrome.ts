import { ChildProcess, spawn } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * Chrome sin ventana, con perfil propio y de usar y tirar, para que los peers
 * sean WebRTC de verdad. Se maneja por el protocolo de DevTools, que Node ya sabe
 * hablar (`WebSocket` global): ninguna dependencia nueva.
 */
const CANDIDATES = [
  process.env.COTURN_LAB_CHROME?.trim(),
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

export const findChrome = (): string | null =>
  CANDIDATES.find((path) => path && existsSync(path)) ?? null;

interface DevToolsReply {
  id?: number;
  result?: {
    result?: { value?: unknown };
    exceptionDetails?: { exception?: { description?: string } };
  };
}

export class ChromePeers {
  private nextId = 0;
  private readonly replies = new Map<number, (reply: DevToolsReply) => void>();

  private constructor(
    private readonly process: ChildProcess,
    private readonly profile: string,
    private readonly page: Server,
    private readonly socket: WebSocket,
  ) {
    socket.addEventListener('message', ({ data }) => {
      const reply = JSON.parse(String(data)) as DevToolsReply;
      if (reply.id !== undefined) this.replies.get(reply.id)?.(reply);
    });
  }

  static async launch(
    executable: string,
    {
      resolve,
      trustAnyCertificate,
    }: { resolve: Record<string, string>; trustAnyCertificate: boolean },
  ): Promise<ChromePeers> {
    const html = readFileSync(join(__dirname, 'peers.html'));
    const page = createServer((_, response) =>
      response.writeHead(200, { 'content-type': 'text/html' }).end(html),
    );
    await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`;
    const profile = await mkdtemp(join(tmpdir(), 'rc-coturn-chrome-'));
    const child = spawn(
      executable,
      [
        '--headless=new',
        `--user-data-dir=${profile}`,
        '--remote-debugging-port=0',
        '--no-first-run',
        '--disable-background-networking',
        '--autoplay-policy=no-user-gesture-required',
        `--host-resolver-rules=${Object.entries(resolve)
          .map(([name, address]) => `MAP ${name} ${address}`)
          .join(',')}`,
        ...(trustAnyCertificate ? ['--ignore-certificate-errors'] : []),
        url,
      ],
      { stdio: 'ignore' },
    );

    const target = await ChromePeers.findPage(profile, url);
    const socket = new WebSocket(target);
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true });
      socket.addEventListener('error', fail, { once: true });
    });

    const peers = new ChromePeers(child, profile, page, socket);
    // DevTools responde antes de que la pagina haya ejecutado su script.
    while (!(await peers.call<boolean>('isReady').catch(() => false)))
      await new Promise((done) => setTimeout(done, 50));

    return peers;
  }

  private static async findPage(profile: string, url: string): Promise<string> {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const port = (
          await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
        ).split('\n')[0];
        const targets = (await (
          await fetch(`http://127.0.0.1:${port}/json`)
        ).json()) as Array<{ url: string; webSocketDebuggerUrl: string }>;
        const target = targets.find((candidate) => candidate.url === url);
        if (target) return target.webSocketDebuggerUrl;
      } catch {
        // Chrome todavia esta arrancando.
      }
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error('Chrome no abrio la pagina de los peers');
  }

  /** Llama a una funcion de `peers.html` y espera su resultado. */
  async call<T>(name: string, ...args: unknown[]): Promise<T> {
    const id = ++this.nextId;
    const reply = await new Promise<DevToolsReply>((done) => {
      this.replies.set(id, done);
      this.socket.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: {
            expression: `${name}(...${JSON.stringify(args)})`,
            awaitPromise: true,
            returnByValue: true,
          },
        }),
      );
    });
    this.replies.delete(id);

    const failure = reply.result?.exceptionDetails;
    if (failure)
      throw new Error(
        `${name}: ${failure.exception?.description ?? 'fallo en la pagina'}`,
      );

    return reply.result?.result?.value as T;
  }

  async stop(): Promise<void> {
    this.socket.close();
    this.page.close();
    const exited = new Promise((done) => this.process.once('exit', done));
    this.process.kill();
    await exited;
    await rm(this.profile, { recursive: true, force: true, maxRetries: 20 });
  }
}
