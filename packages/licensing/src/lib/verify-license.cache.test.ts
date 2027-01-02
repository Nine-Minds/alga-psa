import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearLicenseVerifyCache, LICENSE_VERIFY_CACHE_CAPACITY, MAX_LICENSE_TOKEN_LENGTH, verifyLicense } from './verify-license';

vi.mock('./license-keys', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { LICENSE_PUBLIC_KEYS: { test: publicKey.export({ type: 'spki', format: 'pem' }) }, privateKey };
});

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

async function makeFixtureSigner() {
  const { privateKey } = await import('./license-keys') as unknown as { privateKey: import('node:crypto').KeyObject };
  const header = encode({ kid: 'test', alg: 'ES256' });
  return (i: number, exp = Date.now() / 1000 + 3600) => {
    const payload = encode({ iss: 'nineminds-license', sub: `fixture-${i}`, cust: 'Test', tier: 'pro', iat: Date.now() / 1000, exp });
    const input = `${header}.${payload}`;
    return `${input}.${sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  };
}

describe('T007: valid-only license cache', () => {
  beforeEach(clearLicenseVerifyCache);
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('rejects oversized tokens before parsing and never memoizes invalid tokens', async () => {
    const parse = vi.spyOn(JSON, 'parse');
    expect(verifyLicense('a'.repeat(MAX_LICENSE_TOKEN_LENGTH) + '.b.c')).toEqual({ valid: false, reason: 'malformed' });
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();

    const signer = await makeFixtureSigner();
    const valid = signer(1);
    const cached = verifyLicense(valid);
    const invalidCacheKeys = new Set<string>();
    const set = vi.spyOn(Map.prototype, 'set');
    set.mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (typeof key === 'string' && invalidCacheKeys.has(key)) throw new Error('Invalid license reached the cache');
      return mapSet.call(this, key, value);
    });
    for (let i = 0; i < 10_000; i += 1) {
      const header = encode({ kid: i % 3 === 1 ? `missing-${i}` : 'test', alg: 'ES256' });
      const invalid = i % 3 === 0 ? `malformed-${i}` : `${header}.${encode({ i })}.AAAA`;
      invalidCacheKeys.add(invalid);
      if (verifyLicense(invalid).valid) throw new Error('Invalid license was accepted');
    }
    expect(verifyLicense(valid)).toBe(cached);
    const expired = signer(2, Date.now() / 1000 - 600);
    expect(verifyLicense(expired)).not.toBe(verifyLicense(expired));
  });

  it('evicts the least recently used valid entry and re-verifies when the TTL expires', async () => {
    vi.useFakeTimers();
    const signer = await makeFixtureSigner();
    const tokens = Array.from({ length: LICENSE_VERIFY_CACHE_CAPACITY + 1 }, (_, i) => signer(i));
    const first = verifyLicense(tokens[0]);
    const second = verifyLicense(tokens[1]);
    for (const token of tokens.slice(2, -1)) verifyLicense(token);
    expect(verifyLicense(tokens[0])).toBe(first);
    verifyLicense(tokens.at(-1)!);
    expect(verifyLicense(tokens[0])).toBe(first);
    expect(verifyLicense(tokens[1])).not.toBe(second);
    vi.advanceTimersByTime(5 * 60 * 1000);
    expect(verifyLicense(tokens[0])).not.toBe(first);
  });
});

const mapSet = Map.prototype.set;
