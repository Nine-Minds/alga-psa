import { beforeEach, describe, expect, it, vi } from 'vitest';
import { currencyFractionDigits } from '@alga-psa/core';
import type { AccountingExportAdapterContext, AccountingExportLine } from '@alga-psa/types';
import { startSeatExportEmulator } from './fixedPlanSeatEmulators.testSupport';

/**
 * alga-2026-0003122: a fixed-plan charge is one serviceless parent plus one
 * allocation row per plan service, and expansion refuses to export unless the
 * allocation tax sums to the parent tax. When tax is delegated to the accounting
 * system both levels read 0 (pending_external) or carry the imported amount
 * split across the allocations (external), so the exported child lines stay
 * consistent with the parent either way.
 *
 * Same in-memory tenant-facade harness as exportCurrencyScaling.test.ts.
 */

const harness = vi.hoisted(() => {
  const rows: Record<string, any[]> = {};
  const tableName = (expr: string) => expr.split(/\s+as\s+/i)[0].trim();
  const builder = (list: any[]) => {
    let selected = list;
    const qb: any = {};
    for (const method of [
      'select', 'whereNull', 'whereNotNull', 'whereRaw',
      'andWhere', 'orderBy', 'orderByRaw', 'limit', 'leftJoin', 'join', 'groupBy'
    ]) {
      qb[method] = () => qb;
    }
    qb.where = (criteria: Record<string, unknown> | string | ((query: any) => void), value?: unknown) => {
      if (typeof criteria === 'function') { criteria(qb); return qb; }
      selected = selected.filter((row) => typeof criteria === 'string'
        ? row[criteria.split('.').at(-1)!] === value
        : Object.entries(criteria).every(([key, expected]) => row[key.split('.').at(-1)!] === expected));
      return qb;
    };
    qb.whereIn = (column: string, values: unknown[]) => {
      selected = selected.filter((row) => values.includes(row[column.split('.').at(-1)!]));
      return qb;
    };
    qb.modify = (cb: (q: any) => void) => { cb(qb); return qb; };
    qb.update = async () => 1;
    qb.first = async () => selected[0] ?? null;
    qb.then = (resolve: any, reject?: any) => Promise.resolve(selected).then(resolve, reject);
    return qb;
  };
  const knex: any = (expr: string) => builder(rows[tableName(expr)] ?? []);
  knex.table = knex;
  // Charge expansion probes for the mid-period adjustments table before it
  // projects contract-change descriptions; these fixtures carry none.
  knex.schema = { hasTable: async () => false };
  const tenantDb = () => ({
    table: (expr: string) => builder(rows[tableName(expr)] ?? []),
    // The fake resolves joined tables by name, so a tenant join is a no-op here.
    tenantJoin: () => undefined
  });
  return { rows, knex, tenantDb, secrets: new Map<string, string>(), emulatorCatalog: false };
});

vi.mock('@alga-psa/core/secrets', () => ({
  getSecretProviderInstance: async () => ({
    getAppSecret: async () => undefined,
    getTenantSecret: async (_tenant: string, name: string) => harness.secrets.get(name),
    setTenantSecret: async () => { throw new Error('Unexpected credential write'); }
  })
}));

vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createTenantKnex: vi.fn(async () => ({ knex: harness.knex, tenant: 'tenant-x' })),
  tenantDb: vi.fn(() => harness.tenantDb()),
  withTransaction: vi.fn(async (knex: any, cb: (trx: any) => Promise<unknown>) => cb(knex))
}));

vi.mock('../../../../../packages/billing/src/services/accountingMappingResolver', () => ({
  AccountingMappingResolver: class {
    resolveServiceMapping = vi.fn(async ({ serviceId }: { serviceId: string }) => ({
      external_entity_id: `item-${serviceId}`,
      metadata: { name: 'Managed service', itemCode: harness.emulatorCatalog ? 'MSP' : `CODE-${serviceId}`, accountCode: '200', taxType: 'OUTPUT' }
    }));
    resolveDiscountMapping = vi.fn(async () => null);
    resolveTaxCodeMapping = vi.fn(async () => null);
    resolvePaymentTermMapping = vi.fn(async () => null);
    resolveClientMapping = vi.fn(async () => null);
    ensureCompanyMapping = vi.fn(async () => null);
    static create = vi.fn(async () => new this());
  }
}));

