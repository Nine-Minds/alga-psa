import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  permissions: { update: true },
  checkout: { checkout_id: 'co-1', item_kind: 'asset', item_id: 'asset-1' } as Record<string, unknown> | undefined,
  assertAllowed: vi.fn(async () => ({ asset: { asset_id: 'asset-1', client_id: 'client-1' }, context: {} })),
  updateExpected: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async (_user: unknown, _resource: string, action: string) => (action === 'update' ? h.permissions.update : true)),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: vi.fn(async (_knex: unknown, callback: (trx: unknown) => Promise<unknown>) => callback({})),
  tenantDb: () => ({ table: () => ({ where: () => ({ first: async () => h.checkout }) }) }),
}));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  loadReadableAssetById: vi.fn(),
  createAssetReadContext: vi.fn(),
  isAssetReadAllowed: vi.fn(),
  isAssetMutationAllowed: vi.fn(),
}));
vi.mock('../lib/assetCheckoutAuthorization', () => ({ assertAssetUpdateAllowed: (...args: unknown[]) => h.assertAllowed(...(args as [])) }));
vi.mock('../lib/assetClientReadAuthorization', () => ({ isClientInAssetReadScope: vi.fn() }));
vi.mock('@alga-psa/shared/models/assetCheckoutModel', async () => {
  class AssetCheckoutError extends Error {
    constructor(readonly code: string, message: string) { super(message); this.name = 'AssetCheckoutError'; }
  }
  return {
    AssetCheckoutError,
    checkIn: vi.fn(),
    checkOut: vi.fn(),
    isCheckoutOverdue: vi.fn(),
    updateCheckoutExpectedCheckin: (...args: unknown[]) => h.updateExpected(...args),
  };
});
vi.mock('@alga-psa/ui/lib/errorHandling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/errorHandling')>()),
}));

import { updateAssetCheckoutExpectedCheckin } from './assetCheckoutActions';

describe('updateAssetCheckoutExpectedCheckin (F028)', () => {
  beforeEach(() => {
    h.permissions.update = true;
    h.checkout = { checkout_id: 'co-1', item_kind: 'asset', item_id: 'asset-1' };
    h.assertAllowed.mockClear();
    h.assertAllowed.mockResolvedValue({ asset: { asset_id: 'asset-1', client_id: 'client-1' }, context: {} });
    h.updateExpected.mockReset();
    h.updateExpected.mockResolvedValue({ checkout_id: 'co-1', expected_checkin_at: '2026-12-27T00:00:00.000Z' });
  });

  it('checks record-level update on the checked-out asset, then updates through the shared model', async () => {
    const result = await updateAssetCheckoutExpectedCheckin(' co-1 ', '2026-12-27');
    expect(result).toMatchObject({ checkout_id: 'co-1' });
    expect(h.assertAllowed).toHaveBeenCalledWith(expect.anything(), 'tenant-1', expect.objectContaining({ user_id: 'user-1' }), 'asset-1');
    expect(h.updateExpected).toHaveBeenCalledWith(expect.anything(), 'tenant-1', 'co-1', '2026-12-27', { actorUserId: 'user-1' });
  });

  it('refuses without asset:update and never touches the checkout', async () => {
    h.permissions.update = false;
    const result = await updateAssetCheckoutExpectedCheckin('co-1', '2026-12-27');
    expect(result).toHaveProperty('permissionError');
    expect(h.updateExpected).not.toHaveBeenCalled();
  });

  it('fails closed as not found for a missing checkout or a non-asset checkout', async () => {
    h.checkout = undefined;
    expect(await updateAssetCheckoutExpectedCheckin('co-1', '2026-12-27')).toHaveProperty('actionError');
    h.checkout = { checkout_id: 'co-1', item_kind: 'product', item_id: 'svc-1' };
    expect(await updateAssetCheckoutExpectedCheckin('co-1', '2026-12-27')).toHaveProperty('actionError');
    expect(h.assertAllowed).not.toHaveBeenCalled();
    expect(h.updateExpected).not.toHaveBeenCalled();
  });

  it('does not update when the asset is unreadable or outside the update scope', async () => {
    h.assertAllowed.mockRejectedValueOnce(new Error('Asset not found'));
    expect(await updateAssetCheckoutExpectedCheckin('co-1', '2026-12-27')).toHaveProperty('actionError');
    expect(h.updateExpected).not.toHaveBeenCalled();
  });

  it('rejects a blank or unparseable date before any lookup', async () => {
    expect(await updateAssetCheckoutExpectedCheckin('co-1', '')).toHaveProperty('actionError');
    expect(await updateAssetCheckoutExpectedCheckin('co-1', 'not-a-date')).toHaveProperty('actionError');
    expect(h.updateExpected).not.toHaveBeenCalled();
  });

  it('returns the model error when the checkout is no longer open', async () => {
    const { AssetCheckoutError } = await import('@alga-psa/shared/models/assetCheckoutModel');
    h.updateExpected.mockRejectedValueOnce(new AssetCheckoutError('checkout_not_open' as never, 'Checkout "co-1" is not open'));
    const result = await updateAssetCheckoutExpectedCheckin('co-1', '2026-12-27');
    expect(result).toMatchObject({ actionError: expect.stringContaining('no longer open') });
  });
});
