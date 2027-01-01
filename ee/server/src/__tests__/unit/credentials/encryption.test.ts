import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { getSecretMock, readSample } = vi.hoisted(() => ({
  readSample: vi.fn(),
  getSecretMock: vi.fn(async () => 'test-credential-encryption-key-12345'),
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecret: getSecretMock,
}));

vi.mock('@alga-psa/core/logger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('@alga-psa/db', () => ({
  getAdminConnection: async () => ({}),
  tenantDb: () => ({
    unscoped: () => ({
      where: vi.fn().mockReturnThis(),
      first: readSample,
    }),
  }),
}));

import {
  CREDENTIAL_SCHEME_AES_GCM,
  CREDENTIAL_SCHEME_VAULT_TRANSIT,
  assertCredentialEncryptionConfigured,
  decryptCredentialValue,
  encryptAesGcm,
  decryptAesGcm,
  encryptCredentialValues,
  isCredentialEncryptionScheme,
  resetCredentialAesKeyCache,
  schemeForNewWrites,
} from '@ee/lib/credentials/encryption';

const REAL_ENV = { ...process.env };

beforeEach(() => {
  resetCredentialAesKeyCache();
  if (globalThis.__algaCredentialEncryptionState) {
    globalThis.__algaCredentialEncryptionState.writesBlocked = false;
  }
  readSample.mockReset().mockResolvedValue(undefined);
  getSecretMock.mockReset();
  getSecretMock.mockResolvedValue('test-credential-encryption-key-12345');
});

afterEach(() => {
  process.env = { ...REAL_ENV };
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('credential encryption — scheme selection', () => {
  it('selects aes-256-gcm:v1 when Vault Transit is not configured', () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    expect(schemeForNewWrites()).toBe(CREDENTIAL_SCHEME_AES_GCM);
  });

  it('selects vault-transit:v1 when Vault Transit is configured', () => {
    process.env.ALGA_VAULT_ADDR = 'https://vault.example.test';
    process.env.ALGA_VAULT_TOKEN = 'token';
    expect(schemeForNewWrites()).toBe(CREDENTIAL_SCHEME_VAULT_TRANSIT);
  });

  it('recognizes exactly the closed scheme roster', () => {
    expect(isCredentialEncryptionScheme(CREDENTIAL_SCHEME_AES_GCM)).toBe(true);
    expect(isCredentialEncryptionScheme(CREDENTIAL_SCHEME_VAULT_TRANSIT)).toBe(true);
    expect(isCredentialEncryptionScheme('inline/base64')).toBe(false);
    expect(isCredentialEncryptionScheme('plain')).toBe(false);
  });
});

describe('credential encryption — AES-256-GCM round-trip', () => {
  it('round-trips password and OTP seed and tags the row aes-256-gcm:v1', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;

    const { passwordCiphertext, otpSecretCiphertext, scheme } = await encryptCredentialValues({
      password: 'S3cret!pass',
      otpSecret: 'GEZDGNBVGY3TQOJQ',
    });

    expect(scheme).toBe(CREDENTIAL_SCHEME_AES_GCM);
    expect(passwordCiphertext).toMatch(/^enc:/);
    expect(otpSecretCiphertext).toMatch(/^enc:/);
    expect(passwordCiphertext).not.toContain('S3cret!pass');

    await expect(decryptCredentialValue(passwordCiphertext, scheme)).resolves.toBe('S3cret!pass');
    await expect(decryptCredentialValue(otpSecretCiphertext, scheme)).resolves.toBe('GEZDGNBVGY3TQOJQ');
  });

  it('returns null ciphertexts for an empty value set but still tags a scheme', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    const result = await encryptCredentialValues({ password: null, otpSecret: null });
    expect(result).toEqual({ passwordCiphertext: null, otpSecretCiphertext: null, scheme: CREDENTIAL_SCHEME_AES_GCM });
  });

  it('pure encrypt/decrypt round-trips and survives a null input as null', async () => {
    const key = Buffer.from('k'.repeat(32));
    const ciphertext = encryptAesGcm('hunter2', key);
    expect(decryptAesGcm(ciphertext, key)).toBe('hunter2');
    await expect(decryptCredentialValue(null, CREDENTIAL_SCHEME_AES_GCM)).resolves.toBeNull();
  });

  it('throws on a tampered ciphertext (auth-tag failure)', async () => {
    const key = Buffer.from('k'.repeat(32));
    const ciphertext = encryptAesGcm('hunter2', key);
    const flipped = ciphertext.slice(0, 12) + (ciphertext[12] === 'a' ? 'b' : 'a') + ciphertext.slice(13);
    expect(() => decryptAesGcm(flipped, key)).toThrow();
  });

  it('throws on a malformed ciphertext payload', async () => {
    const key = Buffer.from('k'.repeat(32));
    expect(() => decryptAesGcm('enc:AAAA', key)).toThrow(/malformed/);
    expect(() => decryptAesGcm('not-an-envelope', key)).toThrow(/format/);
  });

  it('throws a clear operator error when the key is missing (no NEXTAUTH_SECRET fallback)', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    process.env.NEXTAUTH_SECRET = 'present-but-forbidden-fallback';
    getSecretMock.mockResolvedValue('');

    await expect(
      encryptCredentialValues({ password: 'x', otpSecret: null })
    ).rejects.toThrow(/CREDENTIAL_ENCRYPTION_KEY/);
  });
});