vi.mock('../../../../../packages/billing/src/services/accountingSync/accountingSyncSettings', () => ({
  getAccountingSyncSettings: vi.fn(async () => ({
    defaultExpenseAccountRef: null,
    autoProvisionCustomers: false,
    defaultClassRef: null,
    defaultDepartmentRef: null
  }))
}));

vi.mock('@alga-psa/integrations/lib/qbo/qboTaxSettings', () => ({
  isQboAutomatedSalesTaxEnabled: vi.fn(async () => false)
}));

vi.mock('@alga-psa/integrations/lib/qbo/qboCompanyCountry', () => ({
  getQboCompanyCountry: vi.fn(async () => null),
  isQboUnitedStatesCompany: vi.fn(async () => true),
  isUnitedStatesQboCountry: (country: string | null) => country === 'US'
}));

vi.mock('@alga-psa/integrations/lib/qbo/qboClientService', () => ({
  QboClientService: { create: vi.fn() },
  getDefaultQboRealmId: vi.fn(async () => 'realm-1')
}));

vi.mock('@alga-psa/shared/billingClients/billingProfileExternalMapping', () => ({
  CLIENT_ENTITY_TYPE: 'client',
  BILLING_PROFILE_ENTITY_TYPE: 'billing_profile',
  resolveInvoiceExportTarget: vi.fn(async (_knex: unknown, _tenant: string, clientId: string, clientName: string) => ({
    algaEntityType: 'client',
    algaEntityId: clientId,
    clientId,
    displayName: clientName,
    isSubCustomer: false
  }))
}));

const TENANT = 'tenant-x';
const REALM = 'realm-1';
const CLIENT = 'client-1';
const INVOICE = 'invoice-1';
const PARENT = 'charge-fixed-1';
/** EQUIT-shaped plan: a 25000 line plus an evenly split 68000 bundle. */
const ALLOCATIONS = [
  { detailId: 'detail-1', serviceId: 'svc-1', allocated: 25_000 },
  { detailId: 'detail-2', serviceId: 'svc-2', allocated: 34_000 },
  { detailId: 'detail-3', serviceId: 'svc-3', allocated: 34_000 }
];
const NET_TOTAL = ALLOCATIONS.reduce((sum, allocation) => sum + allocation.allocated, 0);
const NOW = '2026-01-01T00:00:00.000Z';

function seedFixedPlanInvoice(
  adapterType: string,
  taxSource: 'pending_external' | 'external',
  parentTax: number,
  detailTaxes: number[]
): Array<Partial<AccountingExportLine>> {
  harness.rows.invoices = [{
    invoice_id: INVOICE, invoice_number: 'INV-000013', po_number: null,
    invoice_date: '2026-01-05', due_date: '2026-02-04', total_amount: NET_TOTAL + parentTax,
    client_id: CLIENT, currency_code: 'AUD', exchange_rate_basis_points: null,
    invoice_type: 'standard', billing_profile_id: null, tax_source: taxSource
  }];
  harness.rows.invoice_charges = [{
    item_id: PARENT, invoice_id: INVOICE, service_id: null, description: 'Managed Services Plan',
    quantity: 1, unit_price: NET_TOTAL, total_price: NET_TOTAL + parentTax, net_amount: NET_TOTAL,
    tax_amount: parentTax, is_taxable: true, is_discount: false, is_manual: false, tax_region: null
  }];
  // One row per allocation; the fake joins by table name, so the detail and
  // fixed-detail columns the expansion selects live on the same row.
  harness.rows.invoice_charge_details = ALLOCATIONS.map((allocation, index) => ({
    item_id: PARENT, item_detail_id: allocation.detailId, service_id: allocation.serviceId,
    allocated_amount: allocation.allocated, tax_amount: detailTaxes[index]
  }));
  harness.rows.clients = [{ client_id: CLIENT, client_name: 'Equit Pty Ltd', billing_email: null, payment_terms: null }];
  harness.rows.tenant_external_entity_mappings = [{
    id: 'map-1', integration_type: adapterType, alga_entity_type: 'client', alga_entity_id: CLIENT,
    external_entity_id: 'external-contact-1', external_realm_id: REALM, metadata: null
  }];
  return [{
    document_id: INVOICE, document_line_id: PARENT, client_id: CLIENT,
    amount_cents: NET_TOTAL + parentTax, currency_code: 'AUD'
  }];
}

