import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  currentUser: null as null | { user_id: string; tenant: string; user_type: string },
  getLicenseUsage: vi.fn(),
  hasPermission: vi.fn(),
  getConnection: vi.fn(),
  tenantDb: vi.fn(),
  isSelfHostLicensing: vi.fn(),
  edition: { isEnterprise: true },
  readSeats: vi.fn(),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: (user: unknown, context: { tenant: string }) => unknown) => async () => {
    if (!mocks.currentUser) throw new Error('User not authenticated');
    return action(mocks.currentUser, { tenant: mocks.currentUser.tenant });
  },
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.hasPermission }));
vi.mock('@alga-psa/licensing/server', () => ({ getLicenseUsage: mocks.getLicenseUsage }));
vi.mock('@alga-psa/licensing', () => ({ isSelfHostLicensing: mocks.isSelfHostLicensing }));
vi.mock('@alga-psa/core/features', () => ({
  get isEnterprise() { return mocks.edition.isEnterprise; },
}));
vi.mock('@alga-psa/users/lib/internalUserLicenseGuard', () => ({
  readInternalUserSeatAvailability: mocks.readSeats,
}));
vi.mock('@alga-psa/db', () => ({
  getConnection: mocks.getConnection,
  tenantDb: mocks.tenantDb,
}));

const { getActiveUserCountAction, getLicenseUsageAction, getUserSeatAvailabilityAction } = await import(
  '../../lib/actions/licensingActions'
);

describe('licensing actions enforce authenticated tenant scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUser = null;
    mocks.hasPermission.mockResolvedValue(true);
    mocks.getLicenseUsage.mockResolvedValue({ limit: 12, used: 4, remaining: 8 });
    mocks.getConnection.mockResolvedValue({});
    const query = {
      where: vi.fn().mockReturnThis(),
      count: vi.fn().mockReturnThis(),
      first: vi.fn().mockResolvedValue({ count: '4' }),
    };
    mocks.tenantDb.mockReturnValue({ table: vi.fn(() => query) });
  });

  it('rejects an unauthenticated license usage request before reading tenant data', async () => {
    await expect(getLicenseUsageAction()).rejects.toThrow('User not authenticated');
    expect(mocks.getLicenseUsage).not.toHaveBeenCalled();
  });

  it('uses the authenticated tenant when the request carries another tenant header', async () => {
    mocks.currentUser = { user_id: 'user-a', tenant: 'tenant-a', user_type: 'internal' };

    await expect(getLicenseUsageAction()).resolves.toEqual({
      success: true,
      data: { limit: 12, used: 4, remaining: 8 },
    });
    expect(mocks.getLicenseUsage).toHaveBeenCalledWith('tenant-a');
  });

  it('preserves license limits and active internal user counts for authenticated callers', async () => {
    mocks.currentUser = { user_id: 'user-a', tenant: 'tenant-a', user_type: 'internal' };

    await expect(getLicenseUsageAction()).resolves.toMatchObject({
      success: true,
      data: { limit: 12, used: 4, remaining: 8 },
    });
    await expect(getActiveUserCountAction()).resolves.toEqual({ success: true, data: 4 });
    expect(mocks.getConnection).toHaveBeenCalledWith('tenant-a');
  });

  it('rejects an unauthenticated active-user-count request before querying users', async () => {
    await expect(getActiveUserCountAction()).rejects.toThrow('User not authenticated');
    expect(mocks.getConnection).not.toHaveBeenCalled();
  });

  it('denies callers without account-management read permission before reading either licensing view', async () => {
    mocks.currentUser = { user_id: 'user-a', tenant: 'tenant-a', user_type: 'internal' };
    mocks.hasPermission.mockResolvedValue(false);

    await expect(getLicenseUsageAction()).rejects.toThrow('Permission denied');
    await expect(getActiveUserCountAction()).rejects.toThrow('Permission denied');

    expect(mocks.hasPermission).toHaveBeenNthCalledWith(1, mocks.currentUser, 'account_management', 'read');
    expect(mocks.hasPermission).toHaveBeenNthCalledWith(2, mocks.currentUser, 'account_management', 'read');
    expect(mocks.getLicenseUsage).not.toHaveBeenCalled();
    expect(mocks.getConnection).not.toHaveBeenCalled();
  });
});

describe('getUserSeatAvailabilityAction', () => {
  const seats = { createRefusal: 'LICENSE_LIMIT_REACHED', inviteRefusal: 'LICENSE_LIMIT_REACHED', pendingInvitations: 0 };
  const trx = { isTransaction: true };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.currentUser = { user_id: 'user-a', tenant: 'tenant-a', user_type: 'internal' };
    mocks.edition.isEnterprise = true;
    mocks.isSelfHostLicensing.mockResolvedValue(false);
    mocks.hasPermission.mockResolvedValue(true);
    mocks.readSeats.mockResolvedValue(seats);
    mocks.getConnection.mockResolvedValue({ transaction: (work: (t: unknown) => unknown) => work(trx) });
  });

  it('reads the seat verdicts through the guard, in a transaction for the session tenant', async () => {
    await expect(getUserSeatAvailabilityAction()).resolves.toEqual({
      ...seats, purchaseInApp: true, canPurchaseLicenses: true,
    });
    expect(mocks.getConnection).toHaveBeenCalledWith('tenant-a');
    expect(mocks.readSeats).toHaveBeenCalledWith(trx, 'tenant-a');
    expect(mocks.hasPermission).toHaveBeenCalledWith(mocks.currentUser, 'account_management', 'update');
  });

  it('offers no purchase to a viewer without account management update', async () => {
    mocks.hasPermission.mockImplementation(async (_user: unknown, resource: string) => resource !== 'account_management');
    await expect(getUserSeatAvailabilityAction()).resolves.toMatchObject({ purchaseInApp: true, canPurchaseLicenses: false });
  });

  it.each([
    ['Community Edition', false, false],
    ['a self-hosted Enterprise install', true, true],
  ])('offers no in-app purchase on %s', async (_label, enterprise, selfHost) => {
    mocks.edition.isEnterprise = enterprise;
    mocks.isSelfHostLicensing.mockResolvedValue(selfHost);
    await expect(getUserSeatAvailabilityAction()).resolves.toMatchObject({ purchaseInApp: false, canPurchaseLicenses: false });
  });

  it('refuses a viewer who may not read users', async () => {
    mocks.hasPermission.mockResolvedValue(false);
    await expect(getUserSeatAvailabilityAction()).rejects.toThrow('Permission denied');
    expect(mocks.readSeats).not.toHaveBeenCalled();
  });
});
