import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hasPermission: vi.fn(),
  profile: vi.fn(),
  where: vi.fn(),
  table: vi.fn(),
  tenantDb: vi.fn(),
  overview: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: Function) => (...args: unknown[]) =>
    action({ user_type: 'internal', user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
  hasPermission: mocks.hasPermission,
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  tenantDb: mocks.tenantDb,
}));
vi.mock('../lib/autopayBridge', () => ({
  getAutopayProfileOverview: mocks.overview,
}));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: mocks.logError } }));

import { getClientAutopaySettings } from './clientBillingProfileActions';

describe('getClientAutopaySettings', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.hasPermission.mockResolvedValue(true);
    mocks.tenantDb.mockReturnValue({ table: mocks.table });
    mocks.table.mockReturnValue({ where: mocks.where });
    mocks.where.mockReturnValue({ first: mocks.profile });
    mocks.profile.mockResolvedValue({ billing_profile_id: 'profile-1' });
  });

  it('returns a permission error before reading the profile or availability', async () => {
    mocks.hasPermission.mockResolvedValue(false);

    await expect(getClientAutopaySettings('client-1', 'profile-1')).resolves.toMatchObject({
      permissionError: 'You do not have permission to read auto-pay settings.',
    });
    expect(mocks.hasPermission).toHaveBeenCalledWith(expect.anything(), 'billing', 'read', undefined);
    expect(mocks.tenantDb).not.toHaveBeenCalled();
    expect(mocks.overview).not.toHaveBeenCalled();
  });

  it('validates tenant and client ownership before reading availability', async () => {
    mocks.profile.mockResolvedValue(undefined);

    await expect(getClientAutopaySettings('client-1', 'profile-1')).resolves.toMatchObject({
      actionError: 'That billing profile does not belong to this client.',
    });
    expect(mocks.tenantDb).toHaveBeenCalledWith(expect.anything(), 'tenant-1');
    expect(mocks.where).toHaveBeenCalledWith({ client_id: 'client-1', billing_profile_id: 'profile-1' });
    expect(mocks.overview).not.toHaveBeenCalled();
  });

  it('passes through typed unavailability for the validated profile', async () => {
    const unavailable = { enabled: false, status: 'unavailable' };
    mocks.overview.mockResolvedValue(unavailable);

    await expect(getClientAutopaySettings('client-1', 'profile-1')).resolves.toEqual(unavailable);
    expect(mocks.overview).toHaveBeenCalledWith('tenant-1', 'profile-1');
  });

  it('logs genuine failures and returns a safe action message', async () => {
    const error = Object.assign(new Error('permission denied for relation billing_profile_autopay'), { code: '42501' });
    mocks.overview.mockRejectedValue(error);

    await expect(getClientAutopaySettings('client-1', 'profile-1')).resolves.toMatchObject({
      actionError: 'Could not load auto-pay settings. Please try again.',
      messageKey: 'msp/clients:clientAutopay.loadError',
    });
    expect(mocks.logError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error }));
  });
});
