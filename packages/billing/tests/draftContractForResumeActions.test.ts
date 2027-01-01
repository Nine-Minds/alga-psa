import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { hasPermission } from '@alga-psa/auth/rbac';

// Read, not imported: a static JSON import from server/ records a
// @alga-psa/billing -> server project edge and closes a dependency cycle.
const frContracts = JSON.parse(
  readFileSync(path.resolve(__dirname, '../../../server/public/locales/fr/msp/contracts.json'), 'utf8'),
);

vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async (_locale: unknown, namespace: string) => {
    const { createInstance } = await import('i18next');
    const i18n = createInstance();
    await i18n.init({
      lng: 'fr',
      defaultNS: namespace,
      resources: { fr: { 'msp/contracts': frContracts } },
      interpolation: { escapeValue: false },
    });
    return { t: i18n.t.bind(i18n) };
  },
}));

const createTenantKnex = vi.fn();

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: (...args: any[]) => createTenantKnex(...args),
  withTransaction: async (_knex: unknown, fn: any) => fn(_knex),
  tenantDb: (conn: any, _tenant: string) => ({
    table: (table: string) => conn(table),
    unscoped: (table: string) => conn(table),
  }),
}));

vi.mock('@alga-psa/auth/withAuth', () => ({
  withAuth:
    (fn: any) =>
    (...args: any[]) =>
      fn({ user_id: 'user-1', user_type: 'internal', tenant: 'tenant-1' }, { tenant: 'tenant-1' }, ...args),
}));

vi.mock('@alga-psa/auth/getCurrentUser', () => ({
  getCurrentUser: vi.fn(async () => ({
    id: 'user-1',
    tenant: 'tenant-1',
    roles: [],
  })),
}));

vi.mock('@alga-psa/auth/rbac', () => ({
  hasPermission: vi.fn(() => true),
}));