describe('credential encryption — startup configuration guard', () => {
  it('passes when the AES key is provisioned (non-empty password save is possible)', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    getSecretMock.mockResolvedValue('provisioned-credential-key');

    await expect(assertCredentialEncryptionConfigured()).resolves.toBeUndefined();
    expect(getSecretMock).toHaveBeenCalledWith('credential_encryption_key', 'CREDENTIAL_ENCRYPTION_KEY');
  });

  it.each(['correct', 'missing', 'incorrect'])('validates a stored sample with the %s key and gates protected writes', async (configuration) => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    getSecretMock.mockResolvedValue('test-known-key');
    const { passwordCiphertext } = await encryptCredentialValues({ password: 'test-sample', otpSecret: null });
    resetCredentialAesKeyCache();
    getSecretMock.mockResolvedValue(configuration === 'correct' ? 'test-known-key' : configuration === 'missing' ? '' : 'test-other-key');

    readSample.mockResolvedValue({ password_ciphertext: passwordCiphertext });
    const verify = assertCredentialEncryptionConfigured();
    if (configuration === 'correct') {
      await expect(verify).resolves.toBeUndefined();
      await expect(encryptCredentialValues({ password: 'next', otpSecret: null })).resolves.toMatchObject({
        passwordCiphertext: expect.any(String),
      });
    } else {
      await expect(verify).rejects.toThrow();
      await expect(encryptCredentialValues({ password: 'next', otpSecret: null })).rejects.toThrow(/vault encryption is unavailable/);
    }
  });

  it('blocks writes across module instances until a corrected key validates', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    getSecretMock.mockResolvedValue('test-known-key');
    const { passwordCiphertext } = await encryptCredentialValues({ password: 'test-sample', otpSecret: null });
    resetCredentialAesKeyCache();

    vi.resetModules();
    const startup = await import('@ee/lib/credentials/encryption');
    vi.resetModules();
    const action = await import('@ee/lib/credentials/encryption');
    expect(action.encryptCredentialValues).not.toBe(startup.encryptCredentialValues);

    getSecretMock.mockResolvedValue('test-other-key');
    readSample.mockResolvedValue({ password_ciphertext: passwordCiphertext });
    await expect(startup.assertCredentialEncryptionConfigured()).rejects.toThrow();
    await expect(action.encryptCredentialValues({ password: 'next', otpSecret: null }))
      .rejects.toThrow(/vault encryption is unavailable/);

    getSecretMock.mockResolvedValue('test-known-key');
    await expect(startup.assertCredentialEncryptionConfigured()).resolves.toBeUndefined();
    const recovered = await action.encryptCredentialValues({ password: 'next', otpSecret: null });
    await expect(decryptCredentialValue(recovered.passwordCiphertext, recovered.scheme)).resolves.toBe('next');

    getSecretMock.mockResolvedValue('test-other-key');
    await expect(startup.assertCredentialEncryptionConfigured()).rejects.toThrow();
    action.resetCredentialAesKeyCache();
    await expect(action.encryptCredentialValues({ password: 'next', otpSecret: null }))
      .rejects.toThrow(/vault encryption is unavailable/);
  });

  it('retries validation on a protected save when the database becomes available', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    const sample = await encryptCredentialValues({ password: 'existing', otpSecret: null });
    readSample
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockRejectedValueOnce(new Error('database unavailable'))
      .mockResolvedValue({ password_ciphertext: sample.passwordCiphertext });

    await expect(assertCredentialEncryptionConfigured()).rejects.toThrow('database unavailable');
    const save = () => encryptCredentialValues({ password: 'new value', otpSecret: null });
    const firstSave = save();
    const concurrentSave = save();
    await expect(firstSave).rejects.toThrow(/vault encryption is unavailable/);
    await expect(concurrentSave).rejects.toThrow(/vault encryption is unavailable/);
    const recovered = await save();
    await expect(decryptCredentialValue(recovered.passwordCiphertext, recovered.scheme)).resolves.toBe('new value');
    expect(readSample).toHaveBeenCalledTimes(3);
  });

  it('ignores a timed-out validation that finishes after a different key has recovered saves', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    vi.useFakeTimers();
    let finishSample!: (sample: undefined) => void;
    const stalled = new Promise<undefined>(resolve => { finishSample = resolve; });
    readSample.mockReturnValueOnce(stalled);
    getSecretMock.mockResolvedValue('synthetic-stale-key');

    const startup = assertCredentialEncryptionConfigured();
    const timedOut = expect(startup).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(5_000);
    await timedOut;

    getSecretMock.mockResolvedValue('synthetic-recovery-key');
    const recovered = await encryptCredentialValues({ password: 'existing', otpSecret: null });
    finishSample(undefined);
    await vi.advanceTimersByTimeAsync(0);

    await expect(decryptCredentialValue(recovered.passwordCiphertext, recovered.scheme)).resolves.toBe('existing');
    await expect(encryptCredentialValues({ password: 'new', otpSecret: null })).resolves.toMatchObject({
      scheme: recovered.scheme,
    });
    expect(readSample).toHaveBeenCalledTimes(2);
  });

  it('passes when Vault Transit is configured even without an AES key', async () => {
    process.env.ALGA_VAULT_ADDR = 'https://vault.example.test';
    process.env.ALGA_VAULT_TOKEN = 'vault-token';
    getSecretMock.mockResolvedValue('');
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { ciphertext: 'vault:v1:probe' } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: {
        plaintext: Buffer.from('credential vault startup validation').toString('base64'),
      } })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(assertCredentialEncryptionConfigured()).resolves.toBeUndefined();
    expect(getSecretMock).not.toHaveBeenCalled();
  });

  it('throws an actionable error when neither transit nor the key is provisioned (no NEXTAUTH_SECRET fallback)', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    process.env.NEXTAUTH_SECRET = 'present-but-forbidden-fallback';
    getSecretMock.mockResolvedValue('');

    await expect(assertCredentialEncryptionConfigured()).rejects.toThrow(
      /credential_encryption_key|CREDENTIAL_ENCRYPTION_KEY/
    );
  });
});

