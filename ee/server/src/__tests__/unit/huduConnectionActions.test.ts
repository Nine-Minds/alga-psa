/**
 * T023–T026 — Hudu connection server actions (connect / test / getStatus /
 * disconnect), unit-mocked: secret provider, repository, HuduClient and the
 * gating modules are mocked; no DB or network. The repository itself is
 * covered against the real DB in the migration integration test (T022).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const TENANT = 'tenant-hudu-1';
const API_KEY = 'super-secret-api-key-123';
const BASE_URL = 'https://docs.example.com';
const ENVELOPE = JSON.stringify({ version: 1, apiKey: API_KEY, baseUrl: BASE_URL });
const CONNECTED_AT = '2026-06-09T00:00:00.000Z';
const BOUND_ENVELOPE = JSON.stringify({ ...JSON.parse(ENVELOPE), connectedAt: CONNECTED_AT });
const transactionMock = vi.fn(async (run: (trx: unknown) => Promise<unknown>): Promise<unknown> => run(knexCallableMock));

const internalUser = { user_id: 'user-1', tenant: TENANT, user_type: 'internal' };

const hasPermissionMock = vi.fn();
const assertTierAccessMock = vi.fn();

const getTenantSecretMock = vi.fn();
const setTenantSecretMock = vi.fn();
const deleteTenantSecretMock = vi.fn();

const knexCallableMock = Object.assign(vi.fn(), {
  transaction: transactionMock,
  raw: async () => undefined,
});
const createTenantKnexMock = vi.fn();

vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => knexCallableMock }));

const getHuduIntegrationMock = vi.fn();
const upsertHuduIntegrationMock = vi.fn();
const connectHuduIntegrationMock = vi.fn();
const clearHuduReferenceCacheForTenantMock = vi.fn();
const setHuduIntegrationActiveMock = vi.fn();
const touchHuduIntegrationLastSyncedMock = vi.fn();

const validateConnectionMock = vi.fn();
const huduClientConstructorSpy = vi.fn();

vi.mock('@alga-psa/auth', () => ({
  withAuth:
    (handler: (...args: unknown[]) => Promise<unknown>) =>
    (...args: unknown[]) =>
      handler(internalUser, { tenant: TENANT }, ...args),
  hasPermission: hasPermissionMock,
}));

vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({
  assertTierAccess: assertTierAccessMock,
}));

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: vi.fn(async () => ({
    getTenantSecret: getTenantSecretMock,
    setTenantSecret: setTenantSecretMock,
    deleteTenantSecret: deleteTenantSecretMock,
  })),
}));

vi.mock('server/src/lib/db', () => ({
  createTenantKnex: createTenantKnexMock,
}));

vi.mock('@ee/lib/integrations/hudu/huduIntegrationRepository', async (importOriginal) => ({
  ...(await importOriginal() as typeof import('@ee/lib/integrations/hudu/huduIntegrationRepository')),
  getHuduIntegration: getHuduIntegrationMock,
  upsertHuduIntegration: upsertHuduIntegrationMock,
  connectHuduIntegration: connectHuduIntegrationMock,
  setHuduIntegrationActive: setHuduIntegrationActiveMock,
  touchHuduIntegrationLastSynced: touchHuduIntegrationLastSyncedMock,
}));

vi.mock('@ee/lib/integrations/hudu/referenceData', () => ({
  clearHuduReferenceCacheForTenant: clearHuduReferenceCacheForTenantMock,
}));

vi.mock('@ee/lib/integrations/hudu/huduClient', async (importOriginal) => ({
  ...(await importOriginal() as object),
  buildHuduApiBaseUrl: (baseUrl: string) =>
    baseUrl.trim().replace(/\/+$/, '').replace(/\/api(?:\/v1)?$/, '').concat('/api/v1'),
  HuduClient: class {
    constructor(config: unknown) {
      huduClientConstructorSpy(config);
    }
    validateConnection = validateConnectionMock;
  },
}));

async function importActions() {
  return import('@ee/lib/actions/integrations/huduActions');
}

const validResult = { ok: true, connected: true, passwordAccess: true };
const invalidKeyResult = {
  ok: false,
  connected: false,
  passwordAccess: false,
  error: { kind: 'invalid_key', status: 401, message: 'Hudu rejected the API key (401).' },
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.HUDU_API_KEY;
  delete process.env.HUDU_BASE_URL;

  hasPermissionMock.mockResolvedValue(true);
  assertTierAccessMock.mockResolvedValue(undefined);

  getTenantSecretMock.mockResolvedValue(null);
  setTenantSecretMock.mockReset().mockResolvedValue(undefined);
  deleteTenantSecretMock.mockResolvedValue(undefined);

  createTenantKnexMock.mockResolvedValue({ knex: knexCallableMock, tenant: TENANT });

  getHuduIntegrationMock.mockResolvedValue(null);
  upsertHuduIntegrationMock.mockImplementation(async (_knex, tenant, input) => ({
    tenant,
    integration_id: 'integration-1',
    base_url: input.base_url ?? null,
    is_active: input.is_active ?? false,
    connected_at: input.connected_at ?? null,
    last_synced_at: input.last_synced_at ?? null,
    settings: input.settings ?? {},
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
  connectHuduIntegrationMock.mockImplementation(async (_knex, tenant, input) => ({
    tenant,
    integration_id: 'integration-1',
    base_url: input.baseUrl ?? null,
    is_active: true,
    connected_at: input.connectedAt ?? null,
    last_synced_at: null,
    settings: { password_access: input.passwordAccess === true },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }));
  setHuduIntegrationActiveMock.mockResolvedValue(undefined);

  validateConnectionMock.mockResolvedValue(validResult);
});

it('T013 preserves the previously committed Hudu pair when a replacement write fails', async () => {
  const { connectHudu } = await importActions();
  const { resolveHuduCredentials } = await import('@ee/lib/integrations/hudu/secrets');
  const secrets = new Map([['hudu_credential', ENVELOPE], ['hudu_api_key', API_KEY], ['hudu_base_url', BASE_URL]]);
  getTenantSecretMock.mockImplementation(async (_tenant: string, name: string) => secrets.get(name));
  let splitWrites = 0;
  setTenantSecretMock.mockImplementationOnce(async (_tenant: string, name: string, value: string) => {
    if (name === 'hudu_credential' || ++splitWrites === 2) throw new Error('fixture write interrupted');
    secrets.set(name, value);
  }).mockRejectedValueOnce(new Error('fixture split write interrupted'));
  expect(await connectHudu({ apiKey: 'replacement-fixture-key', baseUrl: 'https://other.example.test' }))
    .toMatchObject({ success: false });
  expect(setTenantSecretMock).toHaveBeenCalledTimes(1);
  expect(deleteTenantSecretMock).not.toHaveBeenCalled();
  expect(await resolveHuduCredentials(TENANT)).toEqual({ apiKey: API_KEY, baseUrl: BASE_URL });
});

it.each([null, BASE_URL, 'https://other.example.test/install'])(
  'fails closed after a commit failure with previous URL %s',
  async (previousUrl) => {
    const { connectHudu, testHuduConnection } = await importActions();
    const { resolveHuduCredentials } = await import('@ee/lib/integrations/hudu/secrets');
    const replacement = { baseUrl: 'https://other.example.test/install', apiKey: 'replacement-fixture-key' };
    let envelope = previousUrl ? BOUND_ENVELOPE : undefined;
    getHuduIntegrationMock.mockResolvedValue(previousUrl ? { base_url: previousUrl, is_active: true, connected_at: CONNECTED_AT } : null);
    getTenantSecretMock.mockImplementation(async (_tenant: string, name: string) =>
      name === 'hudu_credential' ? envelope : undefined
    );
    setTenantSecretMock.mockImplementation(async (_tenant: string, _name: string, value: string) => {
      envelope = value;
    });
    transactionMock.mockImplementationOnce(async (run) => {
      await run(knexCallableMock);
      throw new Error('fixture transaction commit failed');
    });

    expect(await connectHudu(replacement)).toMatchObject({ success: false });
    expect(connectHuduIntegrationMock).toHaveBeenCalledOnce();
    expect(JSON.parse(envelope!)).toMatchObject(replacement);
    await expect(resolveHuduCredentials(TENANT)).rejects.toThrow(/Reconnect Hudu/);
    expect(await testHuduConnection()).toMatchObject({ success: false, error: expect.stringMatching(/Reconnect Hudu/) });
    expect(validateConnectionMock).toHaveBeenCalledOnce();
  }
);

describe('T023: connectHudu', () => {
  it('stores both secrets via the secret provider and upserts the row active', async () => {
    const { connectHudu } = await importActions();

    const result = await connectHudu({ baseUrl: BASE_URL, apiKey: API_KEY });

    expect(result).toMatchObject({
      success: true,
      data: { connected: true, isActive: true, baseUrl: BASE_URL, passwordAccess: true },
    });
    expect(setTenantSecretMock).toHaveBeenCalledOnce();
    expect(JSON.parse(setTenantSecretMock.mock.calls[0][2])).toEqual({
      ...JSON.parse(ENVELOPE), connectedAt: expect.any(String),
    });
    // The sync settings are MERGED, never replaced: a rotated key must not wipe
    // contact_sync / kb_sync / the layout map (one jsonb statement, no read-then-write).
    expect(connectHuduIntegrationMock).toHaveBeenCalledWith(
      knexCallableMock,
      TENANT,
      {
        baseUrl: BASE_URL,
        connectedAt: expect.any(String),
        passwordAccess: true,
        previousInstanceId: null,
        resetInstanceScopedSettings: false,
      }
    );
    expect(upsertHuduIntegrationMock).not.toHaveBeenCalled();
    // Candidate creds are validated against the live instance before storing.
    expect(huduClientConstructorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: { apiKey: API_KEY, baseUrl: BASE_URL } })
    );
  });

  it('does not store secrets or upsert when validation fails', async () => {
    validateConnectionMock.mockResolvedValue(invalidKeyResult);
    const { connectHudu } = await importActions();

    const result = await connectHudu({ baseUrl: BASE_URL, apiKey: 'bad-key' });

    expect(result).toEqual({
      success: false,
      error: 'Hudu rejected the API key (401).',
      errorKind: 'invalid_key',
    });
    expect(setTenantSecretMock).not.toHaveBeenCalled();
    expect(connectHuduIntegrationMock).not.toHaveBeenCalled();
  });

  it('keeps the settings when the key is rotated on the same base URL', async () => {
    getHuduIntegrationMock.mockResolvedValue({ base_url: `${BASE_URL}/`, settings: { kb_sync: { enabled: true } } });
    const { connectHudu } = await importActions();

    const result = await connectHudu({ baseUrl: BASE_URL, apiKey: 'rotated-key' });

    expect(result).toMatchObject({ success: true, data: { instanceChanged: false } });
    expect(connectHuduIntegrationMock).toHaveBeenCalledWith(
      knexCallableMock,
      TENANT,
      expect.objectContaining({ resetInstanceScopedSettings: false })
    );
    expect(clearHuduReferenceCacheForTenantMock).not.toHaveBeenCalled();
  });

  it('drops the instance-scoped settings when the base URL names a different Hudu', async () => {
    getHuduIntegrationMock.mockResolvedValue({ base_url: BASE_URL, settings: { kb_sync: { enabled: true } } });
    const { connectHudu } = await importActions();

    const result = await connectHudu({ baseUrl: 'https://other.example.com', apiKey: 'other-key' });

    expect(result).toMatchObject({ success: true, data: { instanceChanged: true } });
    expect(connectHuduIntegrationMock).toHaveBeenCalledWith(
      knexCallableMock,
      TENANT,
      expect.objectContaining({ resetInstanceScopedSettings: true })
    );
    // Cached lists were fetched under the old instance's credentials.
    expect(clearHuduReferenceCacheForTenantMock).toHaveBeenCalledWith(TENANT);
  });

  it('reuses the stored api key only when the input keeps the stored base URL', async () => {
    getTenantSecretMock.mockImplementation(async (_tenant: string, name: string) =>
      name === 'hudu_credential' ? ENVELOPE : undefined
    );
    const { connectHudu } = await importActions();

    const result = await connectHudu({ baseUrl: BASE_URL });

    expect(result).toMatchObject({ success: true, data: { connected: true } });
    expect(huduClientConstructorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: { apiKey: API_KEY, baseUrl: BASE_URL } })
    );
    expect(setTenantSecretMock).toHaveBeenCalledOnce();
    expect(JSON.parse(setTenantSecretMock.mock.calls[0][2])).toEqual({
      ...JSON.parse(ENVELOPE), connectedAt: expect.any(String),
    });
  });

  it('requires a fresh api key when changing the base URL', async () => {
    getTenantSecretMock.mockImplementation(async (_tenant: string, name: string) =>
      name === 'hudu_credential' ? ENVELOPE : undefined
    );
    const { connectHudu } = await importActions();

    const result = await connectHudu({ baseUrl: 'https://new.example.com' });

    expect(result).toEqual({ success: false, error: 'Hudu API key is required when changing the base URL.' });
    expect(huduClientConstructorSpy).not.toHaveBeenCalled();
    expect(setTenantSecretMock).not.toHaveBeenCalled();
  });

  it('preserves a replacement committed while a blank-key reconnect is validating', async () => {
    const { connectHudu } = await importActions();
    let envelope = ENVELOPE;
    getTenantSecretMock.mockImplementation(async (_tenant: string, name: string) =>
      name === 'hudu_credential' ? envelope : undefined
    );
    setTenantSecretMock.mockImplementation(async (_tenant: string, _name: string, value: string) => {
      envelope = value;
    });
    const replacement = { baseUrl: 'https://other.example.test', apiKey: 'replacement-fixture-key' };
    validateConnectionMock.mockImplementationOnce(async () => {
      expect(await connectHudu(replacement)).toMatchObject({ success: true });
      return validResult;
    });

    expect(await connectHudu({ baseUrl: BASE_URL })).toMatchObject({
      success: false,
      error: 'Hudu credentials changed during validation. Retry with the current connection details.',
    });
    expect(JSON.parse(envelope)).toEqual({ version: 1, ...replacement, connectedAt: expect.any(String) });
    expect(setTenantSecretMock).toHaveBeenCalledTimes(1);
    expect(connectHuduIntegrationMock).toHaveBeenCalledTimes(1);
  });

  it('F033: still requires an api key when none is stored', async () => {
    const { connectHudu } = await importActions();

    const result = await connectHudu({ baseUrl: BASE_URL });

    expect(result).toEqual({ success: false, error: 'Reconnect Hudu with the instance URL and a new API key.' });
    expect(validateConnectionMock).not.toHaveBeenCalled();
    expect(setTenantSecretMock).not.toHaveBeenCalled();
  });

  it('rejects when the caller lacks system_settings update', async () => {
    hasPermissionMock.mockResolvedValue(false);
    const { connectHudu } = await importActions();

    await expect(connectHudu({ baseUrl: BASE_URL, apiKey: API_KEY })).rejects.toThrow(
      /insufficient permissions \(update\)/
    );
    expect(hasPermissionMock).toHaveBeenCalledWith(internalUser, 'system_settings', 'update');
  });
});

describe('T024: testHuduConnection', () => {
  it('returns connected + capability for valid candidate credentials', async () => {
    const { testHuduConnection } = await importActions();

    const result = await testHuduConnection({ baseUrl: BASE_URL, apiKey: API_KEY });

    expect(result).toEqual({ success: true, data: { connected: true, passwordAccess: true } });
    // Candidate validation must not persist anything.
    expect(setTenantSecretMock).not.toHaveBeenCalled();
    expect(connectHuduIntegrationMock).not.toHaveBeenCalled();
  });

  it('returns a typed error shape for invalid credentials', async () => {
    validateConnectionMock.mockResolvedValue(invalidKeyResult);
    const { testHuduConnection } = await importActions();

    const result = await testHuduConnection({ baseUrl: BASE_URL, apiKey: 'bad-key' });

    expect(result).toEqual({
      success: true,
      data: {
        connected: false,
        passwordAccess: false,
        errorKind: 'invalid_key',
        error: 'Hudu rejected the API key (401).',
      },
    });
  });

  it('validates the stored credentials when no candidate is provided', async () => {
    getTenantSecretMock.mockImplementation(async (_tenant: string, name: string) =>
      name === 'hudu_credential' ? ENVELOPE : undefined
    );
    const { testHuduConnection } = await importActions();

    const result = await testHuduConnection();

    expect(result).toEqual({ success: true, data: { connected: true, passwordAccess: true } });
    expect(getTenantSecretMock).toHaveBeenCalledWith(TENANT, 'hudu_credential');
    expect(huduClientConstructorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: { apiKey: API_KEY, baseUrl: BASE_URL } })
    );
  });

  it('requires a fresh api key when testing a changed base URL', async () => {
    getTenantSecretMock.mockImplementation(async (_tenant: string, name: string) =>
      name === 'hudu_credential' ? ENVELOPE : undefined
    );
    const { testHuduConnection } = await importActions();

    const result = await testHuduConnection({ baseUrl: 'https://new.example.com' });

    expect(result).toEqual({ success: false, error: 'Hudu API key is required when changing the base URL.' });
    expect(huduClientConstructorSpy).not.toHaveBeenCalled();
    expect(setTenantSecretMock).not.toHaveBeenCalled();
  });

  it('returns an actionable error when no credentials are configured', async () => {
    const { testHuduConnection } = await importActions();

    const result = await testHuduConnection();

    expect(result).toMatchObject({
      success: false,
      error: 'Reconnect Hudu with the instance URL and a new API key.',
    });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });
});

describe('T025: getHuduConnectionStatus', () => {
  it('returns the normalized instance URL and keeps the API key private', async () => {
    getTenantSecretMock.mockImplementation(async (_tenant: string, name: string) =>
      name === 'hudu_credential' ? BOUND_ENVELOPE : undefined
    );
    getHuduIntegrationMock.mockResolvedValue({
      tenant: TENANT,
      integration_id: 'integration-1',
      base_url: BASE_URL + '/api/v1/',
      is_active: true,
      connected_at: '2026-06-09T00:00:00.000Z',
      last_synced_at: null,
      settings: { password_access: true },
      created_at: '2026-06-09T00:00:00.000Z',
      updated_at: '2026-06-09T00:00:00.000Z',
    });
    const { getHuduConnectionStatus } = await importActions();

    const result = await getHuduConnectionStatus();

    expect(result).toEqual({
      success: true,
      data: {
        connected: true,
        isActive: true,
        baseUrl: BASE_URL,
        connectedAt: '2026-06-09T00:00:00.000Z',
        instanceId: '2026-06-09T00:00:00.000Z',
        lastSyncedAt: null,
        passwordAccess: true,
        syncStatus: 'idle',
        syncError: null,
        lastFullSyncAt: null,
        lastSync: null,
        autoSync: { enabled: false, cadence: 'daily' },
      },
    });

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(API_KEY);
    expect(serialized).not.toMatch(/api_?key/i);
    expect(getTenantSecretMock).toHaveBeenCalledWith(TENANT, 'hudu_credential');
  });

  it('reports not connected when no row exists', async () => {
    getHuduIntegrationMock.mockResolvedValue(null);
    const { getHuduConnectionStatus } = await importActions();

    const result = await getHuduConnectionStatus();

    expect(result).toEqual({
      success: true,
      data: {
        connected: false,
        isActive: false,
        baseUrl: null,
        connectedAt: null,
        instanceId: null,
        lastSyncedAt: null,
        passwordAccess: false,
        syncStatus: 'idle',
        syncError: null,
        lastFullSyncAt: null,
        lastSync: null,
        autoSync: { enabled: false, cadence: 'daily' },
      },
    });
  });
});

describe('T026: disconnectHudu', () => {
  it('deletes both secrets, marks the row inactive, and leaves mappings untouched', async () => {
    const { disconnectHudu } = await importActions();

    const result = await disconnectHudu();

    expect(result).toEqual({ success: true, data: { disconnected: true } });
    expect(deleteTenantSecretMock).toHaveBeenCalledWith(TENANT, 'hudu_api_key');
    expect(deleteTenantSecretMock).toHaveBeenCalledWith(TENANT, 'hudu_base_url');
    expect(deleteTenantSecretMock).toHaveBeenCalledWith(TENANT, 'hudu_credential');
    expect(setHuduIntegrationActiveMock).toHaveBeenCalledWith(knexCallableMock, TENANT, false);

    // Mappings retained: the shared CE mapping table is never touched.
    expect(knexCallableMock).not.toHaveBeenCalledWith('tenant_external_entity_mappings');
    expect(knexCallableMock).not.toHaveBeenCalled();
    expect(upsertHuduIntegrationMock).not.toHaveBeenCalled();
  });
});
