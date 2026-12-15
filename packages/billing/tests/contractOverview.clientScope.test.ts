import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' },
  knex: {},
  table: vi.fn(),
  permission: vi.fn(),
  scope: vi.fn(),
  permits: vi.fn(),
  cycle: vi.fn(),
  trace: vi.fn(),
}));
vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: mocks.knex }),
  tenantDb: () => ({ table: mocks.table, tenantJoin: vi.fn() }),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (action: any) => (...args: any[]) => action(mocks.user, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: mocks.scope,
}));
vi.mock('@alga-psa/shared/billingClients/clientCadenceLineFrequency', () => ({
  getClientBillingCycle: mocks.cycle,
}));
vi.mock('@alga-psa/shared/billingClients/contractBillingTrace', () => ({
  loadContractBillingTrace: mocks.trace,
}));

import { getContractOverview } from '../src/actions/contractActions';

describe('contract overview client scope', () => {
  let template: boolean;
  beforeEach(() => {
    vi.clearAllMocks();
    template = false;
    mocks.permission.mockResolvedValue(true);
    mocks.scope.mockResolvedValue({ permits: mocks.permits });
    mocks.permits.mockResolvedValue(true);
    mocks.cycle.mockImplementation(async (_knex, _tenant, clientId) => clientId ? 'monthly' : null);
    mocks.trace.mockResolvedValue({ contractId: 'contract-1' });
    mocks.table.mockImplementation((table: string) => {
      const query: any = {
        where: vi.fn(() => query), select: vi.fn(() => query), orderBy: vi.fn(() => query),
        first: vi.fn(async () => table === 'contract_templates'
          ? (template ? { currency_code: 'USD' } : undefined)
          : { currency_code: 'USD', owner_client_id: 'owner-client' }),
        then: (resolve: any) => resolve([]),
      };
      return query;
    });
  });

  it('refuses an out-of-scope owner before reading lines, cycle or billing trace', async () => {
    mocks.permits.mockResolvedValue(false);
    expect(await getContractOverview('contract-1')).toHaveProperty('permissionError');
    expect(mocks.scope).toHaveBeenCalledWith(mocks.knex, 'tenant-1', mocks.user);
    expect(mocks.permits).toHaveBeenCalledWith('client', 'owner-client');
    expect(mocks.table.mock.calls.map(([table]) => table)).toEqual(['contract_templates', 'contracts']);
    expect(mocks.cycle).not.toHaveBeenCalled();
    expect(mocks.trace).not.toHaveBeenCalled();
  });

  it('returns the cycle and trace for an authorized owner', async () => {
    expect(await getContractOverview('contract-1')).toMatchObject({
      clientId: 'owner-client', clientBillingCycle: 'monthly', billingTrace: { contractId: 'contract-1' },
    });
    expect(mocks.permits).toHaveBeenCalledWith('client', 'owner-client');
    expect(mocks.cycle).toHaveBeenCalledWith(mocks.knex, 'tenant-1', 'owner-client');
    expect(mocks.trace).toHaveBeenCalledWith(mocks.knex, 'tenant-1', { contractId: 'contract-1' });
  });

  it('retains template overviews without an owning client', async () => {
    template = true;
    expect(await getContractOverview('template-1')).toMatchObject({ clientId: null, clientBillingCycle: null, billingTrace: null });
    expect(mocks.scope).not.toHaveBeenCalled();
    expect(mocks.trace).not.toHaveBeenCalled();
  });

  it('still requires billing read before any contract lookup', async () => {
    mocks.permission.mockResolvedValue(false);
    expect(await getContractOverview('contract-1')).toHaveProperty('permissionError');
    expect(mocks.table).not.toHaveBeenCalled();
    expect(mocks.scope).not.toHaveBeenCalled();
  });
});
