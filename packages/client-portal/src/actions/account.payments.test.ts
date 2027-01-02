import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  permitted: vi.fn(),
  overview: vi.fn(),
  readMethods: vi.fn(),
  readProfile: vi.fn(),
  profileWhere: vi.fn(),
  tenantDb: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (action: (user: object, ctx: { tenant: string }, ...args: unknown[]) => unknown) => (...args: unknown[]) =>
    action({ user_id: 'user-1', contact_id: 'contact-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_knex: unknown, run: (trx: object) => unknown) => run({}),
  tenantDb: mocks.tenantDb,
}));
vi.mock('@alga-psa/core', () => ({ getCurrencySymbol: vi.fn() }));
vi.mock('@alga-psa/core/unitOfMeasure', () => ({ resolveUnitOfMeasure: vi.fn() }));
vi.mock('@alga-psa/core/logger', () => ({ default: { error: mocks.logError } }));
vi.mock('@alga-psa/shared/billingClients/clientCadenceLineFrequency', () => ({ getClientBillingCycle: vi.fn() }));
vi.mock('./client-portal-actions/clientBillingProfileAccess', () => ({
  getPermittedBillingProfileIds: mocks.permitted,
}));
vi.mock('@alga-psa/billing/lib/clientPortalAccess', () => ({
  resolvePortalBillingAccess: async () => ({ clientId: 'client-1' }),
}));
vi.mock('@alga-psa/billing/services/autopayBridge', () => ({
  getAutopayProfileOverview: mocks.overview,
}));

import { isActionMessageError } from '@alga-psa/ui/lib/errorHandling';
import { getClientPortalAutopayProfile, getPaymentMethods } from './account';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.permitted.mockResolvedValue(null);
  mocks.profileWhere.mockReturnValue({
    first: mocks.readProfile,
    modify: () => ({ select: async () => [{ billing_profile_id: 'profile-1', name: 'Main' }] }),
  });
  mocks.readProfile.mockResolvedValue({ billing_profile_id: 'profile-1' });
  mocks.readMethods.mockResolvedValue([]);
  mocks.tenantDb.mockReturnValue({
    table: (name: string) => {
      if (name === 'contacts') {
        const query = {
          where: () => query,
          select: () => query,
          first: async () => ({ client_id: 'client-1' }),
        };
        return query;
      }
      if (name === 'client_billing_profiles') return { where: mocks.profileWhere };
      if (name === 'payment_methods') {
        const query = { where: () => query, whereIn: () => query, orderBy: () => query, select: mocks.readMethods };
        return query;
      }
      throw new Error(`Unexpected table ${name}`);
    },
  });
});

describe('portal auto-pay overview action', () => {
  it('refuses a profile excluded by a segment grant before reading its overview', async () => {
    mocks.permitted.mockResolvedValue(new Set(['profile-1']));
    const result = await getClientPortalAutopayProfile('profile-2');

    expect(isActionMessageError(result)).toBe(true);
    expect(result).toMatchObject({ messageKey: 'client-portal:errors.account.billingProfileAccessDenied' });
    expect(mocks.overview).not.toHaveBeenCalled();
  });

  it('limits unrestricted users to profiles owned by their client in the session tenant', async () => {
    mocks.readProfile.mockResolvedValue(undefined);
    const result = await getClientPortalAutopayProfile('other-client-profile');

    expect(mocks.tenantDb).toHaveBeenCalledWith(expect.anything(), 'tenant-1');
    expect(mocks.profileWhere).toHaveBeenCalledWith({
      billing_profile_id: 'other-client-profile', client_id: 'client-1',
    });
    expect(isActionMessageError(result)).toBe(true);
    expect(mocks.overview).not.toHaveBeenCalled();
  });

  it('turns an unexpected overview rejection into a localizable action error', async () => {
    const error = new Error('private SQL diagnostic');
    mocks.overview.mockRejectedValue(error);

    const result = await getClientPortalAutopayProfile('profile-1');

    expect(isActionMessageError(result)).toBe(true);
    expect(result).toEqual({
      actionError: 'Could not load auto-pay settings for a billing profile. Please try again.',
      messageKey: 'client-portal:errors.account.autopayProfileLoadFailed',
    });
    expect(mocks.logError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error }));
  });

  it.each([
    { enabled: false, status: 'unavailable' },
    { enabled: true, enrollment: { is_enabled: true } },
  ])('preserves the overview result %j', async (overview) => {
    mocks.overview.mockResolvedValue(overview);

    await expect(getClientPortalAutopayProfile('profile-1')).resolves.toEqual(overview);
    expect(mocks.overview).toHaveBeenCalledWith('tenant-1', 'profile-1');
  });
});

describe('portal saved payment methods action', () => {
  it('returns an empty list when the payment_methods relation is missing', async () => {
    mocks.readMethods.mockRejectedValue({ code: '42P01', message: 'relation "payment_methods" does not exist' });

    await expect(getPaymentMethods()).resolves.toEqual([]);
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it.each([
    { code: '42703', message: 'column "is_default" does not exist' },
    { code: '42P01', message: 'select * from payment_methods - relation "contacts" does not exist' },
  ])('returns a safe action error for %j', async (error) => {
    mocks.readMethods.mockRejectedValue(error);

    const result = await getPaymentMethods();

    expect(isActionMessageError(result)).toBe(true);
    expect(result).toEqual({
      actionError: 'Could not load saved payment methods. Please try again.',
      messageKey: 'client-portal:errors.account.savedPaymentMethodsLoadFailed',
    });
    expect(mocks.logError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error }));
  });
});
