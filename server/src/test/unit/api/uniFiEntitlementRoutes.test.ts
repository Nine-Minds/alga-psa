import { NextRequest } from 'next/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { TierAccessError } from '@alga-psa/licensing';
import { TIER_FEATURES } from '@alga-psa/types';

const fixture = vi.hoisted(() => ({
  sync: vi.fn(),
  reconcile: vi.fn(),
  update: vi.fn(async (_patch: unknown) => 1),
  db: { fn: { now: () => new Date() } },
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: fixture.db, tenant: 't1' }),
  tenantDb: () => ({
    table: (name: string) => {
      const query = {
        first: async () => name === 'tenants'
          ? { suspended_at: null }
          : { integration_id: 'integration-1', is_active: true, settings: { deviceSync: { enabled: true } } },
        where: () => query,
        update: fixture.update,
      };
      return query;
    },
  }),
}));
vi.mock('@alga-psa/db/admin', () => ({ getAdminConnection: async () => fixture.db }));
vi.mock('@/lib/db', () => ({ createTenantKnex: async () => ({ knex: fixture.db, tenant: 't1' }) }));
vi.mock('@/lib/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@/lib/api/middleware/apiAuthMiddleware', async () => {
  const { handleApiError } = await import('@/lib/api/middleware/apiMiddleware');
  return {
    withApiKeyAuth: async (handler: (request: NextRequest) => Promise<unknown>) =>
      async (request: NextRequest) => {
        Object.assign(request, { context: { tenant: 't1', user: { user_id: 'fixture-admin' } } });
        try { return await handler(request); } catch (error) { return handleApiError(error); }
      },
  };
});
vi.mock('@alga-psa/shared/rmm/alerts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/shared/rmm/alerts')>()),
  getRmmAlertFetcher: () => ({}),
  runRmmAlertReconciliation: fixture.reconcile,
}));
vi.mock('@enterprise/lib/integrations/unifi/sync/deviceSyncStrategy', () => ({
  uniFiDeviceSyncStrategy: { syncDevicesIncremental: fixture.sync },
}));

import { POST } from '../../../app/api/v1/integrations/rmm/[provider]/sync/route';
import {
  rmmAlertReconciliationHandler,
  rmmDeviceSyncHandler,
} from '@alga-psa/jobs/handlers/rmmAlertPollingHandlers';

const data = { tenantId: 't1', integrationId: 'integration-1', provider: 'unifi' };

beforeEach(() => {
  vi.clearAllMocks();
  const denied = new TierAccessError(TIER_FEATURES.ADVANCED_ASSETS, 'pro', 'solo');
  fixture.sync.mockRejectedValue(denied);
  fixture.reconcile.mockRejectedValue(denied);
});

it('T011 returns an entitlement refusal from the UniFi API without advancing the cursor', async () => {
  const request = new NextRequest('http://localhost/api/v1/integrations/rmm/unifi/sync', { method: 'POST' });
  const response = await POST(request, { params: Promise.resolve({ provider: 'unifi' }) });
  expect(response.status).toBe(403);
  expect(fixture.sync).toHaveBeenCalledOnce();
  expect(fixture.update).not.toHaveBeenCalled();
});

it('T011 records the device job denial and acknowledges it without a retry', async () => {
  await expect(rmmDeviceSyncHandler('job-1', data)).resolves.toBeUndefined();
  expect(fixture.sync).toHaveBeenCalledOnce();
  expect(fixture.update).toHaveBeenCalledOnce();
  expect(fixture.update).toHaveBeenCalledWith(expect.objectContaining({
    sync_status: 'failed', sync_error: expect.stringMatching(/requires.*plan/i),
  }));
  expect(fixture.update.mock.calls[0]?.[0]).not.toHaveProperty('last_incremental_sync_at');
});

it('T011 acknowledges an ineligible alert job without updating integration state', async () => {
  await expect(rmmAlertReconciliationHandler('job-2', data)).resolves.toBeUndefined();
  expect(fixture.reconcile).toHaveBeenCalledOnce();
  expect(fixture.update).not.toHaveBeenCalled();
});
