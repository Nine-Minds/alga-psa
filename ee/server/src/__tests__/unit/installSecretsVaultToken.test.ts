import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { insert, first } = vi.hoisted(() => ({ insert: vi.fn(), first: vi.fn() }));

vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({ table: () => ({ where: () => ({ first }), insert }) }),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: vi.fn() }));

import { upsertInstallSecretsRecord } from '@ee/lib/extensions/installConfig';

describe('extension install secrets with an unreadable Vault token file', () => {
  beforeEach(() => {
    insert.mockReset();
    first.mockReset();
    vi.stubEnv('VAULT_ADDR', 'https://vault.example.test');
    vi.stubEnv('ALGA_VAULT_TOKEN', '');
    vi.stubEnv('VAULT_TOKEN', '');
    vi.stubEnv('VAULT_TOKEN_FILE', '/nonexistent/vault/token');
    vi.stubEnv('ALGA_VAULT_TRANSIT_KEY', 'extensions');
  });
  afterEach(() => vi.unstubAllEnvs());

  const save = () =>
    upsertInstallSecretsRecord({
      installId: 'install-1',
      tenantId: 'tenant-1',
      secrets: { apiKey: 'secret' },
      connection: { fn: { now: () => 'now' } } as never,
    });

  it('stores nothing instead of storing the secrets unencrypted', async () => {
    first.mockResolvedValue(undefined);
    await expect(save()).rejects.toThrow(/VAULT_TOKEN_FILE/);
    expect(insert).not.toHaveBeenCalled();
  });

  it('keeps the saved secrets when they cannot be read for merging', async () => {
    first.mockResolvedValue({ ciphertext: 'vault:v1:x', algorithm: 'vault-transit:v1', transit_key: 'extensions' });
    await expect(save()).rejects.toThrow(/VAULT_TOKEN_FILE/);
    expect(insert).not.toHaveBeenCalled();
  });
});
