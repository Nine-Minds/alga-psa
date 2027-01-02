/**
 * Behavioral unit tests for AccountingExportValidation.ensureMappingsForBatch
 * (packages/billing/src/services/accountingExportValidation.ts).
 *
 * Verifies the rules that decide whether an invoice export batch is 'ready'
 * vs 'needs_attention': unmapped services/tax regions/payment terms, missing
 * charge/service references, QuickBooks realm + client requirements, and the
 * canonical service-period projection checks.
 *
 * Repository, mapping resolver and knex are all faked; no database.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  repo: undefined as any,
  resolver: undefined as any,
  knex: undefined as any,
}));

// The adapter decides whether the target company restricts line tax codes
// (QuickBooks: TAX/NON only on a US Automated Sales Tax company). Defaults to
// unrestricted so every pre-existing expectation is untouched.
const allowedLineTaxCodesMock = vi.hoisted(() =>
  vi.fn(async (): Promise<ReadonlySet<string> | null> => null)
);
const PSEUDO_CODES: ReadonlySet<string> = new Set(['TAX', 'NON']);
const adapters = {
  get: (adapterType: string) =>
    adapterType === 'quickbooks_online'
      ? ({ type: adapterType, allowedLineTaxCodes: allowedLineTaxCodesMock } as any)
      : undefined,
};

vi.mock('../../src/repositories/accountingExportRepository', () => ({
  AccountingExportRepository: { create: vi.fn(async () => h.repo) },
}));

vi.mock('../../src/services/accountingMappingResolver', () => ({
  AccountingMappingResolver: { create: vi.fn(async () => h.resolver) },
}));

vi.mock('@alga-psa/db', () => ({
  createTenantKnex: vi.fn(async () => ({ knex: h.knex, tenant: 'tenant-1' })),
  tenantDb: vi.fn((knex: any) => ({
    table: (table: string) => knex(table),
    tenantJoin: () => undefined,
  })),
}));

import { AccountingExportValidation } from '../../src/services/accountingExportValidation';
import { PROVIDER_TAX_MAPPING_ENTITY_TYPE, PROVIDER_TAX_MAPPING_ID } from '@alga-psa/types';

const TENANT = 'tenant-1';
const P1_START = '2025-01-01T00:00:00.000Z';
const P1_END = '2025-02-01T00:00:00.000Z';
const P2_START = '2025-02-01T00:00:00.000Z';
const P2_END = '2025-03-01T00:00:00.000Z';

type FakeState = {
  batch: any;
  lines: any[];
  charges: any[];
  chargeDetails: any[];
  fixedDetails?: any[];
  invoices: any[];
  clients: any[];
  services: any[];
  taxRegions?: any[];
};

function createFakeKnex(state: FakeState) {
  const updates: Array<{ table: string; patch: any }> = [];
  const tableData: Record<string, () => any[]> = {
    invoice_charges: () => state.charges.map((charge) => ({ net_amount: 100, ...charge })),
    invoice_charge_details: () => state.chargeDetails,
    'invoice_charge_details as d': () => state.fixedDetails ?? [],
    invoices: () => state.invoices,
    clients: () => state.clients,
    service_catalog: () => state.services,
    tax_regions: () => state.taxRegions ?? [],
    accounting_export_errors: () => [],
    tenant_settings: () => [{ settings: { accountingSync: { autoProvisionCustomers: true } } }],
  };

  const knex: any = (table: string) => {
    const builder: any = {};
    for (const method of ['where', 'andWhere', 'whereIn', 'whereNotNull', 'whereRaw', 'select', 'orderBy']) {
      builder[method] = (...args: any[]) => {
        for (const arg of args) {
          if (typeof arg === 'function') arg.call(builder, builder);
        }
        return builder;
      };
    }
    builder.update = (patch: any) => {
      updates.push({ table, patch });
      return Promise.resolve(1);
    };
    builder.pluck = (column: string) =>
      Promise.resolve((tableData[table]?.() ?? []).filter(row => row.refund_origin_leg_id).map(row => row[column]));
    builder.first = () => Promise.resolve(tableData[table]?.()[0]);
    builder.then = (onFulfilled: any, onRejected: any) =>
      Promise.resolve(tableData[table]?.() ?? []).then(onFulfilled, onRejected);
    return builder;
  };
  knex.raw = vi.fn();
  knex.__updates = updates;
  // These mapping fixtures have no contract-change settlement table.
  knex.schema = { hasTable: vi.fn(async () => false) };
  return knex;
}

function createFakeRepo(state: FakeState) {
  const errors: any[] = [];
  return {
    errors,
    getBatch: vi.fn(async () => state.batch),
    listLines: vi.fn(async () => state.lines),
    addError: vi.fn(async (error: any) => {
      errors.push({ ...error, resolution_state: 'open' });
    }),
    listErrors: vi.fn(async () => errors),
    updateBatchStatus: vi.fn(async () => {}),
  };
}

function createFakeResolver(overrides: Partial<Record<string, any>> = {}) {
  return {
    resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'item-1', source: 'service' })),
    resolveTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'tax-1', source: 'tax_code' })),
    resolveProviderTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'TAX', source: 'tax_code' })),
    resolvePaymentTermMapping: vi.fn(async () => ({ external_entity_id: 'term-1', source: 'payment_term' })),
    resolveDiscountMapping: vi.fn(async () => ({ external_entity_id: 'discount-item', source: 'discount' })),
    ...overrides,
  };
}

function makeCanonicalLine(overrides: Partial<any> = {}) {
  return {
    line_id: 'line-1',
    document_id: 'inv-1',
    document_line_id: 'charge-1',
    service_period_start: P1_START,
    service_period_end: P1_END,
    payload: {
      service_period_source: 'canonical_detail_periods',
      recurring_detail_periods: [
        { service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
      ],
    },
    ...overrides,
  };
}

function baseState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'xero_csv', target_realm: null },
    lines: [makeCanonicalLine()],
    charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: null }],
    chargeDetails: [
      { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
    ],
    invoices: [{ invoice_id: 'inv-1', client_id: 'client-1', tax_source: 'internal' }],
    clients: [{ client_id: 'client-1', payment_terms: 'net_30' }],
    services: [{ service_id: 'svc-1', service_name: 'Managed Backup' }],
    ...overrides,
  };
}

async function run(state: FakeState, resolver = createFakeResolver()) {
  h.repo = createFakeRepo(state);
  h.resolver = resolver;
  h.knex = createFakeKnex(state);
  await AccountingExportValidation.ensureMappingsForBatch('batch-1', adapters);
  return { repo: h.repo, resolver, knex: h.knex };
}

describe('AccountingExportValidation.ensureMappingsForBatch', () => {
  it('blocks an AlgaPay credit note before checking provider tax codes', async () => {
    const state = baseState({
      batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_online', target_realm: 'company-a' },
      invoices: [{ invoice_id: 'inv-1', client_id: 'client-1', invoice_type: 'credit_note',
        tax_source: 'internal', refund_origin_leg_id: 'leg-1' }],
      charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1',
        tax_region: 'NY', tax_amount: 25 }],
    });
    const { repo, resolver } = await run(state);
    expect(repo.errors).toEqual([expect.objectContaining({ code: 'adjustment_credit_note_not_exportable' })]);
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
    expect(resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
    expect(allowedLineTaxCodesMock).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    allowedLineTaxCodesMock.mockReset();
    allowedLineTaxCodesMock.mockResolvedValue(null);
  });

  it('throws when the batch does not exist', async () => {
    h.repo = { getBatch: vi.fn(async () => null) };
    await expect(AccountingExportValidation.ensureMappingsForBatch('missing')).rejects.toThrow(
      'Export batch missing not found'
    );
  });

  it('marks a fully mapped batch ready and resolves prior open errors', async () => {
    const { repo, knex } = await run(baseState());

    expect(repo.addError).not.toHaveBeenCalled();
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
    // Prior open validation errors are reset at the start of each run.
    expect(knex.__updates).toContainEqual({
      table: 'accounting_export_errors',
      patch: expect.objectContaining({ resolution_state: 'resolved' }),
    });
  });

  it('flags lines without an invoice charge id', async () => {
    const state = baseState({
      lines: [makeCanonicalLine({ document_line_id: null })],
    });
    const { repo } = await run(state);

    expect(repo.errors).toEqual([
      expect.objectContaining({ code: 'missing_charge_id', line_id: 'line-1' }),
    ]);
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
  });

  it('validates fixed-plan child services without exporting or rejecting the parent', async () => {
    const state = baseState({
      charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: null, is_manual: false, net_amount: 100, tax_amount: 0 }],
      fixedDetails: [
        { item_id: 'charge-1', item_detail_id: 'detail-1', service_id: 'svc-1', allocated_amount: 60, tax_amount: 0 },
        { item_id: 'charge-1', item_detail_id: 'detail-2', service_id: 'svc-2', allocated_amount: 40, tax_amount: 0 },
      ],
    });
    const { repo, resolver } = await run(state);
    expect(repo.errors).toEqual([]);
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
    expect(resolver.resolveServiceMapping.mock.calls.map(([args]: any[]) => args.serviceId)).toEqual(['svc-1', 'svc-2']);
    const unmapped = await run(state, createFakeResolver({ resolveServiceMapping: vi.fn(async () => null) }));
    expect(unmapped.repo.errors).toHaveLength(2);
    expect(unmapped.repo.errors.every((error: any) => error.code === 'missing_service_mapping')).toBe(true);
  });

  it('rejects inconsistent fixed allocations instead of dropping or duplicating revenue', async () => {
    await expect(run(baseState({
      charges: [{ item_id: 'charge-1', service_id: null, is_manual: false, net_amount: 100, tax_amount: 0 }],
      fixedDetails: [{ item_id: 'charge-1', item_detail_id: 'detail-1', service_id: 'svc-1', allocated_amount: 99, tax_amount: 0 }],
    }))).rejects.toThrow('Fixed-plan allocation totals do not match');
  });

  // alga-2026-0003122: tax delegated to the accounting system leaves both levels
  // at zero, and a disagreement has to say which side is wrong.
  it('validates a pending_external fixed-plan parent whose allocations carry no tax', async () => {
    const state = baseState({
      charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: null, is_manual: false, net_amount: 93_000, tax_amount: 0 }],
      fixedDetails: [
        { item_id: 'charge-1', item_detail_id: 'detail-1', service_id: 'svc-1', allocated_amount: 25_000, tax_amount: 0 },
        { item_id: 'charge-1', item_detail_id: 'detail-2', service_id: 'svc-2', allocated_amount: 68_000, tax_amount: 0 },
      ],
      invoices: [{ invoice_id: 'inv-1', invoice_number: 'INV-000013', client_id: 'client-1', tax_source: 'pending_external' }],
      services: [
        { service_id: 'svc-1', service_name: 'Managed Backup' },
        { service_id: 'svc-2', service_name: 'Monitoring' },
      ],
    });
    const { repo, resolver } = await run(state);

    expect(repo.errors).toEqual([]);
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
    expect(resolver.resolveServiceMapping.mock.calls.map(([args]: any[]) => args.serviceId)).toEqual(['svc-1', 'svc-2']);
  });

  it('names the invoice and both tax sums when a fixed-plan parent disagrees with its allocations', async () => {
    await expect(run(baseState({
      charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: null, is_manual: false, net_amount: 25_000, tax_amount: 0 }],
      fixedDetails: [{ item_id: 'charge-1', item_detail_id: 'detail-1', service_id: 'svc-1', allocated_amount: 25_000, tax_amount: 2_500 }],
      invoices: [{ invoice_id: 'inv-1', invoice_number: 'INV-000013', client_id: 'client-1', tax_source: 'pending_external' }],
    }))).rejects.toThrow(
      'Fixed-plan allocation totals do not match charge charge-1 on invoice INV-000013: '
      + 'parent net 25000 / tax 0, allocations net 25000 / tax 2500; repair the invoice before export.'
    );
  });

  it('flags charges that have no associated service', async () => {
    const state = baseState({
      charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: null, description: 'Old manual charge', tax_region: null }],
    });
    const { repo } = await run(state);

    expect(repo.errors).toEqual([
      expect.objectContaining({ code: 'missing_service', line_id: 'line-1', message: expect.stringContaining("Assign a service to 'Old manual charge'") }),
    ]);
  });

  it('accepts a service-less discount line when the realm has a discount mapping', async () => {
    const state = baseState({
      charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: null, tax_region: null, is_discount: true, net_amount: -500 }],
    });
    const resolver = createFakeResolver();
    const { repo } = await run(state, resolver);

    expect(repo.errors.map((e: any) => e.code)).not.toContain('missing_service');
    expect(repo.errors.map((e: any) => e.code)).not.toContain('missing_discount_mapping');
    expect(resolver.resolveServiceMapping).not.toHaveBeenCalled();
  });

  it('reports a missing discount mapping once per realm instead of missing_service', async () => {
    const state = baseState({
      lines: [
        makeCanonicalLine({ line_id: 'line-1', document_line_id: 'charge-1' }),
        makeCanonicalLine({ line_id: 'line-2', document_line_id: 'charge-2' }),
      ],
      charges: [
        { item_id: 'charge-1', invoice_id: 'inv-1', service_id: null, tax_region: null, is_discount: true, net_amount: -500 },
        { item_id: 'charge-2', invoice_id: 'inv-1', service_id: null, tax_region: null, is_discount: true, net_amount: -250 },
      ],
      chargeDetails: [
        { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
        { item_id: 'charge-2', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
      ],
    });
    const resolver = createFakeResolver({ resolveDiscountMapping: vi.fn(async () => null) });
    const { repo } = await run(state, resolver);

    const discountErrors = repo.errors.filter((e: any) => e.code === 'missing_discount_mapping');
    expect(discountErrors).toHaveLength(1);
    expect(repo.errors.map((e: any) => e.code)).not.toContain('missing_service');
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
  });

  it('reports an unmapped service once per service+realm, with the service name', async () => {
    const state = baseState({
      lines: [
        makeCanonicalLine({ line_id: 'line-1' }),
        makeCanonicalLine({ line_id: 'line-2' }),
      ],
    });
    const resolver = createFakeResolver({ resolveServiceMapping: vi.fn(async () => null) });
    const { repo } = await run(state, resolver);

    const serviceErrors = repo.errors.filter((e: any) => e.code === 'missing_service_mapping');
    expect(serviceErrors).toHaveLength(1);
    expect(serviceErrors[0].message).toBe('No mapping for service "Managed Backup"');
    expect(serviceErrors[0].metadata).toMatchObject({
      service_id: 'svc-1',
      service_name: 'Managed Backup',
      service_period_start: P1_START,
      service_period_end: P1_END,
    });
    expect(resolver.resolveServiceMapping).toHaveBeenCalledTimes(1);
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
  });

  it('rejects export lines whose projected service periods diverge from canonical charge details', async () => {
    const state = baseState({
      lines: [
        makeCanonicalLine({
          // Line claims a financial-document fallback even though canonical
          // detail periods exist for the charge.
          service_period_start: null,
          service_period_end: null,
          payload: { service_period_source: 'financial_document_fallback' },
        }),
      ],
    });
    const { repo } = await run(state);

    expect(repo.errors).toEqual([
      expect.objectContaining({
        code: 'service_period_projection_mismatch',
        metadata: expect.objectContaining({
          expected_source: 'canonical_detail_periods',
          actual_source: 'financial_document_fallback',
          expected_summary: { service_period_start: P1_START, service_period_end: P1_END },
        }),
      }),
    ]);
  });

  it('uses first-start/last-end of multi-period charges for the expected summary', async () => {
    const state = baseState({
      chargeDetails: [
        { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'arrears' },
        { item_id: 'charge-1', service_period_start: P2_START, service_period_end: P2_END, billing_timing: 'arrears' },
      ],
      lines: [
        makeCanonicalLine({
          service_period_start: P1_START,
          service_period_end: P2_END,
          payload: {
            service_period_source: 'canonical_detail_periods',
            recurring_detail_periods: [
              { service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'arrears' },
              { service_period_start: P2_START, service_period_end: P2_END, billing_timing: 'arrears' },
            ],
          },
        }),
      ],
    });
    const { repo } = await run(state);

    expect(repo.errors).toEqual([]);
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
  });

  it('rejects historical/financial lines that claim canonical recurring detail periods', async () => {
    const state = baseState({
      chargeDetails: [],
      lines: [
        makeCanonicalLine({
          service_period_start: null,
          service_period_end: null,
          payload: {
            service_period_source: 'financial_document_fallback',
            recurring_detail_periods: [
              { service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
            ],
          },
        }),
      ],
    });
    const { repo } = await run(state);

    expect(repo.errors).toEqual([
      expect.objectContaining({
        code: 'service_period_projection_mismatch',
        message: 'Historical or financial export lines must not claim canonical recurring detail periods',
      }),
    ]);
  });

  it('accepts invoice-header fallback lines that carry summary periods but no detail periods', async () => {
    const state = baseState({
      chargeDetails: [],
      lines: [
        makeCanonicalLine({
          payload: { service_period_source: 'invoice_header_fallback' },
        }),
      ],
    });
    const { repo } = await run(state);

    expect(repo.errors).toEqual([]);
    expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
  });

  describe('QuickBooks-specific rules', () => {
    function qboState(overrides: Partial<FakeState> = {}): FakeState {
      return baseState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_online', target_realm: 'realm-9' },
        ...overrides,
      });
    }

    it('requires a target realm for QuickBooks Online batches', async () => {
      const state = qboState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_online', target_realm: null },
      });
      const { repo } = await run(state);

      expect(repo.errors).toContainEqual(
        expect.objectContaining({ code: 'missing_target_realm' })
      );
    });

    it('flags unmapped tax regions on internally-taxed invoices', async () => {
      const state = qboState({
        charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'US-NY' }],
      });
      const resolver = createFakeResolver({ resolveTaxCodeMapping: vi.fn(async () => null) });
      const { repo } = await run(state, resolver);

      expect(repo.errors).toEqual([
        expect.objectContaining({
          code: 'missing_tax_mapping',
          message: 'No tax code mapping for region US-NY',
        }),
      ]);
    });

    it('skips tax-mapping checks when the invoice delegates tax externally', async () => {
      const state = qboState({
        charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'US-NY' }],
        invoices: [{ invoice_id: 'inv-1', client_id: 'client-1', tax_source: 'external' }],
      });
      const resolver = createFakeResolver({ resolveTaxCodeMapping: vi.fn(async () => null) });
      const { repo } = await run(state, resolver);

      expect(resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
      expect(repo.errors).toEqual([]);
    });

    /**
     * Intuit accepts only the TAX/NON pseudo codes as a line TaxCodeRef on a
     * US Automated Sales Tax company; anything else fails delivery with the
     * opaque "Invalid Line TaxCode" (6100). A mapping that names a real
     * catalog code used to pass validation and fail at delivery forever.
     */
    describe('Automated Sales Tax tax-code mappings', () => {
      function astState(charge: Record<string, unknown> = {}) {
        return qboState({
          charges: [
            {
              item_id: 'charge-1',
              invoice_id: 'inv-1',
              service_id: 'svc-1',
              tax_region: 'DEFAULT',
              is_taxable: true,
              ...charge,
            },
          ],
        });
      }

      function mappedTo(externalEntityId: string, metadata: Record<string, unknown> = {}) {
        return createFakeResolver({
          resolveTaxCodeMapping: vi.fn(async () => ({
            external_entity_id: externalEntityId,
            metadata,
            source: 'tax_code',
          })),
        });
      }

      it('flags a taxable line mapped to a catalog code on a US AST company', async () => {
        allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);
        const resolver = mappedTo('2', { externalDisplayName: 'Out of scope (0%)' });

        const { repo } = await run(astState(), resolver);

        expect(repo.errors).toEqual([
          expect.objectContaining({
            code: 'invalid_tax_mapping',
            message:
              'Tax region DEFAULT is mapped to QuickBooks tax code "Out of scope (0%)", which QuickBooks rejects on Automated Sales Tax companies. Map it to TAX or NON under Settings → Integrations → Accounting → QuickBooks → Tax codes.',
            metadata: expect.objectContaining({
              tax_region: 'DEFAULT',
              external_entity_id: '2',
              external_display_name: 'Out of scope (0%)',
            }),
          }),
        ]);
        expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
      });

      it('names the bare QuickBooks id when the mapping kept no display name', async () => {
        allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);

        const { repo } = await run(astState(), mappedTo('4'));

        expect(repo.errors[0].message).toContain('QuickBooks tax code "4"');
      });

      it.each(['TAX', 'NON'])('accepts the %s pseudo code on a US AST company', async (pseudo) => {
        allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);

        const { repo } = await run(astState(), mappedTo(pseudo));

        expect(repo.errors).toEqual([]);
        expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
      });

      it('does not flag a non-taxable line: the exporter sends NON for it', async () => {
        allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);
        const resolver = mappedTo('2', { externalDisplayName: 'Out of scope (0%)' });

        const { repo } = await run(astState({ is_taxable: false }), resolver);

        expect(repo.errors).toEqual([]);
      });

      it('leaves an unrestricted company alone — custom codes are legitimate there', async () => {
        // Canadian AST files really do bill through "HST ON" / "GST" / "PST BC".
        allowedLineTaxCodesMock.mockResolvedValue(null);

        const { repo } = await run(astState(), mappedTo('HST-ON'));

        expect(repo.errors).toEqual([]);
        expect(allowedLineTaxCodesMock).toHaveBeenCalledWith(TENANT, 'realm-9');
      });

      it('skips the rule when no adapter lookup is supplied', async () => {
        allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);
        const state = astState();
        h.repo = createFakeRepo(state);
        h.resolver = mappedTo('2');
        h.knex = createFakeKnex(state);

        await AccountingExportValidation.ensureMappingsForBatch('batch-1');

        expect(h.repo.errors).toEqual([]);
        expect(allowedLineTaxCodesMock).not.toHaveBeenCalled();
      });

      it('still reports a missing mapping rather than an invalid one', async () => {
        allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);
        const resolver = createFakeResolver({ resolveTaxCodeMapping: vi.fn(async () => null) });

        const { repo } = await run(astState(), resolver);

        expect(repo.errors).toEqual([
          expect.objectContaining({ code: 'missing_tax_mapping' }),
        ]);
      });

      it('reports one invalid mapping per region, and judges each line taxability', async () => {
        // The region's mapping is resolved once, but taxability is per charge:
        // a non-taxable line must not consume the region's only check and hide
        // a taxable line that follows it.
        allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);
        const state = qboState({
          lines: [
            makeCanonicalLine({ line_id: 'line-1', document_line_id: 'charge-1' }),
            makeCanonicalLine({ line_id: 'line-2', document_line_id: 'charge-2' }),
          ],
          charges: [
            { item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'DEFAULT', is_taxable: false },
            { item_id: 'charge-2', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'DEFAULT', is_taxable: true },
          ],
          chargeDetails: [
            { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
            { item_id: 'charge-2', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
          ],
        });
        const resolver = mappedTo('2');

        const { repo } = await run(state, resolver);

        const invalid = repo.errors.filter((e: any) => e.code === 'invalid_tax_mapping');
        expect(invalid).toHaveLength(1);
        expect(invalid[0].line_id).toBe('line-2');
        expect(resolver.resolveTaxCodeMapping).toHaveBeenCalledTimes(1);
      });

      it('does not apply the rule to QuickBooks CSV batches', async () => {
        allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);
        const state = astState();
        state.batch = { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_csv', target_realm: 'realm-9' };

        const { repo } = await run(state, mappedTo('2'));

        expect(repo.errors).toEqual([]);
      });
    });

    it('flags invoices without a client association', async () => {
      const state = qboState({
        invoices: [{ invoice_id: 'inv-1', client_id: null, tax_source: 'internal' }],
      });
      const { repo } = await run(state);

      expect(repo.errors).toContainEqual(
        expect.objectContaining({
          code: 'missing_client_reference',
          message: 'Invoice inv-1 is missing a client association',
        })
      );
    });

    it('leaves optional payment term lookup to the adapter', async () => {
      const resolver = createFakeResolver({ resolvePaymentTermMapping: vi.fn(async () => null) });
      const { repo } = await run(qboState(), resolver);

      expect(repo.errors.some(error => error.code === 'missing_payment_term_mapping')).toBe(false);
      expect(resolver.resolvePaymentTermMapping).not.toHaveBeenCalled();
    });

    it('does not apply QuickBooks rules to non-QuickBooks adapters', async () => {
      const state = baseState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'xero_csv', target_realm: null },
        charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'US-NY' }],
      });
      const resolver = createFakeResolver({
        resolveTaxCodeMapping: vi.fn(async () => null),
        resolvePaymentTermMapping: vi.fn(async () => null),
      });
      const { repo } = await run(state, resolver);

      expect(resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
      expect(resolver.resolvePaymentTermMapping).not.toHaveBeenCalled();
      expect(repo.errors).toEqual([]);
    });
  });

  describe('QuickBooks Desktop', () => {
    const desktopState = (overrides: Partial<FakeState> = {}) =>
      baseState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_desktop', target_realm: null },
        clients: [{ client_id: 'client-1', client_name: 'Acme Corp', payment_terms: 'net_30' }],
        services: [{ service_id: 'svc-1', service_name: 'Laptop', item_kind: 'product' }],
        ...overrides,
      });

    it('validates against the QuickBooks Desktop mappings, as the adapter reads them', async () => {
      const resolver = createFakeResolver({
        resolveClientMapping: vi.fn(async () => ({ external_entity_id: 'Acme Corp', source: 'company' })),
        resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'Sales', metadata: { qbdItem: 'Laptop' }, source: 'service' })),
      });
      const { repo } = await run(desktopState(), resolver);

      expect(resolver.resolveServiceMapping).toHaveBeenCalledWith(
        expect.objectContaining({ adapterType: 'quickbooks_desktop', serviceId: 'svc-1' })
      );
      expect(resolver.resolveClientMapping).toHaveBeenCalledWith(
        expect.objectContaining({ adapterType: 'quickbooks_desktop', clientId: 'client-1' })
      );
      expect(repo.errors).toEqual([]);
      expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
    });

    it('treats a Desktop service or discount mapping without an item name as unmapped', async () => {
      const resolver = createFakeResolver({
        resolveClientMapping: vi.fn(async () => ({ external_entity_id: 'Acme Corp', source: 'company' })),
        resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'Sales', metadata: null, source: 'service' })),
        resolveDiscountMapping: vi.fn(async () => ({ external_entity_id: 'Discounts Given', metadata: { qbdItem: ' ' }, source: 'discount' })),
      });
      const state = desktopState({
        lines: [makeCanonicalLine(), makeCanonicalLine({ line_id: 'line-2', document_line_id: 'charge-2' })],
        charges: [
          { item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: null },
          { item_id: 'charge-2', invoice_id: 'inv-1', service_id: null, is_discount: true, tax_region: null },
        ],
        chargeDetails: [
          { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
          { item_id: 'charge-2', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
        ],
      });
      const { repo } = await run(state, resolver);

      expect(repo.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'missing_service_mapping',
            metadata: expect.objectContaining({ alga_entity_id: 'svc-1', desktop_account: 'Sales', desktop_mapping_source: 'service' }),
          }),
          expect.objectContaining({
            code: 'missing_discount_mapping',
            metadata: expect.objectContaining({ desktop_account: 'Discounts Given', desktop_mapping_source: 'discount' }),
          }),
        ])
      );
      expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
    });

    it('requires a tax code mapping for taxed regions but not a payment term mapping', async () => {
      const resolver = createFakeResolver({
        resolveClientMapping: vi.fn(async () => ({ external_entity_id: 'Acme Corp', source: 'company' })),
        resolveServiceMapping: vi.fn(async () => ({ external_entity_id: 'Sales', metadata: { qbdItem: 'Laptop' }, source: 'service' })),
        resolveTaxCodeMapping: vi.fn(async () => null),
        resolvePaymentTermMapping: vi.fn(async () => null),
      });
      const state = desktopState({
        charges: [{ item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'CA' }],
      });
      const { repo } = await run(state, resolver);

      expect(resolver.resolveTaxCodeMapping).toHaveBeenCalledWith(
        expect.objectContaining({ adapterType: 'quickbooks_desktop', taxRegionId: 'CA' })
      );
      expect(resolver.resolvePaymentTermMapping).not.toHaveBeenCalled();
      expect(repo.errors).toEqual([expect.objectContaining({ code: 'missing_tax_mapping' })]);
    });

    it('reports unmapped clients, services and discounts with the Alga entity for the create-as-new prompt', async () => {
      const resolver = createFakeResolver({
        resolveClientMapping: vi.fn(async () => null),
        resolveServiceMapping: vi.fn(async () => null),
        resolveDiscountMapping: vi.fn(async () => null),
      });
      const state = desktopState({
        lines: [makeCanonicalLine(), makeCanonicalLine({ line_id: 'line-2', document_line_id: 'charge-2' })],
        charges: [
          { item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: null },
          { item_id: 'charge-2', invoice_id: 'inv-1', service_id: null, is_discount: true, tax_region: null },
        ],
        chargeDetails: [
          { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
          { item_id: 'charge-2', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
        ],
      });
      const { repo } = await run(state, resolver);

      expect(repo.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'missing_client_mapping',
            metadata: expect.objectContaining({ alga_entity_type: 'client', alga_entity_id: 'client-1', alga_name: 'Acme Corp' }),
          }),
          expect.objectContaining({
            code: 'missing_service_mapping',
            metadata: expect.objectContaining({
              alga_entity_type: 'service',
              alga_entity_id: 'svc-1',
              alga_name: 'Laptop',
              item_kind: 'product',
            }),
          }),
          expect.objectContaining({
            code: 'missing_discount_mapping',
            metadata: expect.objectContaining({ alga_entity_type: 'discount' }),
          }),
        ])
      );
      expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
    });
  });

  describe('Xero tax-code mapping pre-export validation', () => {
    const SERVICE_UUID = '11111111-2222-3333-4444-555555555555';

    function xeroState(overrides: Partial<FakeState> = {}): FakeState {
      return baseState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'xero', target_realm: 'xero-conn-1' },
        invoices: [{ invoice_id: 'inv-1', invoice_number: 'INV-2026-0042', client_id: 'client-1', tax_source: 'pending_external' }],
        clients: [{ client_id: 'client-1', client_name: 'Acme Corp', region_code: 'US-NY' }],
        services: [{ service_id: SERVICE_UUID, service_name: 'Managed Support' }],
        charges: [{
          item_id: 'charge-1',
          invoice_id: 'inv-1',
          service_id: SERVICE_UUID,
          description: 'Monthly support',
          tax_region: null,
          tax_treatment: 'taxable',
          is_taxable: false,
          is_discount: false
        }],
        taxRegions: [
          { region_code: 'DEFAULT', region_name: 'Default' },
          { region_code: 'US-NY', region_name: 'New York' },
        ],
        ...overrides,
      });
    }

    it('fails draft delegated (pending_external) Xero invoices with unmapped client tax region and persists structured metadata', async () => {
      const resolver = createFakeResolver({
        resolveTaxCodeMapping: vi.fn(async ({ taxRegionId }: { taxRegionId: string }) =>
          taxRegionId === 'DEFAULT' ? { external_entity_id: 'OUTPUT', source: 'tax_code' } : null
        ),
      });
      const { repo } = await run(xeroState(), resolver);

      expect(repo.errors).toHaveLength(1);
      const err = repo.errors[0];
      expect(err.code).toBe('missing_tax_mapping');
      expect(err.message).toContain('INV-2026-0042');
      expect(err.message).toContain('Monthly support');
      expect(err.message).toContain('Managed Support');
      expect(err.message).toContain('New York (US-NY)');
      expect(err.message).toContain('Settings → Integrations → Accounting → Xero → Tax codes');
      expect(err.message).not.toContain(SERVICE_UUID);
      expect(err.metadata).toEqual(expect.objectContaining({
        adapter_type: 'xero',
        target_realm: 'xero-conn-1',
        invoice_id: 'inv-1',
        invoice_number: 'INV-2026-0042',
        invoice_charge_id: 'charge-1',
        service_id: SERVICE_UUID,
        service_name: 'Managed Support',
        tax_region: 'US-NY',
        tax_region_name: 'New York',
      }));
      expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
    });

    it('fails finalized internal-tax and external-tax Xero invoices referencing an unmapped tax region', async () => {
      const resolver = createFakeResolver({ resolveTaxCodeMapping: vi.fn(async () => null) });

      const internalResult = await run(
        xeroState({
          invoices: [{ invoice_id: 'inv-1', invoice_number: 'INV-INT-1', client_id: 'client-1', tax_source: 'internal' }],
          charges: [{
            item_id: 'charge-1',
            invoice_id: 'inv-1',
            service_id: SERVICE_UUID,
            description: 'Endpoint monitoring',
            tax_region: 'US-NY',
            is_taxable: true,
            is_discount: false
          }],
        }),
        resolver
      );
      expect(internalResult.repo.errors).toEqual([
        expect.objectContaining({
          code: 'missing_tax_mapping',
          message: expect.stringContaining('New York (US-NY)'),
          metadata: expect.objectContaining({ invoice_id: 'inv-1', tax_region: 'US-NY', tax_region_name: 'New York' }),
        }),
      ]);

      const externalResult = await run(
        xeroState({
          invoices: [{ invoice_id: 'inv-1', invoice_number: 'INV-EXT-1', client_id: 'client-1', tax_source: 'external' }],
          charges: [{
            item_id: 'charge-1',
            invoice_id: 'inv-1',
            service_id: SERVICE_UUID,
            description: 'Endpoint monitoring',
            tax_region: 'US-NY',
            tax_treatment: 'taxable',
            external_tax_code: null,
            is_taxable: true,
            is_discount: false
          }],
        }),
        resolver
      );
      expect(externalResult.repo.errors).toEqual([
        expect.objectContaining({
          code: 'missing_tax_mapping',
          metadata: expect.objectContaining({ invoice_id: 'inv-1', tax_region: 'US-NY' }),
        }),
      ]);
    });

    it('skips per-region tax mapping checks for tax-provider invoices on Xero', async () => {
      const resolver = createFakeResolver({ resolveTaxCodeMapping: vi.fn(async () => null) });
      const { repo } = await run(
        xeroState({
          invoices: [{
            invoice_id: 'inv-1',
            invoice_number: 'INV-PROV-1',
            client_id: 'client-1',
            tax_source: 'internal',
            tax_provider: 'fake',
          }],
          charges: [{
            item_id: 'charge-1',
            invoice_id: 'inv-1',
            service_id: SERVICE_UUID,
            description: 'Provider-taxed service',
            tax_region: 'US-NY',
            tax_treatment: 'taxable',
            is_taxable: true,
            is_discount: false,
            tax_amount: 873,
          }],
        }),
        resolver
      );

      expect(repo.errors).toEqual([]);
      expect(resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
      expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
    });

    it('skips explicit non_taxable, legacy exempt, internal non-taxable, and discount lines', async () => {
      const resolver = createFakeResolver({ resolveTaxCodeMapping: vi.fn(async () => null) });

      for (const chargeOverride of [
        { tax_treatment: 'non_taxable', is_taxable: false, tax_region: 'US-NY' },
        { tax_treatment: null, is_taxable: false, is_discount: false, tax_region: 'US-NY' },
        { is_discount: true, service_id: null, tax_region: 'US-NY' },
      ]) {
        const { repo } = await run(
          xeroState({
            charges: [{
              item_id: 'charge-1',
              invoice_id: 'inv-1',
              service_id: SERVICE_UUID,
              description: 'Exempt or discount line',
              ...chargeOverride,
            }],
          }),
          resolver
        );
        expect(repo.errors).toEqual([]);
        expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
      }

      const internalExempt = await run(
        xeroState({
          invoices: [{ invoice_id: 'inv-1', invoice_number: 'INV-INT-EX', client_id: 'client-1', tax_source: 'internal' }],
          charges: [{
            item_id: 'charge-1',
            invoice_id: 'inv-1',
            service_id: SERVICE_UUID,
            description: 'Non-taxable internal line',
            tax_region: 'US-NY',
            tax_treatment: 'taxable',
            is_taxable: false,
            is_discount: false,
          }],
        }),
        resolver
      );
      expect(internalExempt.repo.errors).toEqual([]);
    });

    it('passes once the referenced tax region has a Xero tax-code mapping', async () => {
      const resolver = createFakeResolver({
        resolveTaxCodeMapping: vi.fn(async ({ taxRegionId }: { taxRegionId: string }) =>
          taxRegionId === 'US-NY' ? { external_entity_id: 'OUTPUT2', source: 'tax_code' } : null
        ),
      });
      const { repo } = await run(xeroState(), resolver);

      expect(repo.errors).toEqual([]);
      expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
    });

    it('fails delegated taxable lines with no tax region and no service tax type', async () => {
      const resolver = createFakeResolver({ resolveTaxCodeMapping: vi.fn(async () => null) });
      const { repo } = await run(
        xeroState({
          clients: [{ client_id: 'client-1', client_name: 'Acme Corp', region_code: null }],
          charges: [{
            item_id: 'charge-1',
            invoice_id: 'inv-1',
            service_id: SERVICE_UUID,
            description: 'Unconfigured tax line',
            tax_region: null,
            tax_treatment: 'taxable',
            is_taxable: true,
            is_discount: false,
          }],
        }),
        resolver
      );

      expect(repo.errors).toEqual([
        expect.objectContaining({
          code: 'missing_tax_mapping',
          message: expect.stringContaining('no tax region or Xero tax type is configured'),
          metadata: expect.objectContaining({ invoice_id: 'inv-1', tax_region: null }),
        }),
      ]);
    });
  });

  describe('Tax provider invoices on QuickBooks adapters', () => {
    it.each([
      ['quickbooks_online', 'realm-1'],
      ['quickbooks_csv', null],
      ['quickbooks_desktop', null],
    ] as const)(
      'passes %s with multiple regions and null tax_region when a single provider tax mapping exists, without calling resolveTaxCodeMapping',
      async (adapterType, targetRealm) => {
        const resolver = createFakeResolver({
          resolveClientMapping: vi.fn(async () => ({ external_entity_id: 'Acme Corp', source: 'company' })),
          resolveServiceMapping: vi.fn(async () => ({
            external_entity_id: 'Sales',
            metadata: { qbdItem: 'Managed Backup' },
            source: 'service',
          })),
          resolveTaxCodeMapping: vi.fn(async () => null),
          resolveProviderTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'TAX', source: 'tax_code' })),
        });
        const state = baseState({
          batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: adapterType, target_realm: targetRealm },
          invoices: [{ invoice_id: 'inv-1', client_id: 'client-1', tax_source: 'internal', tax_provider: 'fake' }],
          lines: [
            makeCanonicalLine({ line_id: 'line-1', document_line_id: 'charge-1' }),
            makeCanonicalLine({ line_id: 'line-2', document_line_id: 'charge-2' }),
            makeCanonicalLine({ line_id: 'line-3', document_line_id: 'charge-3' }),
          ],
          charges: [
            { item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'US-NY', is_taxable: true, tax_amount: 873 },
            { item_id: 'charge-2', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'US-CA', is_taxable: true, tax_amount: 510 },
            { item_id: 'charge-3', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: null, is_taxable: true, tax_amount: 400 },
          ],
          chargeDetails: [
            { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
            { item_id: 'charge-2', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
            { item_id: 'charge-3', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
          ],
        });

        const { repo } = await run(state, resolver);

        expect(repo.errors).toEqual([]);
        expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
        expect(resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
        expect(resolver.resolveProviderTaxCodeMapping).toHaveBeenCalledTimes(1);
        expect(resolver.resolveProviderTaxCodeMapping).toHaveBeenCalledWith({
          tenantId: TENANT,
          adapterType,
          targetRealm,
        });
      }
    );

    it('reports missing_tax_mapping once per batch when provider tax mapping is absent on taxable or taxed lines', async () => {
      const resolver = createFakeResolver({
        resolveProviderTaxCodeMapping: vi.fn(async () => null),
      });
      const state = baseState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_online', target_realm: 'realm-1' },
        invoices: [{ invoice_id: 'inv-1', client_id: 'client-1', tax_source: 'internal', tax_provider: 'fake' }],
        lines: [
          makeCanonicalLine({ line_id: 'line-1', document_line_id: 'charge-1' }),
          makeCanonicalLine({ line_id: 'line-2', document_line_id: 'charge-2' }),
        ],
        charges: [
          { item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: null, is_taxable: true, tax_amount: 873 },
          { item_id: 'charge-2', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'US-NY', is_taxable: false, tax_amount: 125 },
        ],
        chargeDetails: [
          { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
          { item_id: 'charge-2', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
        ],
      });

      const { repo } = await run(state, resolver);

      expect(repo.errors).toEqual([
        expect.objectContaining({
          code: 'missing_tax_mapping',
          line_id: 'line-1',
          metadata: expect.objectContaining({
            alga_entity_type: PROVIDER_TAX_MAPPING_ENTITY_TYPE,
            alga_entity_id: PROVIDER_TAX_MAPPING_ID,
            tax_provider: 'fake',
          }),
        }),
      ]);
      expect(resolver.resolveProviderTaxCodeMapping).toHaveBeenCalledTimes(1);
      expect(resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
      expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'needs_attention' });
    });

    it('passes without a provider tax mapping when all provider invoice lines are non-taxable with zero tax', async () => {
      const resolver = createFakeResolver({
        resolveProviderTaxCodeMapping: vi.fn(async () => null),
      });
      const state = baseState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_online', target_realm: 'realm-1' },
        invoices: [{ invoice_id: 'inv-1', client_id: 'client-1', tax_source: 'internal', tax_provider: 'fake' }],
        lines: [
          makeCanonicalLine({ line_id: 'line-1', document_line_id: 'charge-1' }),
          makeCanonicalLine({ line_id: 'line-2', document_line_id: 'charge-2' }),
        ],
        charges: [
          { item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'US-NY', is_taxable: false, tax_amount: 0 },
          { item_id: 'charge-2', invoice_id: 'inv-1', service_id: null, is_discount: true, is_taxable: false, tax_amount: 0 },
        ],
        chargeDetails: [
          { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
          { item_id: 'charge-2', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
        ],
      });

      const { repo } = await run(state, resolver);

      expect(repo.errors).toEqual([]);
      expect(repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
      expect(resolver.resolveProviderTaxCodeMapping).not.toHaveBeenCalled();
      expect(resolver.resolveTaxCodeMapping).not.toHaveBeenCalled();
    });

    it('enforces US AST allowed line tax codes on the provider tax mapping and accepts TAX/NON', async () => {
      allowedLineTaxCodesMock.mockResolvedValue(PSEUDO_CODES);
      const state = baseState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_online', target_realm: 'realm-1' },
        invoices: [{ invoice_id: 'inv-1', client_id: 'client-1', tax_source: 'internal', tax_provider: 'fake' }],
        lines: [
          makeCanonicalLine({ line_id: 'line-1', document_line_id: 'charge-1' }),
          makeCanonicalLine({ line_id: 'line-2', document_line_id: 'charge-2' }),
        ],
        charges: [
          { item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: null, is_taxable: true, tax_amount: 873 },
          { item_id: 'charge-2', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: null, is_taxable: true, tax_amount: 400 },
        ],
        chargeDetails: [
          { item_id: 'charge-1', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
          { item_id: 'charge-2', service_period_start: P1_START, service_period_end: P1_END, billing_timing: 'advance' },
        ],
      });

      const invalidResolver = createFakeResolver({
        resolveProviderTaxCodeMapping: vi.fn(async () => ({
          external_entity_id: '2',
          metadata: { externalDisplayName: 'California Sales Tax' },
          source: 'tax_code',
        })),
      });
      const invalidRun = await run(state, invalidResolver);
      expect(invalidRun.repo.errors).toEqual([
        expect.objectContaining({
          code: 'invalid_tax_mapping',
          line_id: 'line-1',
          metadata: expect.objectContaining({
            alga_entity_type: PROVIDER_TAX_MAPPING_ENTITY_TYPE,
            alga_entity_id: PROVIDER_TAX_MAPPING_ID,
            tax_provider: 'fake',
            external_entity_id: '2',
            external_display_name: 'California Sales Tax',
          }),
        }),
      ]);

      for (const allowedCode of ['TAX', 'NON']) {
        const validResolver = createFakeResolver({
          resolveProviderTaxCodeMapping: vi.fn(async () => ({ external_entity_id: allowedCode, source: 'tax_code' })),
        });
        const validRun = await run(state, validResolver);
        expect(validRun.repo.errors).toEqual([]);
        expect(validRun.repo.updateBatchStatus).toHaveBeenCalledWith('batch-1', { status: 'ready' });
      }
    });

    it('keeps non-provider invoices on per-region tax mapping without calling resolveProviderTaxCodeMapping', async () => {
      const resolver = createFakeResolver({
        resolveTaxCodeMapping: vi.fn(async () => ({ external_entity_id: 'TAX', source: 'tax_code' })),
        resolveProviderTaxCodeMapping: vi.fn(async () => null),
      });
      const state = baseState({
        batch: { batch_id: 'batch-1', tenant: TENANT, adapter_type: 'quickbooks_online', target_realm: 'realm-1' },
        invoices: [{ invoice_id: 'inv-1', client_id: 'client-1', tax_source: 'internal', tax_provider: null }],
        charges: [
          { item_id: 'charge-1', invoice_id: 'inv-1', service_id: 'svc-1', tax_region: 'US-NY', is_taxable: true, tax_amount: 800 },
        ],
      });

      const { repo } = await run(state, resolver);

      expect(repo.errors).toEqual([]);
      expect(resolver.resolveTaxCodeMapping).toHaveBeenCalledWith(
        expect.objectContaining({ adapterType: 'quickbooks_online', taxRegionId: 'US-NY' })
      );
      expect(resolver.resolveProviderTaxCodeMapping).not.toHaveBeenCalled();
    });
  });
});
