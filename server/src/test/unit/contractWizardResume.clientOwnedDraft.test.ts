import { beforeEach, describe, expect, it, vi } from 'vitest';

const createTenantKnex = vi.fn();
const hasPermission = vi.fn();
const fetchDetailedContractLines = vi.fn();
const getContractLineServicesWithConfigurations = vi.fn();

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  withTransaction: async (_knex: unknown, fn: any) => fn(_knex),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (t: string) => conn(t),
  }),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1', tenant: 'tenant-1', user_type: 'internal' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: (...args: any[]) => hasPermission(...args),
}));

// Resume reads the owning client's billing cycle through the client read scope
// and checks the draft client against the actor's client scope; these drafts are
// in scope, so the narrowing is a pass-through over this file's fake knex.
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async () => ({ narrowed: false, apply: (query: unknown) => query }),
    permits: async () => true,
  }),
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  publishNonCatalogWorkflowEvent: vi.fn(async () => undefined),
  publishStoredWorkflowEvent: vi.fn(async () => undefined),
  publishBuiltWorkflowPayload: vi.fn(async () => undefined),
  publishNonCatalogEventByName: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
}));

vi.mock('@shared/workflow/streams/domainEventBuilders/contractEventBuilders', () => ({
  buildContractCreatedPayload: vi.fn(() => ({})),
  buildContractRenewalUpcomingPayload: vi.fn(() => ({})),
  computeContractRenewalUpcoming: vi.fn(() => null),
}));

vi.mock('@alga-psa/billing/repositories/contractLineRepository', () => ({
  fetchDetailedContractLines: (...args: any[]) => fetchDetailedContractLines(...args),
  ensureTemplateLineSnapshot: vi.fn(),
}));

vi.mock('@alga-psa/billing/actions/contractLineServiceActions', () => ({
  getContractLineServicesWithConfigurations: (...args: any[]) =>
    getContractLineServicesWithConfigurations(...args),
  getTemplateLineServicesWithConfigurations: vi.fn(),
}));

vi.mock('@alga-psa/billing/lib/billing/bucketOverlayWrites', () => ({
  upsertBucketOverlayInTransaction: vi.fn(),
}));

vi.mock('@alga-psa/shared/billingClients/contractMonthlyValue', () => ({
  getContractMonthlyFixedValuesByContract: vi.fn(async () => new Map()),
}));

type KnexRow = Record<string, unknown> | null;

function makeKnex(rows: { contracts?: KnexRow; client_contracts?: KnexRow; clients?: KnexRow }) {
  const builderFor = (table: string) => {
    const builder: any = {};
    builder.where = vi.fn(() => builder);
    builder.whereIn = vi.fn(() => builder);
    builder.andWhere = vi.fn((...args: any[]) => {
      if (typeof args[0] === 'function') {
        const whereBuilder = {
          whereNull: vi.fn(() => whereBuilder),
          orWhere: vi.fn(() => whereBuilder),
        };
        args[0](whereBuilder);
      }
      return builder;
    });
    builder.select = vi.fn(async () => []);
    builder.first = vi.fn(async () => {
      if (table === 'contracts') return rows.contracts ?? null;
      if (table === 'client_contracts') return rows.client_contracts ?? null;
      if (table === 'clients' || table === 'clients as c') return rows.clients ?? null;
      return null;
    });
    return builder;
  };

  return vi.fn((table: string) => builderFor(table));
}

describe('contract wizard resume client-owned drafts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hasPermission.mockResolvedValue(true);
  });

  it('T042: resumes a client-owned draft without inferring live assignment status onto the draft header', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Renewal Draft Alpha',
        contract_description: 'Renewal draft',
        owner_client_id: 'client-owned-1',
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-owned-1',
        status: 'renewing',
        start_date: '2026-02-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([]);

    const { getDraftContractForResume } = await import('@alga-psa/billing/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');

    expect(result).toMatchObject({
      contract_id: 'contract-1',
      contract_name: 'Renewal Draft Alpha',
      client_id: 'client-owned-1',
      is_draft: true,
      billing_frequency: 'monthly',
      currency_code: 'USD',
    });
    expect(result.fixed_lines).toEqual([]);
    expect(result.recurring_baseline).toEqual({ monthly_cents: 0 });
    expect(result.product_services).toEqual([]);
    expect(result.hourly_services).toEqual([]);
    expect(result.usage_services).toEqual([]);
  });

  it('preserves non-USD currency and hydrates catalog-priced and explicit-zero products without attaching stale catalog price fields', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-eur-products',
        contract_name: 'EUR Product Draft',
        contract_description: 'Draft with catalog-priced and zero-override products',
        owner_client_id: 'client-eu-1',
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'EUR',
      },
      client_contracts: {
        contract_id: 'contract-eur-products',
        client_id: 'client-eu-1',
        status: 'draft',
        start_date: '2026-03-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
      clients: {
        billing_cycle: 'monthly',
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([
      {
        contract_line_id: 'line-products-1',
        contract_line_name: 'EUR Product Draft - Products',
        contract_line_type: 'Fixed',
        billing_frequency: 'monthly',
        billing_timing: 'arrears',
        cadence_owner: 'client',
        enable_proration: false,
        rate: null,
        location_id: null,
      },
    ]);
    getContractLineServicesWithConfigurations.mockResolvedValue([
      {
        service: {
          service_id: 'prod-eur-catalog',
          service_name: 'Managed Firewall',
          item_kind: 'product',
          default_rate: 9999,
        },
        configuration: {
          config_id: 'cfg-prod-1',
          quantity: 2,
          custom_rate: null,
        },
        typeConfig: {
          pricing_basis: 'unit',
          base_rate: null,
          rate_provenance: 'inherited',
        },
        bucketConfig: null,
      },
      {
        service: {
          service_id: 'prod-eur-zero',
          service_name: 'Complimentary Onboarding Kit',
          item_kind: 'product',
          default_rate: 5000,
        },
        configuration: {
          config_id: 'cfg-prod-2',
          quantity: 3,
          custom_rate: 0,
        },
        typeConfig: {
          pricing_basis: 'unit',
          base_rate: null,
          rate_provenance: 'inherited',
        },
        bucketConfig: null,
      },
    ]);

    const { getDraftContractForResume } = await import('@alga-psa/billing/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-eur-products');

    expect('product_services' in result).toBe(true);
    if (!('product_services' in result)) {
      throw new Error(`Expected resumed draft payload, got error: ${JSON.stringify(result)}`);
    }

    expect(result).toMatchObject({
      contract_id: 'contract-eur-products',
      client_id: 'client-eu-1',
      is_draft: true,
      currency_code: 'EUR',
      billing_frequency: 'monthly',
    });
    expect(result.fixed_lines).toEqual([]);
    expect(result.product_services).toEqual([
      {
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        source_contract_line_id: 'line-products-1',
        service_id: 'prod-eur-catalog',
        service_name: 'Managed Firewall',
        quantity: 2,
        custom_rate: undefined,
      },
      {
        cadence_owner: 'client',
        billing_frequency: 'monthly',
        source_contract_line_id: 'line-products-1',
        service_id: 'prod-eur-zero',
        service_name: 'Complimentary Onboarding Kit',
        quantity: 3,
        custom_rate: 0,
      },
    ]);

    for (const product of result.product_services) {
      expect('currency_rate' in product).toBe(false);
      expect('default_rate' in product).toBe(false);
    }
  });
});
