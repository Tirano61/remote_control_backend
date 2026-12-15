import {
  DEFAULT_TURN_CREDENTIAL_TTL_SECONDS,
  ICE_URLS_MAX,
  IceEnv,
  resolveIceConfig,
} from './ice.config';

/** Solo para estas pruebas. */
const SECRET = 'unit-test-turn-secret-0123456789-abcdef';

const turnEnv = (overrides: IceEnv = {}): IceEnv => ({
  TURN_ENABLED: 'true',
  ICE_TURN_URLS: 'turn:turn.example.net:3478?transport=udp',
  TURN_AUTH_SECRET: SECRET,
  ...overrides,
});

const errorOf = (env: IceEnv): string => {
  try {
    resolveIceConfig(env);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('se esperaba un error de configuracion');
};

describe('resolveIceConfig', () => {
  describe('sin TURN', () => {
    it.each<[string, IceEnv]>([
      ['sin variables', {}],
      [
        'variables vacias',
        { ICE_STUN_URLS: '', ICE_TURN_URLS: ' ', TURN_ENABLED: '' },
      ],
      ['solo comas', { ICE_STUN_URLS: ' , ,' }],
    ])('%s: configuracion vacia', (_title, env) => {
      expect(resolveIceConfig(env)).toEqual({ stunUrls: [], turn: null });
    });

    it('STUN solo: varias URLs, sin espacios ni repetidas y en su orden', () => {
      expect(
        resolveIceConfig({
          ICE_STUN_URLS:
            ' stun:b.example.net:3478, stuns:a.example.net ,stun:b.example.net:3478',
        }),
      ).toEqual({
        stunUrls: ['stun:b.example.net:3478', 'stuns:a.example.net'],
        turn: null,
      });
    });

    it('TURN_ENABLED=false: sus variables ni se exigen ni se validan ni salen', () => {
      expect(
        resolveIceConfig({
          TURN_ENABLED: 'false',
          ICE_TURN_URLS: 'esto no es una url',
          TURN_AUTH_SECRET: 'corto',
          TURN_CREDENTIAL_TTL_SECONDS: '-1',
        }),
      ).toEqual({ stunUrls: [], turn: null });
    });

    it('URLs de TURN sin TURN_ENABLED: no se habilita solo', () => {
      expect(resolveIceConfig(turnEnv({ TURN_ENABLED: undefined })).turn).toBe(
        null,
      );
    });
  });

  describe('TURN habilitado', () => {
    it('STUN + TURN con la vigencia por defecto', () => {
      expect(
        resolveIceConfig(
          turnEnv({
            ICE_STUN_URLS: 'stun:turn.example.net:3478',
            ICE_TURN_URLS:
              'turn:turn.example.net:3478?transport=udp,turns:turn.example.net:443?transport=tcp',
          }),
        ),
      ).toEqual({
        stunUrls: ['stun:turn.example.net:3478'],
        turn: {
          urls: [
            'turn:turn.example.net:3478?transport=udp',
            'turns:turn.example.net:443?transport=tcp',
          ],
          authSecret: SECRET,
          credentialTtlSeconds: DEFAULT_TURN_CREDENTIAL_TTL_SECONDS,
        },
      });
    });

    it('TURN sin STUN', () => {
      expect(resolveIceConfig(turnEnv())).toEqual(
        expect.objectContaining({ stunUrls: [] }),
      );
    });

    it('TURN_ENABLED admite mayusculas y espacios, y nada que no sea true/false', () => {
      expect(
        resolveIceConfig(turnEnv({ TURN_ENABLED: ' TRUE ' })).turn,
      ).not.toBeNull();

      for (const value of ['1', 'yes', 'on', 'verdadero'])
        expect(errorOf(turnEnv({ TURN_ENABLED: value }))).toBe(
          'TURN_ENABLED debe ser "true" o "false"',
        );
    });

    it.each([undefined, '', '  ', ','])('sin URLs (%p): no arranca', (urls) => {
      expect(errorOf(turnEnv({ ICE_TURN_URLS: urls }))).toContain(
        'ICE_TURN_URLS es obligatorio',
      );
    });

    it.each([undefined, '', '   '])('sin secreto (%p): no arranca', (value) => {
      expect(errorOf(turnEnv({ TURN_AUTH_SECRET: value }))).toContain(
        'TURN_AUTH_SECRET es obligatorio',
      );
    });

    it.each([
      ['corto', 'x'.repeat(31)],
      ['con espacio final, que coturn firmaria distinto', `${SECRET} `],
      ['con espacio interior', `${SECRET} ${SECRET}`],
      ['con caracteres no ASCII', `${SECRET}ñ`],
    ])('secreto %s: no arranca y el error no lo repite', (_title, value) => {
      const message = errorOf(turnEnv({ TURN_AUTH_SECRET: value }));

      expect(message).toContain('TURN_AUTH_SECRET');
      expect(message).not.toContain(value.trim());
    });

    it.each(['JWT_SECRET_KEY', 'DEVICE_JWT_SECRET'])(
      'secreto igual a %s: no arranca y el error no lo repite',
      (name) => {
        const message = errorOf(turnEnv({ [name]: SECRET }));

        expect(message).toBe(`TURN_AUTH_SECRET debe ser distinto de ${name}`);
        expect(message).not.toContain(SECRET);
      },
    );

    it('vigencia: limites incluidos', () => {
      for (const ttl of ['300', ' 7200 ', '86400'])
        expect(
          resolveIceConfig(turnEnv({ TURN_CREDENTIAL_TTL_SECONDS: ttl })).turn
            ?.credentialTtlSeconds,
        ).toBe(Number(ttl));
    });

    it.each(['299', '86401', '0', '-300', '3600.5', '1h', '1e4', '0x200'])(
      'vigencia %s: no arranca',
      (ttl) => {
        expect(
          errorOf(turnEnv({ TURN_CREDENTIAL_TTL_SECONDS: ttl })),
        ).toContain('TURN_CREDENTIAL_TTL_SECONDS debe ser un numero entero');
      },
    );
  });

  describe('URLs', () => {
    it.each([
      'stun:turn.example.net',
      'stun:localhost:3478',
      'stun:203.0.113.7:3478',
      'stun:[2001:db8::7]:3478',
      'stun:[2001:db8::7]',
      'stuns:turn.example.net:5349',
      'stun:turn.example.net:65535',
    ])('STUN valida: %s', (url) => {
      expect(resolveIceConfig({ ICE_STUN_URLS: url }).stunUrls).toEqual([url]);
    });

    it.each([
      'turn.example.net:3478',
      'http://turn.example.net',
      'STUN:turn.example.net',
      'stun://turn.example.net',
      'stun:',
      'stun:turn.example.net:0',
      'stun:turn.example.net:65536',
      'stun:turn.example.net:puerto',
      'stun:turn.example.net:3478?transport=udp',
      'stun:turn_example.net',
      'stun:-turn.example.net',
      'stun:turn..example.net',
      'stun:999.1.1.1',
      'stun:2001:db8::7',
      'stun:[turn.example.net]',
      'stun:turn.example.net/ruta',
      'stun:turn example.net',
      `stun:${'a'.repeat(64)}.net`,
      `stun:${'a.'.repeat(126)}net`,
      'turn:turn.example.net',
    ])('STUN invalida: %s', (url) => {
      expect(errorOf({ ICE_STUN_URLS: url })).toContain(
        'ICE_STUN_URLS: el elemento 1 no es una URL valida',
      );
    });

    it.each([
      'turn:turn.example.net',
      'turn:turn.example.net:3478',
      'turn:turn.example.net:3478?transport=tcp',
      'turn:turn.example.net?transport=udp',
      'turns:[2001:db8::7]:443?transport=tcp',
    ])('TURN valida: %s', (url) => {
      expect(
        resolveIceConfig(turnEnv({ ICE_TURN_URLS: url })).turn?.urls,
      ).toEqual([url]);
    });

    it.each([
      'stun:turn.example.net',
      'turn:turn.example.net?transport=sctp',
      'turn:turn.example.net?transport=UDP',
      'turn:turn.example.net?transport=udp&x=1',
      'turn:turn.example.net?x=1',
      'turn:turn.example.net:3478#x',
    ])('TURN invalida: %s', (url) => {
      expect(errorOf(turnEnv({ ICE_TURN_URLS: url }))).toContain(
        'ICE_TURN_URLS: el elemento 1 no es una URL valida',
      );
    });

    it('el error dice que elemento falla y no lo repite: puede llevar una clave', () => {
      const message = errorOf(
        turnEnv({
          ICE_TURN_URLS:
            'turn:turn.example.net,turn:usuario:clave-secreta@turn.example.net',
        }),
      );

      expect(message).toContain('ICE_TURN_URLS: el elemento 2');
      expect(message).not.toContain('clave-secreta');
      expect(message).not.toContain('usuario');
    });

    it(`como maximo ${ICE_URLS_MAX} por lista`, () => {
      const urls = (count: number) =>
        Array.from({ length: count }, (_, i) => `stun:s${i}.example.net`).join(
          ',',
        );

      expect(
        resolveIceConfig({ ICE_STUN_URLS: urls(ICE_URLS_MAX) }).stunUrls,
      ).toHaveLength(ICE_URLS_MAX);
      expect(errorOf({ ICE_STUN_URLS: urls(ICE_URLS_MAX + 1) })).toContain(
        'ICE_STUN_URLS admite como maximo',
      );
    });
  });
});