describe('credential encryption — Vault Transit round-trip (mocked HTTP)', () => {
  it('encrypts/decrypts via the Transit API and tags the row vault-transit:v1', async () => {
    process.env.ALGA_VAULT_ADDR = 'https://vault.example.test';
    process.env.ALGA_VAULT_TOKEN = 'vault-token';
    process.env.ALGA_VAULT_CREDENTIALS_TRANSIT_KEY = 'alga-credentials-test';

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
      if (String(url).includes('/encrypt/')) {
        const plaintext = Buffer.from(body.plaintext as string, 'base64').toString('utf8');
        return new Response(
          JSON.stringify({ data: { ciphertext: `vault:v1:${Buffer.from(plaintext, 'utf8').toString('base64')}` } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (String(url).includes('/decrypt/')) {
        const ciphertext = String(body.ciphertext ?? '');
        const plaintext = Buffer.from(ciphertext.replace(/^vault:v1:/, ''), 'base64').toString('utf8');
        return new Response(
          JSON.stringify({ data: { plaintext: Buffer.from(plaintext, 'utf8').toString('base64') } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { passwordCiphertext, otpSecretCiphertext, scheme } = await encryptCredentialValues({
      password: 'vault-pass',
      otpSecret: 'JBSWY3DPEHPK3PXP',
    });

    expect(scheme).toBe(CREDENTIAL_SCHEME_VAULT_TRANSIT);
    expect(passwordCiphertext).toMatch(/^vault:v1:/);

    await expect(decryptCredentialValue(passwordCiphertext, scheme)).resolves.toBe('vault-pass');
    await expect(decryptCredentialValue(otpSecretCiphertext, scheme)).resolves.toBe('JBSWY3DPEHPK3PXP');

    const encryptUrl = String(fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')?.[0]);
    expect(encryptUrl).toContain('/v1/transit/encrypt/alga-credentials-test');
  });

  it('blocks protected saves during a Transit outage and retries validation on the next save', async () => {
    process.env.ALGA_VAULT_ADDR = 'https://vault.example.test';
    process.env.ALGA_VAULT_TOKEN = 'vault-token';
    readSample.mockResolvedValue({ otp_secret_ciphertext: 'vault:v1:existing' });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { plaintext: 'ZXhpc3Rpbmc=' } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { ciphertext: 'vault:v1:new' } })));
    vi.stubGlobal('fetch', fetchMock);

    await expect(assertCredentialEncryptionConfigured()).rejects.toThrow(/HTTP 503/);
    const save = () => encryptCredentialValues({ password: 'next', otpSecret: null });
    await expect(save()).rejects.toThrow(/vault encryption is unavailable/);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      expect.stringContaining('/decrypt/'),
      expect.stringContaining('/decrypt/'),
    ]);
    await expect(save()).resolves.toMatchObject({ passwordCiphertext: 'vault:v1:new' });
    expect(fetchMock).toHaveBeenNthCalledWith(3, expect.stringContaining('/decrypt/'), expect.anything());
    expect(fetchMock).toHaveBeenNthCalledWith(4, expect.stringContaining('/encrypt/'), expect.anything());
  });

  it('throws when transit ciphertext rows exist but transit is not configured', async () => {
    delete process.env.ALGA_VAULT_ADDR;
    delete process.env.VAULT_ADDR;
    await expect(
      decryptCredentialValue('vault:v1:c2VjcmV0', CREDENTIAL_SCHEME_VAULT_TRANSIT)
    ).rejects.toThrow(/not configured/);
  });

  it('throws on a non-OK transit response', async () => {
    process.env.ALGA_VAULT_ADDR = 'https://vault.example.test';
    process.env.ALGA_VAULT_TOKEN = 'vault-token';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    await expect(
      encryptCredentialValues({ password: 'x', otpSecret: null })
    ).rejects.toThrow(/Vault Transit/);
  });
});

describe('credential encryption — VAULT_TOKEN_FILE', () => {
  let directory: string;
  let tokenFile: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'vault-token-'));
    tokenFile = join(directory, 'token');
    delete process.env.ALGA_VAULT_TOKEN;
    delete process.env.VAULT_TOKEN;
    process.env.VAULT_ADDR = 'https://vault.example.test';
    process.env.VAULT_TOKEN_FILE = tokenFile;
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it('sends a renewed token on the next request', async () => {
    const tokens: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      tokens.push((init?.headers as Record<string, string>)['x-vault-token']);
      return new Response(JSON.stringify({ data: { ciphertext: 'vault:v1:x' } }), { status: 200 });
    }));

    await writeFile(tokenFile, 'first\n');
    await encryptCredentialValues({ password: 'x', otpSecret: null });
    await writeFile(tokenFile, 'renewed\n');
    await encryptCredentialValues({ password: 'x', otpSecret: null });

    expect(tokens).toEqual(['first', 'renewed']);
  });

  it('fails when the file is missing instead of switching to the AES key', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(schemeForNewWrites()).toBe(CREDENTIAL_SCHEME_VAULT_TRANSIT);
    await expect(encryptCredentialValues({ password: 'x', otpSecret: null })).rejects.toThrow(/VAULT_TOKEN_FILE/);
    expect(getSecretMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('credential encryption — unknown scheme is fail-closed', () => {
  it('throws on an unrecognized scheme tag', async () => {
    await expect(
      decryptCredentialValue('enc:whatever', 'base64' as never)
    ).rejects.toThrow(/Unknown credential encryption scheme/);
  });
});
