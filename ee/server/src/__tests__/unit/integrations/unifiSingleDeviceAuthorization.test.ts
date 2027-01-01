import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown> | undefined>,
  assetAllowed: vi.fn(),
  clientAllowed: vi.fn(),
  sync: vi.fn(),
  startWorkflow: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: any) => (...args: unknown[]) => action({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: vi.fn(async () => 'context'),
  isAssetActionAllowed: mocks.assetAllowed,
  isAssetClientActionAllowed: mocks.clientAllowed,
}));
vi.mock('@alga-psa/db', () => ({
  tenantDb: () => ({
    table: (name: string) => ({ where: () => ({ first: async () => mocks.rows[name] }) }),
  }),
}));
vi.mock('@/lib/db', () => ({ createTenantKnex: vi.fn(async () => ({ knex: 'knex' })) }));
vi.mock('@alga-psa/core/secrets', () => ({ getSecretProviderInstance: vi.fn() }));
vi.mock('@alga-psa/workflow-streams', () => ({ buildIntegrationDisconnectedPayload: vi.fn() }));
vi.mock('server/src/lib/eventBus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('server/src/lib/tier-gating/assertTierAccess', () => ({ assertTierAccess: vi.fn() }));
vi.mock('../../../lib/integrations/rmm/sync/syncOrchestration', () => ({ runRmmSyncWithTransport: vi.fn() }));
vi.mock('../../../lib/integrations/unifi/credentials/credentialService', () => ({
  UniFiCredentialError: class extends Error {},
}));
vi.mock('../../../lib/integrations/unifi/credentials/credentialStore', () => ({}));
vi.mock('../../../lib/integrations/unifi/alerts/uniFiAlertReconcile', () => ({ reconcileUniFiAlertsNow: vi.fn() }));
vi.mock('../../../lib/integrations/unifi/sync/syncEngine', () => ({ runUniFiDeviceSync: mocks.sync }));
vi.mock('../../../lib/integrations/unifi/sync/transport', () => ({
  startUniFiDeviceSyncWorkflow: mocks.startWorkflow,
  unifiTransportOverride: () => 'temporal',
}));

import { syncUniFiSingleDevice } from '../../../lib/actions/integrations/uniFiActions';

const run = () => (syncUniFiSingleDevice as any)('console:site', 'device-1');
const denied = { success: false, error: 'Forbidden' };

describe('syncUniFiSingleDevice authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.startWorkflow.mockResolvedValue({ action: 'updated' });
    mocks.rows = {
      rmm_integrations: { integration_id: 'integration-1', settings: {} },
      tenant_external_entity_mappings: { alga_entity_id: 'asset-1' },
      assets: { asset_id: 'asset-1', client_id: 'client-1' },
      rmm_organization_mappings: { client_id: 'client-2' },
    };
  });

  it('refuses a device whose asset the caller cannot update, before contacting UniFi', async () => {
    mocks.assetAllowed.mockResolvedValue(false);
    expect(await run()).toEqual(denied);
    expect(mocks.assetAllowed).toHaveBeenCalledWith('knex', 'tenant-1', 'context', mocks.rows.assets, 'update');
    expect(mocks.startWorkflow).not.toHaveBeenCalled();
  });

  it('syncs a device whose asset the caller can update', async () => {
    mocks.assetAllowed.mockResolvedValue(true);
    expect(await run()).toEqual({ success: true, result: { action: 'updated' } });
    expect(mocks.startWorkflow).toHaveBeenCalledOnce();
  });

  it.each([false, true])('uses the mapped client for a device without an asset (allowed: %s)', async (allowed) => {
    mocks.rows.tenant_external_entity_mappings = undefined;
    mocks.clientAllowed.mockResolvedValue(allowed);
    expect((await run()).success).toBe(allowed);
    expect(mocks.clientAllowed).toHaveBeenCalledWith('knex', 'tenant-1', 'context', 'client-2', 'update');
    expect(mocks.startWorkflow).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });
});
