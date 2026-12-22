import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  update: true,
  openRows: [] as Array<{ checkout_id: string; item_id: string }>,
  checkOut: vi.fn(),
  checkIn: vi.fn(),
  assertAllowed: vi.fn(),
}));

const ids = ['a1', 'a2', 'a3'];

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn({ user_id: 'user-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: vi.fn(async (_u: unknown, _r: string, action: string) => (action === 'update' ? h.update : true)),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: {} })),
  withTransaction: vi.fn(async (_k: unknown, cb: (trx: unknown) => Promise<unknown>) => cb({})),
  tenantDb: () => ({
    table: (name: string) => {
      let lastWhere: any;
      const chain: any = {
        where: (arg: any) => { lastWhere = arg; return chain; },
        whereNull: () => chain,
        whereIn: () => chain,
        select: async () => (name === 'checkouts' ? h.openRows : []),
        first: async () => ({ asset_id: 'x', client_id: 'c', location_id: 'loc-1', contact_name_id: 'c1', checkout_id: lastWhere?.checkout_id ?? 'x', item_kind: 'asset', item_id: 'x' }),
      };
      return chain;
    },
  }),
}));
vi.mock('@alga-psa/authorization/assetReadAuthorization', () => ({
  createAssetReadContext: vi.fn(async () => ({})),
  isAssetMutationAllowed: vi.fn(async () => true),
  isAssetReadAllowed: vi.fn(async () => true),
  loadReadableAssetById: vi.fn(),
}));
vi.mock('../lib/assetCheckoutAuthorization', () => ({
  assertAssetUpdateAllowed: (...args: unknown[]) => h.assertAllowed(...args),
}));
vi.mock('../lib/assetClientReadAuthorization', () => ({ isClientInAssetReadScope: vi.fn(async () => true) }));
vi.mock('@alga-psa/shared/models/assetCheckoutModel', async () => {
  class AssetCheckoutError extends Error {
    constructor(readonly code: string, message: string) { super(message); this.name = 'AssetCheckoutError'; }
  }
  return {
    AssetCheckoutError,
    checkOut: (...args: unknown[]) => h.checkOut(...args),
    checkIn: (...args: unknown[]) => h.checkIn(...args),
    isCheckoutOverdue: vi.fn(),
    resolveCheckoutTimezone: vi.fn(),
  };
});
vi.mock('@alga-psa/shared/models/assetCheckoutSettingsModel', () => ({ isStrictCustodyEnabled: vi.fn(async () => false) }));
vi.mock('@alga-psa/ui/lib/errorHandling', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/ui/lib/errorHandling')>()),
}));

import { bulkCheckInAssets, bulkCheckOutAssets } from './assetCheckoutActions';

describe('bulk checkout actions (S36 / F023)', () => {
  beforeEach(() => {
    h.update = true;
    h.openRows = [];
    h.checkOut.mockReset();
    h.checkIn.mockReset();
    h.assertAllowed.mockReset();
    h.assertAllowed.mockResolvedValue({ asset: { asset_id: 'x', client_id: 'c' }, context: {} });
    h.checkOut.mockImplementation(async (_trx: unknown, _t: string, item: { id: string }) => ({ checkout: { checkout_id: `co-${item.id}`, state: 'open' } }));
    h.checkIn.mockImplementation(async (_trx: unknown, _t: string, checkoutId: string) => ({ checkout: { checkout_id: checkoutId } }));
  });

  it('check out runs the engine once per asset with the same holder, actor and options', async () => {
    const holder = { kind: 'location' as const, id: 'loc-1' };
    const res = await bulkCheckOutAssets(ids, holder, { expectedCheckinAt: '2026-12-31', note: 'n' }) as any;
    expect(res).toMatchObject({ total: 3, succeeded: 3, failed: 0, skipped: 0 });
    expect(h.checkOut).toHaveBeenCalledTimes(3);
    expect(h.checkOut.mock.calls.map((c) => c[2])).toEqual(ids.map((id) => ({ kind: 'asset', id })));
    for (const call of h.checkOut.mock.calls) {
      expect(call[3]).toEqual(holder);
      expect(call[4]).toMatchObject({ actorUserId: 'user-1', expectedCheckinAt: '2026-12-31', note: 'n', source: 'manual' });
    }
  });

  it('check out reports per-asset failures (engine refusal and record-level denial) without stopping', async () => {
    h.checkOut.mockImplementationOnce(async () => { throw new Error('boom'); });
    h.assertAllowed.mockRejectedValueOnce(new Error('Asset not found'));
    // First asset: assertAssetUpdateAllowed rejects (consumed first); second: engine throws; third: succeeds.
    const res = await bulkCheckOutAssets(ids, { kind: 'contact', id: 'c1' }) as any;
    expect(res.succeeded + res.failed).toBe(3);
    expect(res.failed).toBe(2);
    expect(res.results.filter((r: any) => !r.success).every((r: any) => typeof r.error === 'string' && r.error.length > 0)).toBe(true);
    expect(res.results.find((r: any) => r.success)).toBeTruthy();
  });

  it('check out and check in refuse without asset:update, before touching anything', async () => {
    h.update = false;
    expect(await bulkCheckOutAssets(ids, { kind: 'client', id: 'c' })).toHaveProperty('permissionError');
    expect(await bulkCheckInAssets(ids)).toHaveProperty('permissionError');
    expect(h.checkOut).not.toHaveBeenCalled();
    expect(h.checkIn).not.toHaveBeenCalled();
  });

  it('rejects an empty selection and one over the limit', async () => {
    expect(await bulkCheckOutAssets([], { kind: 'client', id: 'c' })).toHaveProperty('actionError');
    const many = Array.from({ length: 101 }, (_, i) => `a${i}`);
    expect(await bulkCheckInAssets(many)).toHaveProperty('actionError');
    expect(h.checkOut).not.toHaveBeenCalled();
  });

  it('check in closes each open checkout and skips assets that are not checked out', async () => {
    h.openRows = [{ checkout_id: 'co-a1', item_id: 'a1' }, { checkout_id: 'co-a3', item_id: 'a3' }];
    const res = await bulkCheckInAssets(ids) as any;
    expect(res).toMatchObject({ total: 3, succeeded: 2, failed: 0, skipped: 1 });
    expect(res.results.find((r: any) => r.asset_id === 'a2')).toMatchObject({ success: true, skipped: true });
    expect(h.checkIn.mock.calls.map((c) => c[2])).toEqual(['co-a1', 'co-a3']);
    expect(h.checkIn.mock.calls[0][3]).toMatchObject({ actorUserId: 'user-1' });
  });

  it('check in reports an engine refusal as a failure and still processes the rest', async () => {
    h.openRows = [{ checkout_id: 'co-a1', item_id: 'a1' }, { checkout_id: 'co-a2', item_id: 'a2' }];
    h.checkIn.mockImplementationOnce(async () => { throw new Error('Check-in must be approved'); });
    const res = await bulkCheckInAssets(['a1', 'a2']) as any;
    expect(res).toMatchObject({ total: 2, succeeded: 1, failed: 1, skipped: 0 });
    expect(res.results[0]).toMatchObject({ asset_id: 'a1', success: false, error: 'Check-in must be approved' });
  });
});
