import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/v1/integrations/rmm/[provider]/sync/route';
import { UniFiApiError } from '@ee/lib/integrations/unifi/unifiApiClient';

const mocks = vi.hoisted(() => ({
  validateKey: vi.fn(),
  hasPermission: vi.fn(),
  runFullSync: vi.fn(),
  updateIntegration: vi.fn(),
}));

vi.mock('@/lib/services/apiKeyServiceForApi', () => ({
  ApiKeyServiceForApi: { validateApiKeyAnyTenant: mocks.validateKey },
}));
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: async () => ({ user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' }),
}));
vi.mock('@/lib/api/rateLimit/enforce', () => ({ enforceApiRateLimit: async () => null }));
vi.mock('@alga-psa/licensing/lifecycle', () => ({
  isCoManagedAwaitingAcceptanceLazily: async () => false,
}));
vi.mock('@/lib/productAccess', () => ({ getTenantProduct: async () => 'psa' }));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));

vi.mock('@/lib/db', () => ({
  createTenantKnex: async () => ({ knex: {}, tenant: 'tenant-1' }),
  runWithTenant: async (_tenant: string, callback: () => Promise<unknown>) => callback(),
}));
vi.mock('@alga-psa/db', async (original) => ({
  ...await original<typeof import('@alga-psa/db')>(),
  createTenantKnex: async () => ({ knex: {}, tenant: 'tenant-1' }),
  tenantDb: () => ({
    table: () => ({
      where: () => ({
        first: async () => ({
          integration_id: 'integration-1', is_active: true, settings: { connectionMode: 'site_manager' },
        }),
        update: mocks.updateIntegration,
      }),
    }),
  }),
}));

// Use the real trigger service, strategy and API error handler. Inject only
// the sync engine outcome and the external dependencies of the route.
vi.mock('@ee/lib/integrations/unifi/sync/syncEngine', () => ({
  runUniFiFullSync: mocks.runFullSync,
}));
vi.mock('@ee/lib/integrations/unifi/unifiApiClient', async (original) => ({
  ...await original<typeof import('@ee/lib/integrations/unifi/unifiApiClient')>(),
  createUniFiClient: async () => ({}),
}));
vi.mock('@alga-psa/jobs/handlers/rmmAlertPollingHandlers', async () => {
  const { uniFiDeviceSyncStrategy } = await import('@ee/lib/integrations/unifi/sync/deviceSyncStrategy');
  return {
    ensureRmmDeviceSyncStrategies: async () => undefined,
    getRmmDeviceSyncStrategy: () => uniFiDeviceSyncStrategy,
  };
});

function triggerSync() {
  return POST(
    new NextRequest('http://localhost/api/v1/integrations/rmm/unifi/sync', {
      method: 'POST',
      headers: { 'x-api-key': 'fixture-psa-key' },
    }),
    { params: Promise.resolve({ provider: 'unifi' }) },
  );
}

describe('RMM sync authorization responses', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.validateKey.mockResolvedValue({ tenant: 'tenant-1', user_id: 'user-1' });
    mocks.hasPermission.mockResolvedValue(true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns PSA 401 when the request API key is invalid', async () => {
    mocks.validateKey.mockResolvedValue(null);

    const response = await triggerSync();
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: 'UNAUTHORIZED', message: 'Invalid API key' } });
    expect(mocks.runFullSync).not.toHaveBeenCalled();
  });

  it('returns PSA 403 when the caller lacks update permission', async () => {
    mocks.hasPermission.mockResolvedValue(false);

    const response = await triggerSync();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: { code: 'FORBIDDEN', message: 'Permission denied: Cannot trigger an RMM sync' },
    });
    expect(mocks.runFullSync).not.toHaveBeenCalled();
  });

  it.each([
    { status: 401, kind: 'auth', message: 'UniFi rejected the API key.' },
    { status: 403, kind: 'console_forbidden', message: 'UniFi denied device discovery for every mapped site.' },
  ] as const)('preserves UniFi HTTP $status and its provider message', async ({ status, kind, message }) => {
    mocks.runFullSync.mockRejectedValue(new UniFiApiError(message, kind, status));

    const response = await triggerSync();
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: { code: 'UNKNOWN_ERROR', message } });
    expect(mocks.runFullSync).toHaveBeenCalledOnce();
    expect(mocks.updateIntegration).not.toHaveBeenCalled();
  });

  it('returns 500 without advancing the cursor after a partial UniFi scan', async () => {
    // Development mode echoes internal error messages; assert the masked response.
    vi.stubEnv('NODE_ENV', 'test');
    mocks.runFullSync.mockResolvedValue({
      success: false,
      items_processed: 2,
      items_failed: 1,
      errors: ['Site Branch: device listing failed (access denied)'],
    });

    const response = await triggerSync();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' },
    });
    expect(mocks.runFullSync).toHaveBeenCalledOnce();
    expect(mocks.updateIntegration).not.toHaveBeenCalled();
  });
});
