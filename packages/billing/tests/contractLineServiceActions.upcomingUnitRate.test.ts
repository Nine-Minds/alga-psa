import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  configurationType: 'Fixed',
  typeConfig: {} as Record<string, unknown>,
  resolveUpcomingUnitRate: vi.fn(),
  loadCatalogUnitRates: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: async () => ({ knex: {} }),
  withTransaction: async (_db: unknown, cb: (t: unknown) => unknown) => cb({}),
  tenantDb: () => ({
    tenantJoin: () => undefined,
    table: (table: string) => {
      const rows = table.startsWith('contract_lines')
        ? [{ contract_line_type: mocks.configurationType, contract_id: 'contract-1' }]
        : table.startsWith('contracts')
          ? [{ currency_code: 'USD' }]
          : [];
      const builder: any = {
        where: () => builder,
        select: () => builder,
        first: async () => rows[0],
        then: (onFulfilled: any, onRejected: any) => Promise.resolve(rows).then(onFulfilled, onRejected),
      };
      return builder;
    },
  }),
}));
vi.mock('@alga-psa/auth', () => ({
  withAuth: (fn: any) => (...args: unknown[]) => fn({ user_id: 'user-1' }, { tenant: 'tenant-1' }, ...args),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/auth/lib/catalogCostPolicy', () => ({
  catalogCostPolicyForUser: async () => ({ project: (service: unknown) => service }),
}));
vi.mock('../src/lib/billing/contractLineClientScope', () => ({ assertContractLineClientScope: vi.fn() }));
vi.mock('../src/lib/billing/seatRevisions', () => ({
  resolveUnitPricingViewDate: async ({ asOf }: { asOf: string }) => asOf,
  resolveUpcomingUnitRate: mocks.resolveUpcomingUnitRate,
}));
vi.mock('../src/lib/billing/pricing/loadCatalogUnitRates', () => ({ loadCatalogUnitRates: mocks.loadCatalogUnitRates }));
vi.mock('../src/models/contractLineServiceHourlyConfig', () => ({ default: class {} }));
vi.mock('../src/lib/billing/contractLineServiceRoster', () => ({
  loadContractLineServiceRoster: async () => [{
    service: { service_id: 'svc-1', service_name: 'Seat', item_kind: 'service', default_rate: 5000 },
    configuration: { config_id: 'config-1', configuration_type: mocks.configurationType },
    bucketConfiguration: null,
    quantity: null,
    memberRate: null,
    effectiveHourlyRate: null,
  }],
}));
vi.mock('../src/services/contractLineServiceConfigurationService', () => ({
  ContractLineServiceConfigurationService: class {
    async getConfigurationWithDetails() {
      return { baseConfig: {}, typeConfig: mocks.typeConfig };
    }
  },
}));

import { getContractLineServicesWithConfigurations } from '../src/actions/contractLineServiceActions';

const upcoming = { rateCents: 7500, effectiveDate: '2027-01-01' };
const load = async (effectiveDate?: string) => {
  const result = await getContractLineServicesWithConfigurations('line-1', 'live', effectiveDate);
  if (!Array.isArray(result)) throw new Error('expected services');
  return result[0];
};

describe('getContractLineServicesWithConfigurations upcoming_unit_rate', () => {
  beforeEach(() => {
    mocks.configurationType = 'Fixed';
    mocks.typeConfig = { pricing_basis: 'unit', base_rate: 5000 };
    mocks.loadCatalogUnitRates.mockReset().mockResolvedValue(new Map());
    mocks.resolveUpcomingUnitRate.mockReset().mockResolvedValue(upcoming);
  });

  it('returns it beside typeConfig, never inside', async () => {
    const service = await load('2026-12-15');

    expect(service.upcoming_unit_rate).toEqual(upcoming);
    expect(service.typeConfig).toEqual({ pricing_basis: 'unit', base_rate: 5000 });
    expect(mocks.resolveUpcomingUnitRate).toHaveBeenCalledWith(expect.objectContaining({
      contractLineId: 'line-1', serviceId: 'svc-1', configId: 'config-1', kind: 'service', viewDate: '2026-12-15',
    }));
  });

  it('returns the current catalog price and the upcoming rate together', async () => {
    const catalogRate = { rate_cents: 5000, currency_code: 'USD', as_of: '2026-12-15' };
    mocks.typeConfig = { pricing_basis: 'unit', base_rate: null, price_policy: 'catalog' };
    mocks.loadCatalogUnitRates.mockResolvedValue(new Map([['config-1', catalogRate]]));

    const service = await load('2026-12-15');

    expect(service.catalog_unit_rate).toEqual(catalogRate);
    expect(service.upcoming_unit_rate).toEqual(upcoming);
    expect(service.typeConfig).toEqual(mocks.typeConfig);
  });

  it('omits it for Usage lines', async () => {
    mocks.configurationType = 'Usage';
    expect(await load('2026-12-15')).not.toHaveProperty('upcoming_unit_rate');
    expect(mocks.resolveUpcomingUnitRate).not.toHaveBeenCalled();
  });

  it('omits it for callers that pass no effectiveDate', async () => {
    expect(await load()).not.toHaveProperty('upcoming_unit_rate');
    expect(mocks.resolveUpcomingUnitRate).not.toHaveBeenCalled();
  });
});