// Resume reads the draft client's record (the recurring baseline values the
// draft against its billing cycle), so it checks the actor's client scope and
// reads through the client read scope. The narrowing itself belongs to the
// authorization package's own tests; here it is a pass-through so the fake
// knex answers the query.
const clientScopePermits = vi.fn(async () => true);
vi.mock('@alga-psa/authorization/clientScopeAuthorization', () => ({
  createClientScopeContext: async () => ({
    narrowing: async () => ({ narrowed: false, apply: (query: unknown) => query }),
    permits: (...args: any[]) => (clientScopePermits as any)(...args),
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

vi.mock('@alga-psa/workflow-streams/domainEventBuilders/contractEventBuilders', () => ({
  buildContractCreatedPayload: vi.fn(() => ({})),
  buildContractRenewalUpcomingPayload: vi.fn(() => ({})),
  computeContractRenewalUpcoming: vi.fn(() => null),
}));

const getContractMonthlyFixedValuesByContract = vi.fn(async () => new Map<string, { monthlyValueCents: number }>());
vi.mock('@alga-psa/shared/billingClients/contractMonthlyValue', () => ({
  getContractMonthlyFixedValuesByContract: (...args: any[]) => (getContractMonthlyFixedValuesByContract as any)(...args),
}));

const fetchDetailedContractLines = vi.fn();
vi.mock('../src/repositories/contractLineRepository', () => ({
  fetchDetailedContractLines: (...args: any[]) => fetchDetailedContractLines(...args),
  ensureTemplateLineSnapshot: vi.fn(),
}));

const getContractLineServicesWithConfigurations = vi.fn();
const getTemplateLineServicesWithConfigurations = vi.fn();
vi.mock('../src/actions/contractLineServiceActions', () => ({
  getContractLineServicesWithConfigurations: (...args: any[]) =>
    getContractLineServicesWithConfigurations(...args),
  getTemplateLineServicesWithConfigurations: (...args: any[]) =>
    getTemplateLineServicesWithConfigurations(...args),
}));

vi.mock('../src/actions/bucketOverlayActions', () => ({
  upsertBucketOverlayInTransaction: vi.fn(),
}));

const createClientContractAssignmentMock = vi.fn(async (_trx: unknown, _tenant: string, input: any) => ({
  client_contract_id: 'cc-1',
  ...input,
}));
const resolveClientContractCurrencyMock = vi.fn(async () => 'USD');
vi.mock('@alga-psa/shared/billingClients', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createClientContractAssignment: (...args: any[]) => (createClientContractAssignmentMock as any)(...args),
    resolveClientContractCurrency: (...args: any[]) => (resolveClientContractCurrencyMock as any)(...args),
  };
});

type KnexRow = Record<string, unknown> | null;

const makeKnex = (rows: {
  contracts?: KnexRow;
  client_contracts?: KnexRow;
  contract_templates?: KnexRow;
  contract_template_lines?: Array<{ template_line_id: string }>;
  service_catalog_mode_defaults?: Array<{ service_id: string; rate: number }>;
  contract_line_prepaid_blocks?: Array<Record<string, unknown>>;
}) => {
  const builderFor = (table: string) => {
    const builder: any = {};
    let modeDefaultFilter: { serviceIds?: string[]; billingMode?: string; currencyCode?: string } = {};
    builder.where = vi.fn(() => builder);
    builder.orderBy = vi.fn(() => builder);
    builder.whereIn = vi.fn((column: string, values: string[]) => {
      if (table === 'service_catalog_mode_defaults' && column === 'service_id') {
        modeDefaultFilter = { ...modeDefaultFilter, serviceIds: values };
      }
      return builder;
    });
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
    builder.pluck = vi.fn(async () => []);
    builder.select = vi.fn(async () => {
      if (table === 'contract_line_prepaid_blocks') {
        return rows.contract_line_prepaid_blocks ?? [];
      }
      if (table === 'contract_template_lines') return rows.contract_template_lines ?? [];
      if (table !== 'service_catalog_mode_defaults') {
        return [];
      }
      const rowsForModeDefaults = rows.service_catalog_mode_defaults ?? [];
      return rowsForModeDefaults.filter((row) => {
        if (modeDefaultFilter.serviceIds && !modeDefaultFilter.serviceIds.includes(row.service_id)) {
          return false;
        }
        return true;
      });
    });
    builder.first = vi.fn(async () => {
      if (table === 'contracts') return rows.contracts ?? null;
      if (table === 'client_contracts') return rows.client_contracts ?? null;
      if (table === 'contract_templates') return rows.contract_templates ?? null;
      return null;
    });
    builder.where = vi.fn((conditions?: Record<string, unknown>) => {
      if (table === 'service_catalog_mode_defaults' && conditions) {
        modeDefaultFilter = {
          ...modeDefaultFilter,
          billingMode: typeof conditions.billing_mode === 'string' ? conditions.billing_mode : modeDefaultFilter.billingMode,
          currencyCode:
            typeof conditions.currency_code === 'string' ? conditions.currency_code : modeDefaultFilter.currencyCode,
        };
      }
      return builder;
    });
    return builder;
  };

  const knex: any = vi.fn((table: string) => builderFor(table));
  knex.raw = vi.fn();
  return knex;
};

describe('getDraftContractForResume action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockReturnValue(true);
  });

  it('returns complete wizard data for a draft (T027)', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Draft Alpha',
        contract_description: 'Desc',
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-1',
        start_date: '2026-01-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([]);

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');

    expect(result).toMatchObject({
      contract_id: 'contract-1',
      is_draft: true,
      client_id: 'client-1',
      contract_name: 'Draft Alpha',
      billing_frequency: 'monthly',
      currency_code: 'USD',
    });
    expect(Array.isArray(result.fixed_lines)).toBe(true);
    expect(Array.isArray(result.product_services)).toBe(true);
    expect(Array.isArray(result.hourly_services)).toBe(true);
    expect(Array.isArray(result.usage_services)).toBe(true);
  });

  it('includes contract lines (T028)', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Draft Alpha',
        contract_description: null,
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-1',
        start_date: '2026-01-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([
      {
        contract_line_id: 'line-1',
        contract_line_type: 'Fixed',
        // Rates are stored in cents in the database.
        rate: 1000,
        enable_proration: false,
        billing_frequency: 'monthly',
      },
    ]);
    getContractLineServicesWithConfigurations.mockResolvedValue([
      {
        service: { service_id: 'svc-1', service_name: 'Service 1', item_kind: 'service' },
        configuration: { quantity: 2 },
        bucketConfig: null,
      },
      {
        service: { service_id: 'svc-seat', service_name: 'Seat Service', item_kind: 'service' },
        configuration: { quantity: 12, configuration_type: 'Fixed' },
        typeConfig: { pricing_basis: 'unit', base_rate: 2500 },
        bucketConfig: null,
      },
    ]);

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');

    expect(result.fixed_lines).toHaveLength(1);
    expect(result.fixed_lines[0].base_rate).toBe(1000);
    // The stored basis and unit rate round-trip, so a per-seat service does not
    // resume as a bundle allocation.
    expect(result.fixed_lines[0].services).toEqual([
      {
        service_id: 'svc-1',
        service_name: 'Service 1',
        quantity: 2,
        pricing_basis: 'bundle',
        unit_rate: undefined,
        bucket_overlay: undefined,
      },
      {
        service_id: 'svc-seat',
        service_name: 'Seat Service',
        quantity: 12,
        pricing_basis: 'unit',
        unit_rate: 2500,
        bucket_overlay: undefined,
      },
    ]);
  });

  it('returns cadence_owner from recurring draft lines and defaults missing values to client', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Draft Alpha',
        contract_description: null,
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-1',
        start_date: '2026-01-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([
      {
        contract_line_id: 'fixed-1',
        contract_line_type: 'Fixed',
        rate: 1000,
        enable_proration: false,
        billing_frequency: 'monthly',
        cadence_owner: 'contract',
      },
      {
        contract_line_id: 'hourly-1',
        contract_line_type: 'Hourly',
        billing_frequency: 'monthly',
        // A stored mix of cadence owners is not representable by the wizard and is refused, so lines agree.
        cadence_owner: 'contract',
      },
    ]);

    getContractLineServicesWithConfigurations.mockImplementation(async (lineId: string) => {
      if (lineId === 'fixed-1') {
        return [
          {
            service: { service_id: 'svc-fixed', service_name: 'Fixed Service', item_kind: 'service' },
            configuration: { quantity: 1 },
            bucketConfig: null,
          },
        ];
      }

      if (lineId === 'hourly-1') {
        return [
          {
            service: { service_id: 'svc-hourly', service_name: 'Hourly Service', item_kind: 'service' },
            configuration: {},
            typeConfig: {
              hourly_rate: 12500,
              minimum_billable_time: 15,
              round_up_to_nearest: 5,
            },
            bucketConfig: null,
          },
        ];
      }

      return [];
    });

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');

    expect(result.cadence_owner).toBe('contract');
  });

  it('returns partial-period defaults alongside cadence_owner when resuming a recurring draft', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Draft Alpha',
        contract_description: null,
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-1',
        start_date: '2026-01-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([
      {
        contract_line_id: 'fixed-1',
        contract_line_type: 'Fixed',
        rate: 1000,
        enable_proration: true,
        billing_frequency: 'monthly',
        cadence_owner: 'contract',
      },
    ]);

    getContractLineServicesWithConfigurations.mockResolvedValue([
      {
        service: { service_id: 'svc-fixed', service_name: 'Fixed Service', item_kind: 'service' },
        configuration: { quantity: 1 },
        bucketConfig: null,
      },
    ]);

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');

    expect(result).toMatchObject({
      cadence_owner: 'contract',
      enable_proration: true,
    });
    expect(result.fixed_lines[0]).toMatchObject({ base_rate: 1000, enable_proration: true });
  });

  it('includes service configurations (T029)', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Draft Alpha',
        contract_description: null,
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-1',
        start_date: '2026-01-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([
      {
        contract_line_id: 'fixed-1',
        contract_line_type: 'Fixed',
        // Rates are stored in cents in the database.
        rate: 2500,
        enable_proration: true,
        billing_frequency: 'monthly',
      },
      {
        contract_line_id: 'hourly-1',
        contract_line_type: 'Hourly',
        billing_frequency: 'monthly',
      },
      {
        contract_line_id: 'usage-1',
        contract_line_type: 'Usage',
        billing_frequency: 'monthly',
      },
    ]);

    getContractLineServicesWithConfigurations.mockImplementation(async (lineId: string) => {
      if (lineId === 'fixed-1') {
        return [
          {
            service: { service_id: 'svc-fixed', service_name: 'Fixed Service', item_kind: 'service' },
            configuration: { quantity: 1 },
            bucketConfig: {
              total_minutes: 120,
              overage_rate: 1500,
              allow_rollover: true,
              billing_period: 'weekly',
            },
          },
        ];
      }
      if (lineId === 'hourly-1') {
        return [
          {
            service: { service_id: 'svc-hourly', service_name: 'Hourly Service', item_kind: 'service' },
            configuration: {},
            typeConfig: {
              hourly_rate: 12500,
              minimum_billable_time: 15,
              round_up_to_nearest: 5,
            },
            bucketConfig: {
              total_minutes: 60,
              overage_rate: 2000,
              allow_rollover: false,
              billing_period: 'monthly',
            },
          },
        ];
      }
      if (lineId === 'usage-1') {
        return [
          {
            service: { service_id: 'svc-usage', service_name: 'Usage Service', item_kind: 'service', unit_of_measure: 'seat' },
            configuration: {},
            typeConfig: {
              base_rate: 300,
              unit_of_measure: 'seat',
              enable_tiered_pricing: false,
            },
            bucketConfig: {
              total_minutes: 30,
              overage_rate: 2500,
              allow_rollover: true,
              billing_period: 'monthly',
            },
          },
        ];
      }

      return [];
    });

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');

    expect(result.fixed_lines[0].base_rate).toBe(2500);
    expect(result.fixed_lines[0].services[0]?.bucket_overlay).toEqual({
      total_minutes: 120,
      overage_rate: 1500,
      allow_rollover: true,
      billing_period: 'weekly',
    });

    expect(result.hourly_services[0]).toMatchObject({
      service_id: 'svc-hourly',
      hourly_rate: 12500,
      bucket_overlay: {
        total_minutes: 60,
        overage_rate: 2000,
        allow_rollover: false,
        billing_period: 'monthly',
      },
    });

    expect(result.minimum_billable_time).toBe(15);
    expect(result.round_up_to_nearest).toBe(5);

    expect(result.usage_services[0]).toMatchObject({
      service_id: 'svc-usage',
      unit_rate: 300,
      unit_of_measure: 'seat',
      bucket_overlay: {
        total_minutes: 30,
        overage_rate: 2500,
        allow_rollover: true,
        billing_period: 'monthly',
      },
    });
  });

  // The resumed minimum/rounding must be the ones the line bills under:
  // resolveHourlyMinutes (line value first, an explicit 0 included), not the
  // per-service copy alone. That the line's columns actually reach this action
  // is covered by contractLineDetailedHourlyTermsProjection.test.ts — the
  // repository is mocked here.
  it.each([
    {
      name: 'a line set to 0/0 over services carrying 15/15',
      line: { minimum_billable_time: 0, round_up_to_nearest: 0 },
      service: { minimum_billable_time: 15, round_up_to_nearest: 15 },
      expected: { minimum: 0 as number | undefined, roundUp: 0 as number | undefined },
    },
    {
      name: 'the per-service 30/10 when the line carries none',
      line: { minimum_billable_time: null, round_up_to_nearest: null },
      service: { minimum_billable_time: 30, round_up_to_nearest: 10 },
      expected: { minimum: 30, roundUp: 10 },
    },
    {
      // Neither side states a term: the field stays unset so the wizard shows
      // the authoring default and finishing cannot quietly turn the line into
      // "no minimum, no rounding" (raw minutes).
      name: 'a line and services that both state nothing as unset, not as 0',
      line: { minimum_billable_time: null, round_up_to_nearest: null },
      service: { minimum_billable_time: null, round_up_to_nearest: null },
      expected: { minimum: undefined, roundUp: undefined },
    },
  ])('resumes $name', async ({ line, service, expected }) => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Draft Alpha',
        contract_description: null,
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-1',
        start_date: '2026-01-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([
      {
        contract_line_id: 'hourly-1',
        contract_line_type: 'Hourly',
        billing_frequency: 'monthly',
        ...line,
      },
    ]);
    getContractLineServicesWithConfigurations.mockResolvedValue([
      {
        service: { service_id: 'svc-hourly', service_name: 'Hourly Service', item_kind: 'service' },
        configuration: {},
        typeConfig: { hourly_rate: 12500, ...service },
        bucketConfig: null,
      },
    ]);

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');

    expect(result.minimum_billable_time).toBe(expected.minimum);
    expect(result.round_up_to_nearest).toBe(expected.roundUp);
  });

  it('T026: resume preserves decoupled selections and mode-default prefills when stored rates are empty', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Draft Alpha',
        contract_description: null,
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-1',
        start_date: '2026-01-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
      service_catalog_mode_defaults: [
        { service_id: 'svc-hourly', rate: 10100 },
        { service_id: 'svc-usage', rate: 575 },
      ],
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([
      {
        contract_line_id: 'hourly-1',
        contract_line_type: 'Hourly',
        billing_frequency: 'monthly',
      },
      {
        contract_line_id: 'usage-1',
        contract_line_type: 'Usage',
        billing_frequency: 'monthly',
      },
    ]);

    getContractLineServicesWithConfigurations.mockImplementation(async (lineId: string) => {
      if (lineId === 'hourly-1') {
        return [
          {
            service: {
              service_id: 'svc-hourly',
              service_name: 'Hourly Service',
              item_kind: 'service',
              default_rate: 9200,
            },
            configuration: { custom_rate: 0 },
            typeConfig: {
              hourly_rate: 0,
              minimum_billable_time: 15,
              round_up_to_nearest: 5,
            },
            bucketConfig: null,
          },
        ];
      }
      if (lineId === 'usage-1') {
        return [
          {
            service: {
              service_id: 'svc-usage',
              service_name: 'Usage Service',
              item_kind: 'service',
              default_rate: 375,
              unit_of_measure: 'seat',
            },
            configuration: { custom_rate: 0 },
            typeConfig: {
              base_rate: 0,
              unit_of_measure: 'seat',
              enable_tiered_pricing: false,
            },
            bucketConfig: null,
          },
        ];
      }

      return [];
    });

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');

    expect(result.hourly_services[0]).toMatchObject({
      service_id: 'svc-hourly',
      hourly_rate: 10100,
      follows_catalog_hourly_rate: false,
    });
    expect(result.usage_services[0]).toMatchObject({
      service_id: 'svc-usage',
      unit_rate: 575,
    });

    const legacyRows = await getContractLineServicesWithConfigurations('hourly-1');
    getContractLineServicesWithConfigurations.mockResolvedValueOnce(legacyRows.map((row: any) => ({
      ...row,
      typeConfig: { ...row.typeConfig, hourly_rate_explicit_zero: true },
    })));
    const explicit = await getDraftContractForResume('contract-1');
    expect(explicit.hourly_services[0]).toMatchObject({
      hourly_rate: 0,
      follows_catalog_hourly_rate: false,
    });
  });

  // The flattened template snapshot (getContractTemplateSnapshotForClientWizard) was removed:
  // creating from a template now clones every line on the server (see
  // server/src/test/integration/createContractFromTemplate.integration.test.ts), so the
  // snapshot's rate-fallback / bucket-overlay / cadence_owner behaviours have no unit here.

  it('throws error if contract is not a draft (T030)', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Active Contract',
        status: 'active',
      },
      client_contracts: null,
    });
    createTenantKnex.mockResolvedValue({ knex });

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    await expect(getDraftContractForResume('contract-1')).resolves.toEqual({
      actionError: 'Contract is not a draft',
      messageKey: 'msp/contracts:errors.wizard.notDraft',
    });
  });

  // A renewal draft is a clone of the live contract it renews. Finish Setup deletes every line
  // and rebuilds the draft from the wizard's smaller model (and re-clones the template for a
  // template-derived draft), which would silently drop usage tiers, the Prepaid Block overlay
  // and negotiated rates. The wizard refuses it instead; the contract page is where it is
  // reviewed and activated.
  it('refuses to resume a renewal draft in the wizard', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'renewal-draft-1',
        contract_name: 'Gold Support (Renewal Draft)',
        contract_description: null,
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
        renewal_of_contract_id: 'contract-1',
      },
      client_contracts: {
        contract_id: 'renewal-draft-1',
        client_id: 'client-1',
        start_date: '2027-01-01T00:00:00.000Z',
        end_date: '2027-12-31T00:00:00.000Z',
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
    });
    createTenantKnex.mockResolvedValue({ knex });
    fetchDetailedContractLines.mockResolvedValue([]);

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    await expect(getDraftContractForResume('renewal-draft-1')).resolves.toMatchObject({
      messageKey: 'msp/contracts:errors.wizard.renewalDraftNotResumable',
    });
    // Refused before it reads any line: nothing can be rebuilt from it.
    expect(fetchDetailedContractLines).not.toHaveBeenCalled();
  });

  it('user without contract create permission cannot resume drafts (T063)', async () => {
    vi.mocked(hasPermission).mockImplementation((_user, _domain, action) => action !== 'create');
    createTenantKnex.mockResolvedValue({ knex: makeKnex({ contracts: null, client_contracts: null }) });

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    await expect(getDraftContractForResume('contract-1')).resolves.toMatchObject({
      permissionError: 'Permission denied: Cannot resume billing contracts',
    });
  });
});

