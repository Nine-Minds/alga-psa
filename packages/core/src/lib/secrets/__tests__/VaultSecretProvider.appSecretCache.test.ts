import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const read = vi.fn();
const write = vi.fn();

vi.mock('node-vault', () => ({
  default: () => ({ read, write }),
}));

vi.mock('../../logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { VaultSecretProvider } = await import('../VaultSecretProvider');

const APP_PATH = 'kv/data/app/secrets';
const document = (data: Record<string, unknown>) => ({ data: { data } });

describe('VaultSecretProvider app secret document', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    read.mockReset();
    write.mockReset();
    vi.stubEnv('VAULT_ADDR', 'http://vault.test:8200');
    vi.stubEnv('VAULT_TOKEN', 'test-token');
    vi.stubEnv('VAULT_APP_SECRET_PATH', APP_PATH);
    vi.stubEnv('VAULT_TENANT_SECRET_PATH_TEMPLATE', 'kv/data/tenants/{tenantId}/secrets');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('reads the document once for concurrent lookups, including names it does not hold', async () => {
    read.mockResolvedValue(document({ GOOGLE_OAUTH_CLIENT_ID: 'google-id' }));
    const provider = new VaultSecretProvider();

    const values = await Promise.all([
      provider.getAppSecret('GOOGLE_OAUTH_CLIENT_ID'),
      provider.getAppSecret('KEYCLOAK_CLIENT_ID'),
      provider.getAppSecret('KEYCLOAK_URL'),
      provider.getAppSecret('MICROSOFT_OAUTH_TENANT_ID'),
    ]);

    expect(values).toEqual(['google-id', undefined, undefined, undefined]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(APP_PATH);
  });

  it('reuses the document for a minute, then reads it again', async () => {
    read.mockResolvedValueOnce(document({ KEY: 'old' })).mockResolvedValueOnce(document({ KEY: 'new' }));
    const provider = new VaultSecretProvider();

    expect(await provider.getAppSecret('KEY')).toBe('old');
    vi.advanceTimersByTime(59_000);
    expect(await provider.getAppSecret('KEY')).toBe('old');
    expect(read).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    expect(await provider.getAppSecret('KEY')).toBe('new');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed read', async () => {
    read.mockRejectedValueOnce(new Error('vault is sealed')).mockResolvedValueOnce(document({ KEY: 'value' }));
    const provider = new VaultSecretProvider();

    expect(await provider.getAppSecret('KEY')).toBeUndefined();
    expect(await provider.getAppSecret('KEY')).toBe('value');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps a missing path as an empty document', async () => {
    read.mockRejectedValue({ response: { statusCode: 404 }, message: 'not found' });
    const provider = new VaultSecretProvider();

    expect(await provider.getAppSecret('KEY')).toBeUndefined();
    expect(await provider.getAppSecret('OTHER')).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('reads tenant secrets from Vault every time', async () => {
    read.mockResolvedValueOnce(document({ token: 'first' })).mockResolvedValueOnce(document({ token: 'rotated' }));
    const provider = new VaultSecretProvider();

    expect(await provider.getTenantSecret('tenant-1', 'token')).toBe('first');
    expect(await provider.getTenantSecret('tenant-1', 'token')).toBe('rotated');
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledWith('kv/data/tenants/tenant-1/secrets');
  });

  it('retries a tenant document CAS conflict without discarding another name', async () => {
    vi.useRealTimers();
    read.mockResolvedValueOnce({ data: { data: { credential: 'old' }, metadata: { version: 3 } } });
    read.mockResolvedValueOnce({ data: { data: { credential: 'old', another: 'concurrent' }, metadata: { version: 4 } } });
    write.mockRejectedValueOnce({
      response: { statusCode: 400, body: { errors: ['check-and-set parameter did not match the current version'] } },
    }).mockResolvedValueOnce(undefined);
    await new VaultSecretProvider().setTenantSecret('tenant-1', 'credential', 'new');
    expect(write).toHaveBeenNthCalledWith(2, 'kv/data/tenants/tenant-1/secrets', {
      data: { credential: 'new', another: 'concurrent' }, options: { cas: 4 },
    });
  });

  it('fails a committed read when Vault is unavailable and reads a legacy group from one version', async () => {
    const provider = new VaultSecretProvider();
    read.mockRejectedValueOnce({ response: { statusCode: 503 } });
    await expect(provider.getCommittedTenantSecret('tenant-1', 'credential')).rejects.toThrow(/Unable to read/);
    read.mockResolvedValueOnce({ data: { data: { key: 'fixture-key', destination: 'fixture-url' }, metadata: { version: 5 } } });
    expect(await provider.getTenantSecretGroup('tenant-1', ['key', 'destination'])).toEqual(['fixture-key', 'fixture-url']);
    expect(read).toHaveBeenCalledTimes(2);
  });
});