function context(
  adapterType: string,
  lines: Array<Partial<AccountingExportLine>>,
  delegated: boolean
): AccountingExportAdapterContext {
  return {
    batch: {
      tenant: TENANT, batch_id: 'batch-1', adapter_type: adapterType, target_realm: REALM,
      export_type: 'invoice', status: 'pending', queued_at: NOW, created_at: NOW, updated_at: NOW
    } as any,
    lines: lines.map((line, index) => ({
      tenant: TENANT, line_id: `line-${index + 1}`, batch_id: 'batch-1', status: 'pending',
      created_at: NOW, updated_at: NOW, ...line
    })) as AccountingExportLine[],
    // accountingExportService maps pending_external -> 'delegate' (tax excluded)
    // and external -> 'import_pending' (Alga's imported tax is authoritative).
    taxDelegationMode: delegated ? 'delegate' : 'import_pending',
    excludeTaxFromExport: delegated
  } as AccountingExportAdapterContext;
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.secrets.clear();
  harness.emulatorCatalog = false;
  for (const key of Object.keys(harness.rows)) delete harness.rows[key];
});

describe('Xero export of a fixed-plan invoice with delegated tax', () => {
  it('sends net-only child lines while tax is pending in Xero', async () => {
    const { XeroAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/xeroAdapter');
    const adapter = new XeroAdapter();
    const lines = seedFixedPlanInvoice('xero', 'pending_external', 0, [0, 0, 0]);

    const result = await adapter.transform(context('xero', lines, true));
    const payload = result.documents[0].payload as any;

    expect(payload.invoice.lines.map((line: any) => line.amountCents)).toEqual([25_000, 34_000, 34_000]);
    expect(payload.invoice.lines.every((line: any) => line.taxAmountCents === null)).toBe(true);
    expect(payload.invoice.lines.every((line: any) => line.taxComponents === null)).toBe(true);
    // Xero still learns which tax to apply itself.
    expect(payload.invoice.lines.every((line: any) => line.taxType === 'OUTPUT')).toBe(true);
    expect(payload.invoice.amountCents).toBe(NET_TOTAL);
    expect(payload.chargeIds).toEqual(['detail-1', 'detail-2', 'detail-3']);
    expect(payload.chargeLineage.every((entry: any) => entry.parentChargeId === PARENT)).toBe(true);
    expect(result.metadata?.taxExcluded).toBe(true);
  });

  it('sends each allocation its share of the imported tax once tax is external', async () => {
    const { XeroAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/xeroAdapter');
    const adapter = new XeroAdapter();
    // Shares written by distributeExternalTaxToFixedDetails for an odd total.
    const lines = seedFixedPlanInvoice('xero', 'external', 2_501, [672, 914, 915]);

    const result = await adapter.transform(context('xero', lines, false));
    const payload = result.documents[0].payload as any;

    expect(payload.invoice.lines.map((line: any) => line.taxAmountCents)).toEqual([672, 914, 915]);
    const exportedTax = payload.invoice.lines.reduce((sum: number, line: any) => sum + line.taxAmountCents, 0);
    expect(exportedTax).toBe(2_501);
    expect(payload.invoice.amountCents).toBe(NET_TOTAL);
  });
});

describe('QuickBooks Online export of a fixed-plan invoice with delegated tax', () => {
  it('omits the tax total while tax is pending in QuickBooks', async () => {
    const { QuickBooksOnlineAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/quickBooksOnlineAdapter');
    const adapter = new QuickBooksOnlineAdapter();
    const lines = seedFixedPlanInvoice('quickbooks_online', 'pending_external', 0, [0, 0, 0]);

    const result = await adapter.transform(context('quickbooks_online', lines, true));
    const invoice = (result.documents[0].payload as any).invoice;

    expect(invoice.Line.map((line: any) => line.Amount)).toEqual([250, 340, 340]);
    expect(invoice.TxnTaxDetail).toBeUndefined();
    expect(invoice.Line.map((line: any) => line.SalesItemLineDetail.ItemRef.value))
      .toEqual(['item-svc-1', 'item-svc-2', 'item-svc-3']);
  });

  it('reports the imported tax total as the sum of the allocation shares', async () => {
    const { QuickBooksOnlineAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/quickBooksOnlineAdapter');
    const adapter = new QuickBooksOnlineAdapter();
    const lines = seedFixedPlanInvoice('quickbooks_online', 'external', 2_501, [672, 914, 915]);

    const result = await adapter.transform(context('quickbooks_online', lines, false));
    const invoice = (result.documents[0].payload as any).invoice;

    expect(invoice.Line.map((line: any) => line.Amount)).toEqual([250, 340, 340]);
    expect(invoice.TxnTaxDetail).toEqual({ TotalTax: 25.01 });
  });

  it('refuses the export when the allocations disagree with the parent', async () => {
    const { QuickBooksOnlineAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/quickBooksOnlineAdapter');
    const adapter = new QuickBooksOnlineAdapter();
    // The pre-fix state: parent zeroed for pending external tax, allocations
    // still carrying the billing engine's 10% GST.
    const lines = seedFixedPlanInvoice('quickbooks_online', 'pending_external', 0, [2_500, 3_400, 3_400]);

    await expect(adapter.transform(context('quickbooks_online', lines, true))).rejects.toThrow(
      `Fixed-plan allocation totals do not match charge ${PARENT} on invoice INV-000013: `
      + `parent net ${NET_TOTAL} / tax 0, allocations net ${NET_TOTAL} / tax 9300; repair the invoice before export.`
    );
  });
});


function seedSeatInvoice(
  adapterType: string, currency: string, seats: number, allocation: number,
  basis: 'unit' | 'bundle' | null = 'unit', tax = true
) {
  const net = 23196 + allocation;
  const parentTax = tax ? 2880 : 0;
  const total = net + parentTax;
  const lines = seedFixedPlanInvoice(adapterType, 'external', parentTax, tax ? [1920, 560, 400] : [0, 0, 0]);
  Object.assign(harness.rows.invoices[0], { total_amount: total, currency_code: currency });
  Object.assign(harness.rows.invoice_charges[0], {
    net_amount: net, total_price: total,
    bundle_presentation: basis === null ? null : { components: [
      { detailItemIds: ['detail-1'], pricingBasis: 'unit' },
      { detailItemIds: ['detail-2'], pricingBasis: basis },
      { detailItemIds: ['detail-3'], pricingBasis: 'bundle' },
    ] }
  });
  [[4, 4799, 19196], [seats, Math.round(allocation / seats), allocation], [2, 2000, 4000]].forEach(([quantity, rate, allocated_amount], i) =>
    Object.assign(harness.rows.invoice_charge_details[i], { quantity, rate, allocated_amount }));
  Object.assign(lines[0], { amount_cents: total, currency_code: currency });
  return { lines, net, total, parentTax };
}

describe('fixed-plan seat presentation across API adapters', () => {
  it.each([
    ['quickbooks_online', 'AUD', 4, 4, 1399.75],
    ['xero', 'AUD', 4, 4, 1399.75],
    ['quickbooks_online', 'JPY', 600, 600, 9.3316667],
    ['xero', 'JPY', 600, 1, 5599],
    ['quickbooks_online', 'JPY', 600000, 1, 5599],
    ['quickbooks_online', 'BHD', 99000, 1, 5596],
    ['xero', 'BHD', 99, 1, 5596],
    ['quickbooks_online', 'BHD', 8, 8, 699.5],
    ['xero', 'BHD', 8, 8, 699.5],
  ] as const)('%s preserves amounts and tax in %s with %i seats', async (adapterType, currency, seats, exportedSeats, price) => {
    const allocation = currency === 'BHD' ? 5596 : 5599;
    const { lines, net, total } = seedSeatInvoice(adapterType, currency, seats, allocation);
    const scale = 10 ** currencyFractionDigits(currency);
    const { QuickBooksOnlineAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/quickBooksOnlineAdapter');
    const { XeroAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/xeroAdapter');
    const adapter = adapterType === 'xero' ? new XeroAdapter() : new QuickBooksOnlineAdapter();
    const result = await adapter.transform(context(adapterType, lines, false));
    const invoice = JSON.parse(JSON.stringify((result.documents[0].payload as any).invoice));
    if (adapterType === 'xero') {
      expect(invoice.lines.map((line: any) => [line.quantity, line.unitAmountCents, line.amountCents, line.taxAmountCents, line.taxType]))
        .toEqual([[4, 4799, 19196, 1920, 'OUTPUT'], [exportedSeats, price, allocation, 560, 'OUTPUT'], [2, 2000, 4000, 400, 'OUTPUT']]);
      expect(invoice.lines.reduce((sum: number, line: any) => sum + line.amountCents + line.taxAmountCents, 0)).toBe(total);
      expect(invoice.amountCents).toBe(net);
      for (const line of invoice.lines) {
        expect(Math.round(line.quantity * line.unitAmountCents / scale * 100) / 100).toBe(Math.round(line.amountCents / scale * 100) / 100);
      }
    } else {
      expect(invoice.Line.map((line: any) => [line.SalesItemLineDetail.Qty, line.SalesItemLineDetail.UnitPrice, line.Amount]))
        .toEqual([[4, 4799 / scale, 19196 / scale], [exportedSeats, price / scale, allocation / scale], [2, 2000 / scale, 4000 / scale]]);
      for (const line of invoice.Line) {
        expect(Math.round(line.SalesItemLineDetail.Qty * line.SalesItemLineDetail.UnitPrice * 100) / 100).toBe(Math.round(line.Amount * 100) / 100);
      }
      expect(invoice.TxnTaxDetail).toEqual({ TotalTax: 2880 / scale });
      expect(invoice.Line.every((line: any) => line.SalesItemLineDetail.TaxCodeRef === undefined)).toBe(true);
      expect(invoice.Line.reduce((sum: number, line: any) => sum + Math.round(line.Amount * scale), 2880)).toBe(total);
    }
  });
});

describe.each(['qbo', 'xero'] as const)('%s fixed-plan seats over emulator HTTP', provider => {
  it.each([
    { name: 'prorated seats', currency: 'USD', seats: 4, allocation: 5599, qbo: [4, 13.9975], xero: [4, 13.9975] },
    { name: 'JPY target precision', currency: 'JPY', seats: 600, allocation: 5599, qbo: [600, 9.3316667], xero: [1, 5599] },
    { name: 'large quantity fallback', currency: 'JPY', seats: 600000, allocation: 5599, qbo: [1, 5599], xero: [1, 5599] },
    { name: '105-seat rounding boundary', currency: 'USD', seats: 105, allocation: 913, qbo: [105, 0.0869524], xero: [1, 9.13] },
    { name: 'QBO rounding boundary', currency: 'USD', seats: 105000, allocation: 913, qbo: [1, 9.13], xero: [1, 9.13] },
    { name: 'bundle proration', currency: 'USD', seats: 4, allocation: 5599, basis: 'bundle', qbo: [1, 55.99], xero: [1, 55.99] },
    { name: 'legacy proration', currency: 'USD', seats: 4, allocation: 5599, basis: null, qbo: [1, 55.99], xero: [1, 55.99] },
    { name: 'zero-tax invoice total', currency: 'USD', seats: 4, allocation: 5599, tax: false, qbo: [4, 13.9975], xero: [4, 13.9975] },
  ] as const)('$name preserves adapter lines on create, read and update', async sample => {
    const adapterType = provider === 'qbo' ? 'quickbooks_online' : 'xero';
    const tax = !('tax' in sample) || sample.tax;
    const { lines, net, total, parentTax } = seedSeatInvoice(
      adapterType, sample.currency, sample.seats, sample.allocation,
      'basis' in sample ? sample.basis : 'unit', tax
    );
    harness.emulatorCatalog = true;
    const emulator = await startSeatExportEmulator(provider, harness.secrets);
    try {
      // Use a real seeded contact; all pricing data still comes through shared
      // expansion and the actual adapter, never a handwritten invoice payload.
      harness.rows.tenant_external_entity_mappings[0].external_entity_id = emulator.contactId;
      const { QuickBooksOnlineAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/quickBooksOnlineAdapter');
      const { XeroAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/xeroAdapter');
      const adapter = provider === 'qbo' ? new QuickBooksOnlineAdapter() : new XeroAdapter();
      const result = await adapter.transform(context(adapterType, lines, false));
      const invoice = (result.documents[0].payload as any).invoice;
      const scale = 10 ** currencyFractionDigits(sample.currency);
      const expected = [[4, 4799 / scale, 19196 / scale], [...sample[provider], sample.allocation / scale], [2, 2000 / scale, 4000 / scale]];
      const check = (stored: any, response = true) => {
        const amounts = provider === 'qbo'
          ? stored.Line.map((line: any) => [line.SalesItemLineDetail.Qty, line.SalesItemLineDetail.UnitPrice, line.Amount])
          : stored.LineItems.map((line: any) => [line.Quantity, line.UnitAmount, line.LineAmount]);
        expect(amounts).toEqual(expected);
        expect(amounts.reduce((sum: number, line: number[]) => sum + Math.round(line[2] * scale), 0)).toBe(net);
        if (provider === 'qbo') {
          expect(stored.CurrencyRef.value).toBe(sample.currency);
          expect(stored.CustomerRef.value).toBe(emulator.contactId);
          expect(stored.TxnTaxDetail).toEqual(invoice.TxnTaxDetail);
          expect(stored.TxnTaxDetail?.TotalTax ?? 0).toBe(parentTax / scale);
          expect(stored.Line.map((line: any) => line.SalesItemLineDetail.TaxCodeRef))
            .toEqual(invoice.Line.map((line: any) => line.SalesItemLineDetail.TaxCodeRef));
          // Non-AST QBO simulator totals omit supplied TxnTaxDetail on create
          // and update. Assert its supported net total and the implied gross
          // separately, rather than claiming it computes imported tax.
          if (response) expect(stored.TotalAmt).toBe(net / scale);
          expect(Math.round((net / scale + (stored.TxnTaxDetail?.TotalTax ?? 0)) * scale)).toBe(total);
        } else {
          expect(stored.CurrencyCode).toBe(sample.currency);
          expect(stored.Contact.ContactID).toBe(emulator.contactId);
          expect(stored.LineItems.map((line: any) => [line.TaxAmount, line.TaxType]))
            .toEqual((tax ? [1920, 560, 400] : [0, 0, 0]).map(amount => [amount / scale, 'OUTPUT']));
          expect(stored.LineItems.reduce((sum: number, line: any) => sum + Math.round((line.LineAmount + line.TaxAmount) * scale), 0)).toBe(total);
          // Xero calculates the summary fields from the lines it stored; the
          // adapter's request carries none.
          if (response) {
            expect(Math.round(stored.TotalTax * scale)).toBe(tax ? 2880 : 0);
            expect(Math.round(stored.Total * scale)).toBe(total);
          } else {
            expect(stored.Total).toBeUndefined();
            expect(stored.TotalTax).toBeUndefined();
          }
        }
      };
      const created = await emulator.write(invoice);
      const id = provider === 'qbo' ? created.Id : created.InvoiceID;
      check(created);
      check(await emulator.read(id));
      const updated = await emulator.write(invoice, created);
      expect(provider === 'qbo' ? updated.Id : updated.InvoiceID).toBe(id);
      if (provider === 'qbo') expect(updated.SyncToken).toBe('1');
      check(updated);
      check(await emulator.read(id));
      expect(emulator.writes).toHaveLength(2);
      for (const request of emulator.writes) {
        expect(request.status).toBe(200);
        if (provider === 'xero') expect(request.url).toBe('/api.xro/2.0/Invoices?unitdp=4');
        check(provider === 'qbo' ? request.body : request.body.Invoices[0], false);
      }

      // Reject a corrupted copy of the real adapter/client wire output. QBO
      // validates creates only, so this control deliberately has no remote ID.
      const invalid = structuredClone(provider === 'qbo' ? emulator.writes[0].body : emulator.writes[0].body.Invoices[0]);
      if (provider === 'qbo') invalid.Line[1].SalesItemLineDetail.UnitPrice += 1;
      else invalid.LineItems[1].UnitAmount += 1;
      await emulator.reject(invalid);
      // Xero also rejects the known serialized half-cent and JPY failures on
      // update; its persisted invoice must remain intact after rejection.
      if (provider === 'xero' && ['105-seat rounding boundary', 'JPY target precision'].includes(sample.name)) {
        const boundary = structuredClone(emulator.writes[1].body.Invoices[0]);
        Object.assign(boundary.LineItems[1], { Quantity: sample.seats,
          UnitAmount: sample.currency === 'JPY' ? 9.3317 : 0.087 });
        await emulator.reject(boundary);
      }
      check(await emulator.read(id));
      expect(await emulator.journal()).toEqual([
        { method: 'POST', status: 200 }, { method: 'GET', status: 200 },
        { method: 'POST', status: 200 }, { method: 'GET', status: 200 },
        { method: 'POST', status: 400 },
        ...(provider === 'xero' && ['105-seat rounding boundary', 'JPY target precision'].includes(sample.name)
          ? [{ method: 'POST', status: 400 }] : []),
        { method: 'GET', status: 200 }
      ]);
    } finally {
      await emulator.stop();
    }
  });
});

describe('QBO serialized unit-price precision', () => {
  it.each([
    ['USD', 0.7433333, 2.23],
    ['JPY', 74.3333333, 223],
  ] as const)('keeps three-seat prices within seven decimals in %s', async (currency, price, amount) => {
    const { lines, net, total, parentTax } = seedSeatInvoice('quickbooks_online', currency, 3, 223);
    const emulator = await startSeatExportEmulator('qbo', harness.secrets);
    try {
      harness.rows.tenant_external_entity_mappings[0].external_entity_id = emulator.contactId;
      const { QuickBooksOnlineAdapter } = await import('../../../../../packages/billing/src/adapters/accounting/quickBooksOnlineAdapter');
      const result = await new QuickBooksOnlineAdapter().transform(context('quickbooks_online', lines, false));
      const invoice = (result.documents[0].payload as any).invoice;
      const scale = 10 ** currencyFractionDigits(currency);
      const check = (stored: any) => {
        expect(stored.Line[1]).toMatchObject({
          Amount: amount, SalesItemLineDetail: { Qty: 3, UnitPrice: price }
        });
        for (const line of stored.Line) {
          expect(JSON.stringify(line.SalesItemLineDetail.UnitPrice)).toMatch(/^\d+(\.\d{1,7})?$/);
        }
        expect(stored.TxnTaxDetail).toEqual({ TotalTax: parentTax / scale });
        expect(stored.Line.map((line: any) => line.SalesItemLineDetail.TaxCodeRef))
          .toEqual(invoice.Line.map((line: any) => line.SalesItemLineDetail.TaxCodeRef));
        expect(stored.Line.reduce((sum: number, line: any) => sum + Math.round(line.Amount * scale), parentTax)).toBe(total);
      };
      check(invoice);
      const created = await emulator.write(invoice);
      const updated = await emulator.write(invoice, created);
      expect(updated.Id).toBe(created.Id);
      expect(updated.SyncToken).toBe('1');
      for (const stored of [created, updated, await emulator.read(created.Id)]) {
        check(stored);
        // The non-AST simulator preserves supplied tax but totals only net lines.
        expect(stored.TotalAmt).toBe(net / scale);
      }
      expect(emulator.writes).toHaveLength(2);
      for (const request of emulator.writes) {
        expect(request.status).toBe(200);
        check(request.body);
      }
    } finally {
      await emulator.stop();
    }
  });
});