describe('getDraftContractForResume: template hourly terms', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockReturnValue(true);
    createTenantKnex.mockResolvedValue({ knex: makeKnex({
      contracts: {
        contract_id: 'contract-1', contract_name: 'Template draft', status: 'draft',
        billing_frequency: 'monthly', currency_code: 'USD',
      },
      client_contracts: {
        client_id: 'client-1', start_date: '2026-01-01', template_contract_id: 'template-1',
      },
      contract_template_lines: [{ template_line_id: 'template-hourly' }],
    }) });
  });

  /**
   * Members carry an Hourly configuration unless the case says
   * `configuration_type: 'Bucket'` — a standalone time pool attached to the
   * hourly line, whose own config states nothing about the two terms.
   */
  const arrange = (line: Record<string, unknown>, members: Array<Record<string, unknown>>) => {
    fetchDetailedContractLines.mockResolvedValue([{
      contract_line_id: 'hourly-1', contract_line_name: 'Support',
      contract_line_type: 'Hourly', billing_frequency: 'monthly', ...line,
    }]);
    getContractLineServicesWithConfigurations.mockResolvedValue(members.map((member, index) => {
      const { configuration_type = 'Hourly', ...terms } = member;
      return {
        service: { service_id: `svc-${index}`, service_name: `Service ${index}`, item_kind: 'service' },
        configuration: { configuration_type },
        typeConfig: configuration_type === 'Bucket'
          ? { total_minutes: 600, overage_rate: 15000, allow_rollover: false }
          : { hourly_rate: 12500, ...terms },
        bucketConfig: null,
      };
    }));
  };

  it.each([
    { minimum_billable_time: 30, round_up_to_nearest: 10 },
    { minimum_billable_time: 0, round_up_to_nearest: 0 },
  ])('preserves line overrides $minimum_billable_time/$round_up_to_nearest despite differing services', async (terms) => {
    arrange(terms, [
      { minimum_billable_time: 15, round_up_to_nearest: 15 },
      { minimum_billable_time: 60, round_up_to_nearest: 20 },
    ]);
    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = await getDraftContractForResume('contract-1');
    expect(result).toMatchObject({ template_lines: [{ template_line_id: 'template-hourly', ...terms }] });
  });

  it('preserves equal inherited terms when the line has no values', async () => {
    const terms = { minimum_billable_time: 30, round_up_to_nearest: 10 };
    arrange({ minimum_billable_time: null, round_up_to_nearest: null }, [terms, terms]);
    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    expect(await getDraftContractForResume('contract-1')).toMatchObject({ template_lines: [terms] });
  });

  it.each(['minimum_billable_time', 'round_up_to_nearest'])(
    'rejects differing inherited %s instead of keeping the last member', async (field) => {
      arrange({ minimum_billable_time: null, round_up_to_nearest: null }, [
        { minimum_billable_time: 15, round_up_to_nearest: 15 },
        { minimum_billable_time: 15, round_up_to_nearest: 15, [field]: 30 },
      ]);
      const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
      const result = await getDraftContractForResume('contract-1');
      expect(result).toMatchObject({
        messageKey: 'msp/contracts:errors.wizard.resumeHourlyTermsVaryByService',
        messageParams: { lineName: 'Support' },
        actionError: expect.stringContaining('Support'),
      });
      // Exercise the withAuth localization boundary with the checked-in French
      // catalog: only the customer's line name may remain untranslated.
      const { localizeActionError } = await import('../../auth/src/lib/localizeActionError');
      const localized = await localizeActionError(result);
      expect(localized.actionError).toBe(
        "Ce brouillon ne peut pas être repris dans l'assistant sans modifier sa tarification : le minimum de temps facturable ou l'arrondi varie selon le service sur la ligne « Support ».",
      );
    },
  );

  it('keeps line terms even without service configurations', async () => {
    arrange({ minimum_billable_time: 30, round_up_to_nearest: 0 }, []);
    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    expect(await getDraftContractForResume('contract-1')).toMatchObject({
      template_lines: [{ minimum_billable_time: 30, round_up_to_nearest: 0 }],
    });
  });

  it('resumes an hourly line whose other member is a standalone time pool', async () => {
    // A Bucket member has no hourly terms at all; counting it as "0 minutes"
    // would make an unvarying line look mixed and block the resume outright.
    arrange({ minimum_billable_time: null, round_up_to_nearest: null }, [
      { minimum_billable_time: 15, round_up_to_nearest: 15 },
      { configuration_type: 'Bucket' },
    ]);
    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    expect(await getDraftContractForResume('contract-1')).toMatchObject({
      template_lines: [{ minimum_billable_time: 15, round_up_to_nearest: 15 }],
    });
  });

  it('refuses when two hourly members disagree even beside a time pool', async () => {
    arrange({ minimum_billable_time: null, round_up_to_nearest: null }, [
      { minimum_billable_time: 15, round_up_to_nearest: 15 },
      { configuration_type: 'Bucket' },
      { minimum_billable_time: 30, round_up_to_nearest: 15 },
    ]);
    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    expect(await getDraftContractForResume('contract-1')).toMatchObject({
      messageKey: 'msp/contracts:errors.wizard.resumeHourlyTermsVaryByService',
    });
  });
});

