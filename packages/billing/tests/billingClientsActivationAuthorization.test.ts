import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: { tenant: 'tenant-1', user_id: 'portal-user', user_type: 'client' as string | undefined },
  database: vi.fn(), transaction: vi.fn(), activate: vi.fn(), update: vi.fn(), complete: vi.fn(),
  // A tenant with no published authorization bundles permits all client IDs.
  permits: vi.fn(async () => true),
  permission: vi.fn(async () => true),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn(state.user, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: state.permission }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: state.database, withTransaction: state.transaction }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({ permits: state.permits }),
}));
vi.mock('@alga-psa/shared/billingClients', async (original) => ({
  ...await original<any>(), activateClientContractAssignment: state.activate, updateClientContractAssignment: state.update,
}));
vi.mock('../src/services/renewalActivationService', () => ({
  completeRenewalActivation: state.complete, describeRenewalActivationRefusal: () => null,
}));
import { activateClientContractForBilling, updateClientContractForBilling } from '../src/actions/billingClientsActions';

const paths = [
  { name: 'Set to Active', run: () => activateClientContractForBilling('renewal-assignment') },
  { name: 'generic assignment update', run: () => updateClientContractForBilling('renewal-assignment', {
    is_active: true, start_date: '2027-01-01',
  }) },
];

describe('assignment activation principal gate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.user = { tenant: 'tenant-1', user_id: 'portal-user', user_type: 'client' };
  });

  it.each(paths)('refuses portal client:update with no bundles through $name before any writes', async ({ run }) => {
    expect(await run()).toHaveProperty('permissionError');
    expect(state.database).not.toHaveBeenCalled();
    expect(state.transaction).not.toHaveBeenCalled();
    expect(state.update).not.toHaveBeenCalled();
    expect(state.activate).not.toHaveBeenCalled();
    expect(state.complete).not.toHaveBeenCalled();
  });

  it.each(paths)('refuses a mismatched tenant through $name', async ({ run }) => {
    state.user = { tenant: 'tenant-2', user_id: 'msp-user', user_type: 'internal' };
    expect(await run()).toHaveProperty('permissionError');
    expect(state.database).not.toHaveBeenCalled();
  });

  it.each(paths)('still requires client:update for an MSP through $name', async ({ run }) => {
    state.user.user_type = 'internal';
    state.permission.mockResolvedValueOnce(false);
    expect(await run()).toHaveProperty('permissionError');
    expect(state.permission).toHaveBeenCalledWith(state.user, 'client', 'update');
    expect(state.database).not.toHaveBeenCalled();
  });
});
