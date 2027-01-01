import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertStoredHuntressUrl,
  HuntressEndpointError,
  resolveHuntressBaseUrl,
} from '@alga-psa/shared/rmm/huntressEndpoint';

const VENDOR = 'https://api.huntress.io';
const EMULATOR = 'http://127.0.0.1:4090';

function environment(nodeEnv: string | undefined, appEnv: string | undefined, override?: string) {
  vi.stubEnv('NODE_ENV', nodeEnv);
  vi.stubEnv('APP_ENV', appEnv);
  vi.stubEnv('HUNTRESS_API_BASE_URL', override);
}

beforeEach(() => environment('production', undefined));
afterEach(() => vi.unstubAllEnvs());

describe('assertStoredHuntressUrl', () => {
  it.each([null, undefined, '', VENDOR, `${VENDOR}/`, `${VENDOR}:443`])(
    'accepts %s as the vendor origin',
    (stored) => {
      expect(assertStoredHuntressUrl(stored)).toBe(VENDOR);
    }
  );

  it.each([
    'http://api.huntress.io',
    'http://127.0.0.1',
    'http://localhost:3000',
    'http://[::1]',
    'http://169.254.169.254',
    'https://10.0.0.5',
    'https://172.16.0.1',
    'https://192.168.1.1',
    'https://api.huntress.io.evil.test',
    'https://api.huntress.io@evil.test',
    'https://user:pass@api.huntress.io',
    'https://api.huntress.io:8443',
    'https://api.huntress.io/v1',
    'https://api.huntress.io?x=1',
    'https://api.huntress.io#x',
    'file:///etc/passwd',
    'api.huntress.io',
  ])('refuses %s without repeating it', (stored) => {
    expect(() => assertStoredHuntressUrl(stored)).toThrow(HuntressEndpointError);
    expect(() => assertStoredHuntressUrl(stored)).toThrow(
      'Huntress endpoint is not trusted. Disconnect and reconnect Huntress.'
    );
  });
});

describe('HUNTRESS_API_BASE_URL override', () => {
  it.each([
    ['development', undefined],
    ['test', undefined],
    // The workspace's prod-mode app server.
    ['production', 'development'],
  ])('is honored with NODE_ENV=%s APP_ENV=%s', (nodeEnv, appEnv) => {
    environment(nodeEnv, appEnv, `${EMULATOR}/`);

    expect(resolveHuntressBaseUrl()).toBe(EMULATOR);
    expect(assertStoredHuntressUrl(EMULATOR)).toBe(EMULATOR);
    expect(assertStoredHuntressUrl(null)).toBe(EMULATOR);
    // A tenant connected to the vendor must reconnect once the override is set.
    expect(() => assertStoredHuntressUrl(VENDOR)).toThrow(HuntressEndpointError);
  });

  it.each([
    ['production', undefined],
    ['production', 'production'],
    [undefined, undefined],
  ])('is refused with NODE_ENV=%s APP_ENV=%s, with no fallback', (nodeEnv, appEnv) => {
    environment(nodeEnv, appEnv, EMULATOR);

    expect(() => resolveHuntressBaseUrl()).toThrow('HUNTRESS_API_BASE_URL is not allowed');
    expect(() => assertStoredHuntressUrl(null)).toThrow('HUNTRESS_API_BASE_URL is not allowed');
  });

  it('accepts the exact vendor origin in production', () => {
    environment('production', 'production', `${VENDOR}/`);
    expect(resolveHuntressBaseUrl()).toBe(VENDOR);
  });

  it.each([
    'http://user:pass@127.0.0.1:4090',
    'http://127.0.0.1:4090/api',
    'http://127.0.0.1:4090?x=1',
    'http://127.0.0.1:4090#x',
    'ftp://127.0.0.1',
    'not a url',
  ])('is refused in every environment when it is %s', (override) => {
    environment('development', 'development', override);
    expect(() => resolveHuntressBaseUrl()).toThrow(HuntressEndpointError);
  });
});