describe('getDraftContractForResume: per-line fixed pricing and fidelity', () => {
  const draftKnex = (prepaidBlocks?: Array<Record<string, unknown>>) =>
    makeKnex({
      contracts: {
        contract_id: 'contract-1',
        contract_name: 'Draft Beta',
        contract_description: null,
        status: 'draft',
        billing_frequency: 'monthly',
        currency_code: 'USD',
      },
      client_contracts: {
        contract_id: 'contract-1',
        client_id: 'client-1',
        start_date: '2026-01-01T00:00:00.000Z',
        end_date: null,
        po_required: false,
        po_number: null,
        po_amount: null,
        template_contract_id: null,
      },
      contract_line_prepaid_blocks: prepaidBlocks,
    });

  const member = (id: string, extra: Record<string, unknown> = {}) => ({
    service: { service_id: id, service_name: `Svc ${id}`, item_kind: 'service' },
    configuration: { quantity: 1 },
    bucketConfig: null,
    ...extra,
  });

  const arrange = (
    lines: any[],
    membersByLine: Record<string, any[]>,
    prepaidBlocks?: Array<Record<string, unknown>>,
  ) => {
    createTenantKnex.mockResolvedValue({ knex: draftKnex(prepaidBlocks) });
    fetchDetailedContractLines.mockResolvedValue(lines);
    getContractLineServicesWithConfigurations.mockImplementation(async (lineId: string) => membersByLine[lineId] ?? []);
  };

  const resume = async () => {
    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    return (await getDraftContractForResume('contract-1')) as any;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockReturnValue(true);
  });

  it('1: two bundle fixed lines resume as two lines with their own rate, members, frequency and proration', async () => {
    arrange(
      [
        { contract_line_id: 'l1', contract_line_name: 'Core', contract_line_type: 'Fixed', rate: 300000, enable_proration: true, billing_frequency: 'monthly' },
        { contract_line_id: 'l2', contract_line_name: 'Annual extras', contract_line_type: 'Fixed', rate: 105000, enable_proration: false, billing_frequency: 'annually' },
      ],
      { l1: [member('A'), member('B')], l2: [member('C')] },
    );
    getContractMonthlyFixedValuesByContract.mockResolvedValue(new Map([['contract-1', { monthlyValueCents: 308750 }]]));
    const result = await resume();

    expect(result.fixed_lines).toHaveLength(2);
    expect(result.fixed_lines[0]).toMatchObject({ contract_line_name: 'Core', base_rate: 300000, billing_frequency: 'monthly', enable_proration: true });
    expect(result.fixed_lines[0].services.map((s: any) => s.service_id)).toEqual(['A', 'B']);
    expect(result.fixed_lines[1]).toMatchObject({ contract_line_name: 'Annual extras', base_rate: 105000, billing_frequency: 'annually', enable_proration: false });
    expect(result.fixed_lines[1].services.map((s: any) => s.service_id)).toEqual(['C']);
    expect(result.recurring_baseline).toEqual({ monthly_cents: 308750 });
  });

  it('2: a service-less custom fixed line resumes with services [] and its base rate', async () => {
    arrange(
      [{ contract_line_id: 'c1', contract_line_name: 'Custom retainer', contract_line_type: 'Fixed', rate: 70000, enable_proration: false, billing_frequency: 'monthly' }],
      { c1: [] },
    );
    const result = await resume();
    expect(result.fixed_lines).toHaveLength(1);
    expect(result.fixed_lines[0]).toMatchObject({ contract_line_name: 'Custom retainer', services: [], base_rate: 70000 });
  });

  it('3: a unit + bundle mixed line keeps basis, quantity and unit rate per member, and base rate per line', async () => {
    arrange(
      [
        { contract_line_id: 'm1', contract_line_name: 'Mixed', contract_line_type: 'Fixed', rate: 50000, enable_proration: false, billing_frequency: 'monthly' },
        { contract_line_id: 'm2', contract_line_name: 'Other', contract_line_type: 'Fixed', rate: 20000, enable_proration: false, billing_frequency: 'monthly' },
      ],
      {
        m1: [
          member('seat', { configuration: { quantity: 5, configuration_type: 'Fixed' }, typeConfig: { pricing_basis: 'unit', base_rate: 15000 } }),
          member('bundle'),
        ],
        m2: [member('other')],
      },
    );
    const result = await resume();
    expect(result.fixed_lines).toHaveLength(2);
    expect(result.fixed_lines[0].base_rate).toBe(50000);
    expect(result.fixed_lines[0].services).toMatchObject([
      { service_id: 'seat', pricing_basis: 'unit', quantity: 5, unit_rate: 15000 },
      { service_id: 'bundle', pricing_basis: 'bundle', quantity: 1 },
    ]);
    expect(result.fixed_lines[1].base_rate).toBe(20000);
  });

  it('4: a Rivermark per-seat shape resumes as three unit lines with a null base rate', async () => {
    const seat = (id: string, qty: number, rate: number) =>
      member(id, { configuration: { quantity: qty, configuration_type: 'Fixed' }, typeConfig: { pricing_basis: 'unit', base_rate: rate } });
    arrange(
      [
        { contract_line_id: 'r1', contract_line_name: 'X', contract_line_type: 'Fixed', rate: 0, enable_proration: false, billing_frequency: 'monthly' },
        { contract_line_id: 'r2', contract_line_name: 'Y', contract_line_type: 'Fixed', rate: 0, enable_proration: false, billing_frequency: 'monthly' },
        { contract_line_id: 'r3', contract_line_name: 'Z', contract_line_type: 'Fixed', rate: null, enable_proration: false, billing_frequency: 'monthly' },
      ],
      { r1: [seat('x', 10, 20000)], r2: [seat('y', 8, 10000)], r3: [seat('z', 4, 35000)] },
    );
    const result = await resume();
    expect(result.fixed_lines).toHaveLength(3);
    expect(result.fixed_lines.map((l: any) => l.base_rate)).toEqual([null, null, null]);
    expect(result.fixed_lines.map((l: any) => [l.services[0].quantity, l.services[0].unit_rate])).toEqual([
      [10, 20000],
      [8, 10000],
      [4, 35000],
    ]);
  });

  it('5: a fixed line mixing product and service members is refused, naming the line', async () => {
    arrange(
      [{ contract_line_id: 'p1', contract_line_name: 'Hardware bundle', contract_line_type: 'Fixed', rate: 90000, enable_proration: false, billing_frequency: 'monthly' }],
      { p1: [member('svc'), { service: { service_id: 'prod', service_name: 'Router', item_kind: 'product' }, configuration: { quantity: 2, custom_rate: 5000 }, bucketConfig: null }] },
    );
    const result = await resume();
    expect(result.messageKey).toBe('msp/contracts:errors.wizard.resumeUnsupportedShape');
    expect(result.actionError).toContain('Hardware bundle');
    expect(result.fixed_lines).toBeUndefined();
  });

  // Hourly frequency used to be flattened onto one contract-wide field, so two
  // hourly lines on different frequencies could not round-trip and the draft
  // was refused. Each resumed service now carries its own line's frequency and
  // cadence owner, so the mixed draft resumes as what it is.
  it('6: hourly lines keep their own billing_frequency through resume; equal ones still merge', async () => {
    const hourly = (id: string) => [
      { service: { service_id: id, service_name: `H ${id}`, item_kind: 'service' }, configuration: {}, typeConfig: { hourly_rate: 12500, minimum_billable_time: 15, round_up_to_nearest: 15 }, bucketConfig: null },
    ];
    arrange(
      [
        { contract_line_id: 'h1', contract_line_name: 'H1', contract_line_type: 'Hourly', billing_frequency: 'monthly' },
        { contract_line_id: 'h2', contract_line_name: 'H2', contract_line_type: 'Hourly', billing_frequency: 'quarterly' },
      ],
      { h1: hourly('a'), h2: hourly('b') },
    );
    const mixed = await resume();
    expect(mixed.messageKey).toBeUndefined();
    // Not collapsed onto whichever line was read last: each keeps its own.
    expect(mixed.hourly_services.map((s: any) => [s.service_id, s.billing_frequency])).toEqual([
      ['a', 'monthly'], ['b', 'quarterly'],
    ]);
    expect(mixed.hourly_billing_frequency).toBeUndefined();

    arrange(
      [
        { contract_line_id: 'h1', contract_line_name: 'H1', contract_line_type: 'Hourly', billing_frequency: 'monthly' },
        { contract_line_id: 'h2', contract_line_name: 'H2', contract_line_type: 'Hourly', billing_frequency: 'monthly' },
      ],
      { h1: hourly('a'), h2: hourly('b') },
    );
    const merged = await resume();
    expect(merged.messageKey).toBeUndefined();
    expect(merged.hourly_services.map((s: any) => s.service_id)).toEqual(['a', 'b']);
  });

  /**
   * A mixed draft settles on one contract-wide cadence owner ('client' as soon
   * as any line follows the client's schedule). Rebuilding a prepaid block from
   * that answer moved a contract-anniversary block onto the client's schedule —
   * an anchor change at the same frequency, which the monthly-total guard
   * cannot see. The block carries its own schedule through resume instead.
   */
  it('9: a contract-anniversary prepaid block beside a client-cadence fixed line keeps its own schedule', async () => {
    const blockRow = {
      contract_line_id: 'pb1', issue_mode: 'cadence', rollover_periods: 0,
      block_minutes: 600, block_price: 150000, sold_as_service_id: null, expiry_months: null,
      trigger_on_exhaustion: false, trigger_threshold_percent: null,
      trigger_on_expiry: false, trigger_on_renewal: false, replenishment_tier: null,
    };
    arrange(
      [
        { contract_line_id: 'f1', contract_line_name: 'Core', contract_line_type: 'Fixed', billing_frequency: 'monthly', cadence_owner: 'client', rate: 90000 },
        { contract_line_id: 'pb1', contract_line_name: 'Prepaid Block', contract_line_type: 'Hourly', billing_frequency: 'monthly', cadence_owner: 'contract' },
      ],
      {
        f1: [member('s1')],
        pb1: [{ service: { service_id: 'hs', service_name: 'H hs', item_kind: 'service' }, configuration: {}, typeConfig: { hourly_rate: 12500 }, bucketConfig: null }],
      },
      [blockRow],
    );
    const result = await resume();

    expect(result.messageKey).toBeUndefined();
    // The contract-wide answer still follows the client, because the fixed line does.
    expect(result.cadence_owner).toBe('client');
    // The block does not: its own values come back so the save rebuilds it as stored.
    expect(result.prepaid_block_lines).toEqual([
      expect.objectContaining({ cadence_owner: 'contract', billing_frequency: 'monthly' }),
    ]);
    // And it is not resumed as a plain hourly line, which would double-bill it.
    expect(result.hourly_services ?? []).toEqual([]);
  });

  it('7: an advance fixed line plus stored-arrears hourly line resumes with advance billing_timing', async () => {
    arrange(
      [
        { contract_line_id: 'f1', contract_line_name: 'F1', contract_line_type: 'Fixed', billing_frequency: 'monthly', billing_timing: 'advance', rate: 10000 },
        { contract_line_id: 'h1', contract_line_name: 'H1', contract_line_type: 'Hourly', billing_frequency: 'monthly', billing_timing: 'arrears' },
      ],
      {
        f1: [member('s1')],
        h1: [{ service: { service_id: 'hs', service_name: 'H hs', item_kind: 'service' }, configuration: {}, typeConfig: { hourly_rate: 12500 }, bucketConfig: null }],
      },
    );
    const result = await resume();
    expect(result.messageKey).toBeUndefined();
    expect(result.billing_timing).toBe('advance');
    expect(result.hourly_services.map((s: any) => s.service_id)).toEqual(['hs']);
  });

  it('8: an advance products line with an arrears default resumes as a products advance override next to hourly', async () => {
    arrange(
      [
        { contract_line_id: 'f1', contract_line_name: 'F1', contract_line_type: 'Fixed', billing_frequency: 'monthly', billing_timing: 'arrears', rate: 10000 },
        { contract_line_id: 'p1', contract_line_name: 'P1', contract_line_type: 'Fixed', billing_frequency: 'monthly', billing_timing: 'advance' },
        { contract_line_id: 'h1', contract_line_name: 'H1', contract_line_type: 'Hourly', billing_frequency: 'monthly', billing_timing: 'arrears' },
      ],
      {
        f1: [member('s1')],
        p1: [{ service: { service_id: 'prod', service_name: 'Prod', item_kind: 'product' }, configuration: { quantity: 2, custom_rate: 500 }, bucketConfig: null }],
        h1: [{ service: { service_id: 'hs', service_name: 'H hs', item_kind: 'service' }, configuration: {}, typeConfig: { hourly_rate: 12500 }, bucketConfig: null }],
      },
    );
    const result = await resume();
    expect(result.messageKey).toBeUndefined();
    expect(result.billing_timing).toBe('arrears');
    expect(result.product_billing_timing).toBe('advance');
    expect(result.product_services.map((s: any) => s.service_id)).toEqual(['prod']);
  });

  it('9: refuses a draft whose client the actor\'s bundle rules hide', async () => {
    arrange(
      [{ contract_line_id: 'f1', contract_line_name: 'F1', contract_line_type: 'Fixed', billing_frequency: 'monthly', rate: 10000 }],
      { f1: [member('s1')] },
    );
    clientScopePermits.mockImplementationOnce(async () => false);
    const result = await resume();
    expect(result.messageKey).toBe('msp/contracts:errors.wizard.permissions.resumeContracts');
    expect(result.fixed_lines).toBeUndefined();
    expect(clientScopePermits).toHaveBeenCalledWith('client', 'client-1');
  });
});

