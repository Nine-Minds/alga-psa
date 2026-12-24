import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' },
  permission: vi.fn(),
  knex: vi.fn(),
  transaction: vi.fn(),
  scope: vi.fn(),
  permits: vi.fn(),
  preview: vi.fn(),
}));

vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn(mocks.user, { tenant: 'tenant-1' }, ...args),
  withAuthCheck: (fn: any) => fn,
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: mocks.knex,
  withTransaction: mocks.transaction,
}));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: mocks.scope,
}));
vi.mock('@alga-psa/shared/billingClients', () => ({
  previewClientCadenceScheduleChange: mocks.preview,
  normalizeAnchorSettingsForCycle: (_cycle: string, anchor: unknown) => anchor,
}));
vi.mock('@shared/billingClients/prepaidBalanceAlertSettings', () => ({}));

import { previewClientCadenceChange } from '../src/actions/billingScheduleActions';
import { previewClientCadenceChangeAsync } from '../../clients/src/lib/billingHelpers';

const input = { clientId: 'client-1', billingCycle: 'quarterly' as const, anchor: {} };
const rateImpact = { clientCadenceLineCount: 4, exampleLinePeriodCents: 90000 };

describe.each([
  { name: 'billing schedule action', preview: previewClientCadenceChange, throws: false },
  { name: 'clients helper', preview: previewClientCadenceChangeAsync, throws: true },
])('$name cadence preview authorization', ({ preview, throws }) => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.user.user_type = 'internal';
    mocks.permission.mockResolvedValue(true);
    mocks.knex.mockResolvedValue({ knex: {} });
    mocks.transaction.mockImplementation(async (_knex, run) => run({}));
    // Tenants with no narrowing rules permit every client. That alone must
    // never allow a caller to read the preview's contract rates.
    mocks.scope.mockResolvedValue({ permits: mocks.permits });
    mocks.permits.mockResolvedValue(true);
    mocks.preview.mockResolvedValue(rateImpact);
  });

  async function expectDenied() {
    if (throws) {
      await expect(preview(input)).rejects.toThrow('Permission denied:');
    } else {
      const result = await preview(input);
      expect(result).toHaveProperty('permissionError');
      expect(result).not.toHaveProperty('exampleLinePeriodCents');
    }
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.preview).not.toHaveBeenCalled();
  }

  it('refuses an internal user without billing read before accessing client data', async () => {
    // Even service-catalog access is insufficient for this billing preview.
    mocks.permission.mockImplementation(async (_user, resource, action) => resource === 'service' && action === 'read');
    await expectDenied();
    expect(mocks.permission).toHaveBeenCalledWith(mocks.user, 'billing', 'read');
    expect(mocks.knex).not.toHaveBeenCalled();
    expect(mocks.scope).not.toHaveBeenCalled();
  });

  it.each(['client', 'unknown'])('refuses a %s principal even with billing read', async (userType) => {
    mocks.user.user_type = userType;
    await expectDenied();
    expect(mocks.permission).not.toHaveBeenCalled();
    expect(mocks.knex).not.toHaveBeenCalled();
    expect(mocks.scope).not.toHaveBeenCalled();
  });

  it('retains client-scope narrowing for an authorized MSP user', async () => {
    mocks.permits.mockResolvedValue(false);
    await expectDenied();
    expect(mocks.scope).toHaveBeenCalledWith({}, 'tenant-1', mocks.user);
    expect(mocks.permits).toHaveBeenCalledWith('client', input.clientId);
  });

  it.each(['internal', 'service'])('returns the rate impact to an authorized, in-scope %s principal', async (userType) => {
    mocks.user.user_type = userType;
    expect(await preview(input)).toEqual(rateImpact);
    expect(mocks.permission).toHaveBeenCalledWith(mocks.user, 'billing', 'read');
    expect(mocks.permits).toHaveBeenCalledWith('client', input.clientId);
    expect(mocks.preview).toHaveBeenCalledWith({}, {
      tenant: 'tenant-1', clientId: input.clientId, billingCycle: input.billingCycle,
      anchor: expect.any(Object),
    });
  });
});
