import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  user: { user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' },
  permission: vi.fn(),
  knex: vi.fn(),
  list: vi.fn(),
  count: vi.fn(),
  values: vi.fn(),
}));
vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth: (fn: any) => (...args: any[]) => fn(mocks.user, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: mocks.permission }));
vi.mock('@alga-psa/db', () => ({ createTenantKnex: mocks.knex }));
vi.mock('@alga-psa/shared/billingClients/clientCadenceLineFrequency', () => ({
  listClientCadenceFrequencyMismatches: mocks.list,
  countClientCadenceFrequencyMismatches: mocks.count,
}));
vi.mock('@alga-psa/shared/billingClients/contractMonthlyValue', () => ({
  getContractMonthlyFixedValuesByContract: mocks.values,
}));
import { listContractCadenceFrequencyMismatches } from '../src/actions/contractCadenceFrequencyAudit';

describe('contract frequency audit authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('E2E_AUTH_BYPASS', 'false');
    mocks.user.user_type = 'internal';
    mocks.user.tenant = 'tenant-1';
    mocks.permission.mockResolvedValue(true);
    mocks.knex.mockResolvedValue({ knex: {} });
    mocks.list.mockResolvedValue([]);
    mocks.count.mockResolvedValue(0);
    mocks.values.mockResolvedValue(new Map());
  });

  it.each([undefined, { clientId: 'other-client' }, { contractId: 'other-contract' }])(
    'refuses a portal principal with billing:read before any audit query (%j)', async (filter) => {
      mocks.user.user_type = 'client';
      const result = await listContractCadenceFrequencyMismatches(filter);
      expect(result).toHaveProperty('permissionError');
      expect(mocks.knex).not.toHaveBeenCalled();
      expect(mocks.list).not.toHaveBeenCalled();
      expect(mocks.count).not.toHaveBeenCalled();
    },
  );

  it('refuses a different tenant even under the test permission bypass', async () => {
    vi.stubEnv('E2E_AUTH_BYPASS', 'true');
    mocks.user.tenant = 'other-tenant';
    expect(await listContractCadenceFrequencyMismatches()).toHaveProperty('permissionError');
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it('requires billing read for MSP principals', async () => {
    mocks.permission.mockResolvedValue(false);
    expect(await listContractCadenceFrequencyMismatches()).toHaveProperty('permissionError');
    expect(mocks.knex).not.toHaveBeenCalled();
  });

  it('scopes both queries to the authenticated tenant and pages the rows', async () => {
    await listContractCadenceFrequencyMismatches({ clientId: 'client-1', contractId: 'contract-1', limit: 1000, offset: 5 });
    expect(mocks.list).toHaveBeenCalledWith({}, {
      tenant: 'tenant-1', clientId: 'client-1', contractId: 'contract-1', limit: 100, offset: 5,
    });
    expect(mocks.count).toHaveBeenCalledWith({}, {
      tenant: 'tenant-1', clientId: 'client-1', contractId: 'contract-1',
    });
  });
});

describe('contract frequency audit amounts', () => {
  const row = {
    contract_line_id: 'line-1', contract_id: 'contract-1', contract_line_type: 'Fixed',
    billing_frequency: 'quarterly', client_billing_cycle: 'monthly', custom_rate: 60000,
    line_is_active: true, contract_is_active: true, contract_status: 'active', currency_code: 'USD',
  };

  beforeEach(() => {
    mocks.user.user_type = 'internal';
    mocks.user.tenant = 'tenant-1';
    mocks.permission.mockResolvedValue(true);
    mocks.knex.mockResolvedValue({ knex: {} });
    mocks.count.mockResolvedValue(1);
    mocks.values.mockResolvedValue(new Map([['contract-1', {
      linePeriodCentsByLine: new Map([['line-1', 70000]]),
    }]]));
  });

  it('uses the resolved bundle plus unit total, never the bundle rate alone', async () => {
    mocks.list.mockResolvedValue([row]);
    const result: any = await listContractCadenceFrequencyMismatches();
    expect(mocks.values).toHaveBeenLastCalledWith({}, 'tenant-1', ['contract-1']);
    expect(result.mismatches[0]).toMatchObject({
      periodCents: 70000, billedMonthlyCents: 70000, authoredMonthlyCents: 23333,
    });
  });

  it.each([
    { line_is_active: false }, { contract_is_active: false }, { contract_status: 'draft' },
    { contract_line_type: 'Hourly' }, { contract_line_type: 'Usage' },
  ])('does not assert current charges for an inactive or variable line: %j', async (change) => {
    mocks.list.mockResolvedValue([{ ...row, ...change }]);
    const result: any = await listContractCadenceFrequencyMismatches();
    expect(result.mismatches[0]).toMatchObject({
      periodCents: null, billedMonthlyCents: null, authoredMonthlyCents: null,
    });
  });

  it('leaves an unresolved amount unavailable', async () => {
    mocks.list.mockResolvedValue([row]);
    mocks.values.mockResolvedValue(new Map());
    const result: any = await listContractCadenceFrequencyMismatches();
    expect(result.mismatches[0].periodCents).toBeNull();
  });
});