/**
 * The save side of the same rule. Refusing a renewal draft only where the wizard LOADS a
 * draft still left the finalize/save path open to a direct call, and that path deletes the
 * assignment and every line of an existing draft before rebuilding it from the wizard's
 * smaller model — which would throw the live clone (usage tiers, the Prepaid Block overlay,
 * negotiated rates, lines added after the source contract was created) away.
 */
describe('createClientContractFromWizard: a renewal draft is not rebuilt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockReturnValue(true);
  });

  const submission = {
    client_id: 'client-1',
    contract_name: 'Gold Support (Renewal Draft)',
    billing_frequency: 'monthly',
    currency_code: 'USD',
    start_date: '2027-01-01',
    end_date: '2027-12-31',
    contract_id: 'renewal-draft-1',
  } as any;

  it('refuses the save and writes nothing', async () => {
    const knex = makeKnex({
      contracts: {
        contract_id: 'renewal-draft-1',
        status: 'draft',
        renewal_of_contract_id: 'contract-1',
      },
    });
    createTenantKnex.mockResolvedValue({ knex });

    const { createClientContractFromWizard } = await import('../src/actions/contractWizardActions');
    const result = await createClientContractFromWizard(submission, { isDraft: false });

    expect(result).toMatchObject({
      messageKey: 'msp/contracts:errors.wizard.renewalDraftNotResumable',
    });
    // Refused before the rebuild reads this draft's value or deletes a single row.
    expect(getContractMonthlyFixedValuesByContract).not.toHaveBeenCalled();
    const touchedTables = (knex as any).mock.calls.map((call: unknown[]) => call[0]);
    expect(touchedTables).not.toContain('contract_lines');
    expect(touchedTables).not.toContain('client_contracts');
  });

  it('still rebuilds an ordinary draft that renews nothing', async () => {
    const knex = makeKnex({
      contracts: { contract_id: 'draft-1', status: 'draft', renewal_of_contract_id: null },
    });
    createTenantKnex.mockResolvedValue({ knex });

    const { createClientContractFromWizard } = await import('../src/actions/contractWizardActions');
    // The gate lets this draft through to the rebuild, which reads its monthly value and
    // then runs the delete the fake knex does not implement: the refusal is the renewal
    // draft's alone.
    await expect(
      createClientContractFromWizard({ ...submission, contract_id: 'draft-1' }, { isDraft: false }),
    ).rejects.toThrow(/delete is not a function/);
    expect(knex.raw).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['tenant-1']);
    expect(knex.raw).toHaveBeenCalledBefore(knex);
    expect(getContractMonthlyFixedValuesByContract).toHaveBeenCalledWith(
      expect.anything(),
      'tenant-1',
      ['draft-1'],
    );
  });
});

