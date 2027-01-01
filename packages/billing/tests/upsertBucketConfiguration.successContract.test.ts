import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Success-contract regression for `upsertPlanServiceBucketConfigurationAction`.
 *
 * The action routes the legacy per-(line, service) bucket overlay through the
 * compat layer (single-member 1x pool) and must return the configId on success
 * — the pool identity that now serves that overlay. It used to return
 * undefined after the weighted-burn rewrite, breaking backward compatibility.
 */

const assertMspResourcePermission = vi.hoisted(() => vi.fn(async () => undefined));
const mockUpsertBucketOverlayInTransaction = vi.fn(async () => 'pool-id-123');

const mockCreateTenantKnex = vi.fn(async () => ({ knex: {} }));

const mockWithTransaction = vi.fn(async (_knex: unknown, callback: (trx: any) => Promise<unknown>) => (
  callback({
    fn: { now: () => '2026-08-15T12:00:00.000Z' },
  })
));

vi.mock('../src/lib/billing/billingMutationLock', () => ({ lockTenantBilling: vi.fn() }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: unknown[]) => mockCreateTenantKnex(...args),
  withTransaction: (...args: unknown[]) => mockWithTransaction(...args),
  tenantDb: (conn: any, tenant: string) => ({
    table: (table: string) => ({
      where: () => ({
        forUpdate: vi.fn(),
        first: vi.fn(async () => table === 'contract_lines' ? { contract_line_id: 'line-1' } : null),
        select: () => ({
          first: vi.fn(async () => null),
        }),
      }),
    }),
    tenantJoin: vi.fn(),
    unscoped: (table: string) => ({ table }),
  }),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: unknown) => fn,
}));

vi.mock('@alga-psa/authorization/rbac', () => ({ assertMspResourcePermission }));

vi.mock('../src/actions/bucketOverlayActions', () => ({
  upsertBucketOverlayInTransaction: (...args: unknown[]) => mockUpsertBucketOverlayInTransaction(...args),
}));

vi.mock('@alga-psa/ui/lib/errorHandling', () => ({
  actionError: (message: string) => ({ message }),
  permissionError: (message: string) => ({ permissionError: message }),
}));

import { upsertPlanServiceBucketConfigurationAction } from '../src/actions/contractLineServiceConfigurationActions';

const user = { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' };

describe('upsertPlanServiceBucketConfigurationAction success contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpsertBucketOverlayInTransaction.mockResolvedValue('pool-id-123');
  });

  it('returns { configId } carrying the pool identity on success', async () => {
    const result = await upsertPlanServiceBucketConfigurationAction(
      user,
      { tenant: 'tenant-1' },
      'line-1',
      'service-1',
      { total_minutes: 120, overage_rate: 15000, allow_rollover: false },
    );

    expect(result).toEqual({ configId: 'pool-id-123' });
    expect(assertMspResourcePermission).toHaveBeenCalledWith(
      user, 'tenant-1', 'billing', 'create', 'Permission denied: billing create required',
      expect.objectContaining({ fn: expect.any(Object) }), false,
    );
    expect(mockUpsertBucketOverlayInTransaction).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      user,
      'line-1',
      'service-1',
      {
        total_minutes: 120,
        overage_rate: 15000,
        allow_rollover: false,
        billing_period: 'monthly',
      },
      null,
      null,
    );
  });

  it('still returns an action error when required fields are missing', async () => {
    const result = await upsertPlanServiceBucketConfigurationAction(
      user,
      { tenant: 'tenant-1' },
      'line-1',
      'service-1',
      { allow_rollover: false },
    );

    expect(result).toMatchObject({ message: 'Missing required bucket overlay fields.' });
    expect(mockUpsertBucketOverlayInTransaction).not.toHaveBeenCalled();
  });
});
