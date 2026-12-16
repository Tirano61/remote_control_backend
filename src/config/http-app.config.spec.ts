import { resolveListenAddress } from './http-app.config';

describe('resolveListenAddress', () => {
  it('en desarrollo, todas las interfaces', () => {
    expect(resolveListenAddress({})).toBe('0.0.0.0');
    expect(resolveListenAddress({ LISTEN_ADDRESS: ' ' })).toBe('0.0.0.0');
  });

  it('en produccion, solo loopback si nadie dice otra cosa', () => {
    expect(resolveListenAddress({ NODE_ENV: 'production' })).toBe('127.0.0.1');
    expect(
      resolveListenAddress({
        NODE_ENV: 'production',
        LISTEN_ADDRESS: '10.0.0.5',
      }),
    ).toBe('10.0.0.5');
  });
});