describe('billing_timing persistence and inherit/override resume round-trip', () => {
  const member = (id: string, extra: Record<string, unknown> = {}) => ({
    service: { service_id: id, service_name: `Svc ${id}`, item_kind: 'service' },
    configuration: { quantity: 1 },
    bucketConfig: null,
    ...extra,
  });

  const productMember = (id: string, extra: Record<string, unknown> = {}) => ({
    service: { service_id: id, service_name: `Prod ${id}`, item_kind: 'product' },
    configuration: { quantity: 2, custom_rate: 500 },
    bucketConfig: null,
    ...extra,
  });

  const hourlyMember = (id: string) => ({
    service: { service_id: id, service_name: `Hourly ${id}`, item_kind: 'service' },
    configuration: {},
    typeConfig: { hourly_rate: 12500 },
    bucketConfig: null,
  });

  const makeDraftRow = (overrides: Record<string, unknown> = {}) => ({
    contract_id: 'contract-1',
    contract_name: 'Draft Timing',
    contract_description: null,
    status: 'draft',
    billing_frequency: 'monthly',
    billing_timing: null,
    currency_code: 'USD',
    renewal_of_contract_id: null,
    ...overrides,
  });

  const makeClientContractRow = () => ({
    contract_id: 'contract-1',
    client_id: 'client-1',
    start_date: '2026-01-01T00:00:00.000Z',
    end_date: null,
    po_required: false,
    po_number: null,
    po_amount: null,
    template_contract_id: null,
  });

  const arrangeResume = (
    contractOverrides: Record<string, unknown>,
    lines: any[],
    membersByLine: Record<string, any[]>,
  ) => {
    createTenantKnex.mockResolvedValue({
      knex: makeKnex({
        contracts: makeDraftRow(contractOverrides),
        client_contracts: makeClientContractRow(),
      }),
    });
    fetchDetailedContractLines.mockResolvedValue(lines);
    getContractLineServicesWithConfigurations.mockImplementation(async (lineId: string) => membersByLine[lineId] ?? []);
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockReturnValue(true);
    getContractMonthlyFixedValuesByContract.mockResolvedValue(new Map([['contract-1', { monthlyValueCents: 0 }]]));
  });

  it('hydrates an inheriting fixed line as undefined when stored timing matches persisted contract default', async () => {
    arrangeResume(
      { billing_timing: 'advance' },
      [
        {
          contract_line_id: 'f1',
          contract_line_name: 'Core',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'advance',
          rate: 10000,
        },
      ],
      { f1: [member('s1')] },
    );

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = (await getDraftContractForResume('contract-1')) as any;

    expect(result.messageKey).toBeUndefined();
    expect(result.billing_timing).toBe('advance');
    expect(result.fixed_lines).toHaveLength(1);
    expect(result.fixed_lines[0].billing_timing).toBeUndefined();
  });

  it('preserves a single fixed line explicit override against persisted contract billing_timing', async () => {
    arrangeResume(
      { billing_timing: 'advance' },
      [
        {
          contract_line_id: 'f1',
          contract_line_name: 'Pinned Arrears',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'arrears',
          rate: 10000,
        },
      ],
      { f1: [member('s1')] },
    );

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = (await getDraftContractForResume('contract-1')) as any;

    expect(result.messageKey).toBeUndefined();
    expect(result.billing_timing).toBe('advance');
    expect(result.fixed_lines[0].billing_timing).toBe('arrears');
  });

  it('prevents mis-inference when an overridden arrears fixed line precedes an inheriting advance fixed line', async () => {
    arrangeResume(
      { billing_timing: 'advance' },
      [
        {
          contract_line_id: 'f1',
          contract_line_name: 'Overridden First',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'arrears',
          rate: 10000,
        },
        {
          contract_line_id: 'f2',
          contract_line_name: 'Inheriting Second',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'advance',
          rate: 20000,
        },
      ],
      { f1: [member('s1')], f2: [member('s2')] },
    );

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = (await getDraftContractForResume('contract-1')) as any;

    expect(result.messageKey).toBeUndefined();
    expect(result.billing_timing).toBe('advance');
    expect(result.fixed_lines[0].billing_timing).toBe('arrears');
    expect(result.fixed_lines[1].billing_timing).toBeUndefined();
  });

  it('applies identical inherit vs override rules to products line', async () => {
    arrangeResume(
      { billing_timing: 'advance' },
      [
        {
          contract_line_id: 'f1',
          contract_line_name: 'Core',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'advance',
          rate: 10000,
        },
        {
          contract_line_id: 'p1',
          contract_line_name: 'Products',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'advance',
        },
      ],
      { f1: [member('s1')], p1: [productMember('prod-1')] },
    );

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const inherited = (await getDraftContractForResume('contract-1')) as any;
    expect(inherited.messageKey).toBeUndefined();
    expect(inherited.billing_timing).toBe('advance');
    expect(inherited.product_billing_timing).toBeUndefined();

    arrangeResume(
      { billing_timing: 'advance' },
      [
        {
          contract_line_id: 'f1',
          contract_line_name: 'Core',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'advance',
          rate: 10000,
        },
        {
          contract_line_id: 'p1',
          contract_line_name: 'Products',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'arrears',
        },
      ],
      { f1: [member('s1')], p1: [productMember('prod-1')] },
    );

    const overridden = (await getDraftContractForResume('contract-1')) as any;
    expect(overridden.messageKey).toBeUndefined();
    expect(overridden.billing_timing).toBe('advance');
    expect(overridden.fixed_lines[0].billing_timing).toBeUndefined();
    expect(overridden.product_billing_timing).toBe('arrears');
  });

  it('falls back to line-based inference on legacy drafts with null contracts.billing_timing', async () => {
    arrangeResume(
      { billing_timing: null },
      [
        {
          contract_line_id: 'h1',
          contract_line_name: 'Support',
          contract_line_type: 'Hourly',
          billing_frequency: 'monthly',
          billing_timing: 'arrears',
        },
        {
          contract_line_id: 'f1',
          contract_line_name: 'Primary Fixed',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'advance',
          rate: 10000,
        },
        {
          contract_line_id: 'f2',
          contract_line_name: 'Override Fixed',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'arrears',
          rate: 15000,
        },
        {
          contract_line_id: 'p1',
          contract_line_name: 'Products',
          contract_line_type: 'Fixed',
          billing_frequency: 'monthly',
          billing_timing: 'advance',
        },
      ],
      {
        h1: [hourlyMember('hs-1')],
        f1: [member('s1')],
        f2: [member('s2')],
        p1: [productMember('prod-1')],
      },
    );

    const { getDraftContractForResume } = await import('../src/actions/contractWizardActions');
    const result = (await getDraftContractForResume('contract-1')) as any;

    expect(result.messageKey).toBeUndefined();
    // Fixed lines take precedence over preceding Hourly lines.
    expect(result.billing_timing).toBe('advance');
    expect(result.fixed_lines[0].billing_timing).toBeUndefined();
    expect(result.fixed_lines[1].billing_timing).toBe('arrears');
    expect(result.product_billing_timing).toBeUndefined();
  });

  it('persists contracts.billing_timing on insert and update, and round-trips inherit vs override across Basics default switches', async () => {
    const ContractLine = (await import('../src/models/contractLine')).default;
    const ContractLineFixedConfig = (await import('../src/models/contractLineFixedConfig')).default;
    const { ContractLineServiceConfigurationService } = await import(
      '../src/services/contractLineServiceConfigurationService'
    );

    let storedContract: Record<string, any> | null = null;
    const insertedContracts: Array<Record<string, any>> = [];
    const updatedContracts: Array<Record<string, any>> = [];
    let createdLines: Array<Record<string, any>> = [];
    let lineSeq = 0;

    const createSpy = vi.spyOn(ContractLine, 'create').mockImplementation(async (_trx: any, data: any) => {
      lineSeq += 1;
      const row = {
        ...data,
        contract_line_id: `line-${lineSeq}`,
        rate: data.custom_rate ?? null,
      };
      createdLines.push(row);
      return row;
    });
    const fixedConfigUpsertSpy = vi
      .spyOn(ContractLineFixedConfig.prototype, 'upsert')
      .mockImplementation(async (data: any) => {
        const target = createdLines.find((l) => l.contract_line_id === data.contract_line_id);
        if (target) {
          target.rate = data.base_rate ?? null;
          target.enable_proration = Boolean(data.enable_proration);
        }
        return data;
      });
    const createConfigSpy = vi
      .spyOn(ContractLineServiceConfigurationService.prototype, 'createConfiguration')
      .mockResolvedValue({ config_id: 'cfg-1' } as any);

    const makeWritableKnex = () => {
      const knex: any = vi.fn((table: string) => {
        const builder: any = {};
        builder.where = vi.fn(() => builder);
        builder.andWhere = vi.fn((...args: any[]) => {
          if (typeof args[0] === 'function') {
            const wb = { whereNull: vi.fn(() => wb), orWhere: vi.fn(() => wb) };
            args[0](wb);
          }
          return builder;
        });
        builder.whereIn = vi.fn(() => builder);
        builder.orderBy = vi.fn(() => builder);
        builder.pluck = vi.fn(async () => []);
        builder.delete = vi.fn(async () => 0);
        builder.select = vi.fn(async () => {
          if (table === 'service_catalog') {
            return [
              { service_id: 'svc-1', service_name: 'Managed', item_kind: 'service', default_rate: 10000 },
              { service_id: 'svc-2', service_name: 'Backup', item_kind: 'service', default_rate: 20000 },
              { service_id: 'prod-1', service_name: 'Licence', item_kind: 'product', default_rate: 500 },
            ];
          }
          return [];
        });
        builder.first = vi.fn(async () => {
          if (table === 'contracts') return storedContract;
          if (table === 'client_contracts') {
            return storedContract ? { ...makeClientContractRow(), contract_id: storedContract.contract_id } : null;
          }
          if (table === 'clients as c') return { billing_cycle: 'monthly' };
          return null;
        });
        builder.insert = vi.fn(async (payload: any) => {
          if (table === 'contracts') {
            storedContract = { ...payload, renewal_of_contract_id: null };
            insertedContracts.push(payload);
          }
          return [payload];
        });
        builder.update = vi.fn(async (payload: any) => {
          if (table === 'contracts' && storedContract) {
            storedContract = { ...storedContract, ...payload };
            updatedContracts.push(payload);
          }
          return 1;
        });
        return builder;
      });
      knex.raw = vi.fn();
      return knex;
    };

    try {
      const knex = makeWritableKnex();
      createTenantKnex.mockResolvedValue({ knex });

      const { createClientContractFromWizard, getDraftContractForResume } = await import(
        '../src/actions/contractWizardActions'
      );

      // 1. Insert new draft: Basics default 'advance', overridden fixed line 'arrears' first,
      //    inheriting fixed line second, inheriting products line.
      const saved = (await createClientContractFromWizard(
        {
          client_id: 'client-1',
          contract_name: 'Timing Draft',
          start_date: '2026-01-01',
          cadence_owner: 'contract',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          billing_timing: 'advance',
          fixed_lines: [
            {
              line_key: 'override-first',
              contract_line_name: 'Pinned Arrears',
              enable_proration: false,
              billing_timing: 'arrears',
              base_rate: 10000,
              services: [{ service_id: 'svc-1', quantity: 1, pricing_basis: 'bundle' }],
            },
            {
              line_key: 'inherit-second',
              contract_line_name: 'Inheriting Advance',
              enable_proration: false,
              billing_timing: undefined,
              base_rate: 20000,
              services: [{ service_id: 'svc-2', quantity: 1, pricing_basis: 'bundle' }],
            },
          ],
          product_services: [{ service_id: 'prod-1', service_name: 'Licence', quantity: 2, custom_rate: 500 }],
          product_billing_timing: undefined,
          hourly_services: [],
          usage_services: [],
        } as any,
        { isDraft: true },
      )) as any;

      expect(knex.raw).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['tenant-1']);
      expect(insertedContracts).toHaveLength(1);
      expect(insertedContracts[0].billing_timing).toBe('advance');
      expect(createdLines.map((l) => [l.contract_line_name, l.billing_timing])).toEqual([
        ['Pinned Arrears', 'arrears'],
        ['Inheriting Advance', 'advance'],
        ['Timing Draft - Products', 'advance'],
      ]);

      // 2. Resume the saved draft from stored state.
      const savedLinesSnapshot = [...createdLines];
      fetchDetailedContractLines.mockResolvedValue(savedLinesSnapshot);
      getContractLineServicesWithConfigurations.mockImplementation(async (lineId: string) => {
        if (lineId === savedLinesSnapshot[0].contract_line_id) return [member('svc-1')];
        if (lineId === savedLinesSnapshot[1].contract_line_id) return [member('svc-2')];
        if (lineId === savedLinesSnapshot[2].contract_line_id) return [productMember('prod-1')];
        return [];
      });

      const resumed = (await getDraftContractForResume(saved.contract_id)) as any;
      expect(resumed.messageKey).toBeUndefined();
      expect(resumed.billing_timing).toBe('advance');
      expect(resumed.fixed_lines[0].billing_timing).toBe('arrears');
      expect(resumed.fixed_lines[1].billing_timing).toBeUndefined();
      expect(resumed.product_billing_timing).toBeUndefined();

      // 3. Switch Basics default to 'arrears' and re-save (update path): inheriting lines follow to 'arrears',
      //    while overridden line stays 'arrears'. Also pin products to 'advance' and verify it survives update.
      createdLines = [];
      await createClientContractFromWizard(
        {
          ...resumed,
          billing_timing: 'arrears',
          product_billing_timing: 'advance',
        } as any,
        { isDraft: true },
      );

      expect(updatedContracts).toHaveLength(1);
      expect(updatedContracts[0].billing_timing).toBe('arrears');
      expect(createdLines.map((l) => [l.contract_line_name, l.billing_timing])).toEqual([
        ['Pinned Arrears', 'arrears'],
        ['Inheriting Advance', 'arrears'],
        ['Timing Draft - Products', 'advance'],
      ]);

      // 4. Direct caller omitting billing_timing writes NULL to contracts.billing_timing.
      storedContract = null;
      createdLines = [];
      await createClientContractFromWizard(
        {
          client_id: 'client-1',
          contract_name: 'Direct Caller Draft',
          start_date: '2026-01-01',
          cadence_owner: 'contract',
          billing_frequency: 'monthly',
          currency_code: 'USD',
          fixed_lines: [],
          product_services: [],
          hourly_services: [],
          usage_services: [],
        } as any,
        { isDraft: true },
      );
      expect(insertedContracts[1].billing_timing).toBeNull();
    } finally {
      createSpy.mockRestore();
      fixedConfigUpsertSpy.mockRestore();
      createConfigSpy.mockRestore();
    }
  });
});
