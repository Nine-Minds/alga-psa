import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';
import { ApiAssetAuditController } from '@/lib/api/controllers/ApiAssetAuditController';
import { ApiAssetCustodyController } from '@/lib/api/controllers/ApiAssetCustodyController';
import { ApiDocumentController } from '@/lib/api/controllers/ApiDocumentController';
import { handleApiError, type ApiContext, type ApiRequest } from '@/lib/api/middleware/apiMiddleware';
import { setRequestContext } from '@/lib/api/utils/requestContext';
import { POST as sync } from '@/app/api/v1/integrations/rmm/[provider]/sync/route';
import { PUT as deviceSync } from '@/app/api/v1/integrations/rmm/[provider]/device-sync/route';

const { auth, effects } = vi.hoisted(() => ({
  auth: { principalAllowed: false },
  effects: {
    audit: vi.fn(async () => ({ data: [], total: 0 })),
    custody: vi.fn(async () => ({ data: [], total: 0 })),
    attach: vi.fn(async () => ({ document_id: 'test-document' })),
    sync: vi.fn(async () => ({ success: true })),
    deviceSync: vi.fn(async () => ({ found: true })),
  },
}));
vi.mock('@/lib/db/db', () => ({ getConnection: vi.fn(async () => ({})) }));
vi.mock('@/lib/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {}, tenant: 'tenant' })),
  runWithTenant: (_tenant: string, callback: () => unknown) => callback(),
}));
vi.mock('@/lib/auth/rbac', () => ({
  hasPermission: vi.fn(async (user) => user.user_id === 'admin' || auth.principalAllowed),
}));
vi.mock('@alga-psa/users/actions', () => ({
  findUserByIdForApi: vi.fn(async (user_id: string) => ({ user_id, user_type: 'service' })),
}));
vi.mock('@/lib/productAccess', async (original) => ({
  ...await original<typeof import('@/lib/productAccess')>(),
  getTenantProduct: vi.fn(async () => 'psa'),
}));
vi.mock('@/lib/api/services/AssetAuditService', () => ({
  AssetAuditService: class { list = effects.audit; },
}));
vi.mock('@/lib/api/services/AssetService', () => ({ AssetService: class {} }));
vi.mock('@alga-psa/assets/lib/custody/service', () => ({
  resolveCustodyToday: async () => '2026-11-12',
  listCustodyQueueService: effects.custody,
}));
vi.mock('@/lib/api/services/documents/entityAdapters', () => ({
  ENTITY_ADAPTERS: { ticket: { assertCanAttach: vi.fn() } },
  assertEntityAvailableForProduct: vi.fn(),
}));
vi.mock('@/lib/api/services/documents/attachDocument', () => ({ attachDocument: effects.attach }));
vi.mock('@/lib/api/services/documents/resolveSource', () => ({
  assertJsonBodyWithinCap: vi.fn(),
  base64SourceCap: (cap: number) => cap,
  getMaxUploadBytes: async () => 1000,
  resolveSource: async () => ({}),
}));
vi.mock('@/lib/api/middleware/apiAuthMiddleware', () => ({
  withApiKeyAuth: async (handler: (req: ApiRequest) => Promise<Response>) =>
    (req: ApiRequest) => handler(req).catch(handleApiError),
}));
vi.mock('@/lib/api/services/rmmDeviceSyncTriggerService', () => ({
  triggerRmmDeviceSync: effects.sync,
}));
vi.mock('@alga-psa/integrations/lib/rmm/rmmIntegrationStatus', () => ({
  DEVICE_SYNC_MAX_MINUTES: 1440,
  DEVICE_SYNC_MIN_MINUTES: 5,
  readRmmIntegrationStatuses: async () => ({ ninjaone: { enabled: true } }),
  writeDeviceSyncSettings: effects.deviceSync,
}));

function request(path: string, method = 'GET', body?: unknown) {
  const req = new NextRequest(`http://localhost/api/v1/${path}`, {
    method,
    body: body == null ? undefined : JSON.stringify(body),
  });
  setRequestContext(req, {
    tenant: 'tenant',
    userId: 'admin',
    user: { user_id: 'admin', user_type: 'internal' },
    viaPrincipalUserId: 'restricted-service',
  } as ApiContext);
  return req;
}

function attach() {
  const controller = new ApiDocumentController();
  vi.spyOn(controller as any, 'authenticate').mockImplementation(async (req) => req);
  return controller.attach()(request('documents', 'POST', {
    entity_type: 'ticket',
    entity_id: 'c7433b40-b71a-4ddf-9c8e-7db530773ac5',
    source: { type: 'base64', content: 'dGVzdA==' },
  }));
}

const provider = { params: Promise.resolve({ provider: 'ninjaone' }) };

describe('API principal intersection outside billing', () => {
  it.each([
    ['asset audit', () => new ApiAssetAuditController().list(request('asset-audits')), effects.audit, 200],
    ['asset custody', () => new ApiAssetCustodyController().queue(request('assets/custody/queue')), effects.custody, 200],
    ['document attachment', attach, effects.attach, 201],
    ['RMM sync', () => sync(request('integrations/rmm/ninjaone/sync', 'POST', {}), provider), effects.sync, 200],
    ['RMM device sync', () => deviceSync(request('integrations/rmm/ninjaone/device-sync', 'PUT', { enabled: true }), provider), effects.deviceSync, 200],
  ] as const)('%s requires the acting service principal to have its own permission', async (_, operation, effect, success) => {
    effect.mockClear();
    auth.principalAllowed = false;
    expect((await operation()).status).toBe(403);
    expect(effect).not.toHaveBeenCalled();

    auth.principalAllowed = true;
    expect((await operation()).status).toBe(success);
    expect(effect).toHaveBeenCalledOnce();
  });
});
