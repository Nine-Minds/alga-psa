import { describe, expect, it } from 'vitest';
import { TEMPLATE_AST_VERSION, type TemplateAst, type WasmInvoiceViewModel } from '@alga-psa/types';
import {
  applyInvoiceDiscountSummary,
  attachInvoiceTimeCollections,
  buildInvoiceTimeCollections,
  buildLocationAddressBlock,
  buildInvoiceLocationGroups,
  enrichWithGroupedItems,
  mapDbInvoiceToWasmViewModel,
  type InvoiceTimeCollectionSource,
} from './invoiceAdapters';
import { evaluateTemplateAst } from '../invoice-template-ast/evaluator';
import { renderEvaluatedTemplateAst } from '../invoice-template-ast/react-renderer';
import { getStandardTemplateAstByCode } from '../invoice-template-ast/standardTemplates';

describe('mapDbInvoiceToWasmViewModel', () => {
  describe('per-line service period', () => {
    const base = {
      invoice_number: 'INV-700',
      invoice_date: '2026-02-01',
      due_date: '2026-02-01',
      currency_code: 'JPY',
      client: { name: 'Acme', address: '123 Main' },
      subtotal: '0',
      tax: '0',
      total: '0',
    };

    it('gives a recurring line a date-only period and label that never shifts a day', () => {
      const mapped = mapDbInvoiceToWasmViewModel(
        {
          ...base,
          invoice_charges: [
            {
              item_id: 'recurring',
              description: 'Managed Service',
              quantity: 1,
              unit_price: 1000,
              total_price: 1000,
              billing_timing: 'arrears',
              // Midnight local time in UTC+5 is the previous UTC day; the written date wins.
              service_period_start: '2026-03-01T00:00:00+05:00',
              service_period_end: '2026-04-01T00:00:00.000+05:00',
            },
            {
              item_id: 'recurring-date',
              description: 'Dates from the database layer',
              quantity: 1,
              unit_price: 1000,
              total_price: 1000,
              billing_timing: 'advance',
              service_period_start: new Date(Date.UTC(2026, 2, 1)),
              service_period_end: new Date(Date.UTC(2026, 3, 1)),
            },
          ],
        },
        'en-US'
      );

      for (const item of mapped!.items) {
        expect(item.servicePeriodStart).toBe('2026-03-01');
        expect(item.servicePeriodEnd).toBe('2026-04-01');
        expect(item.servicePeriodLabel).toBe('Mar 1, 2026 - Apr 1, 2026');
      }
    });

    it('maps the late-time suffix and the closed period it names through to the line', () => {
      const mapped = mapDbInvoiceToWasmViewModel(
        {
          ...base,
          invoice_charges: [
            {
              item_id: 'late',
              description: 'Remote Support (late time, service period 2024-12-01–2024-12-31)',
              quantity: 1,
              unit_price: 12000,
              total_price: 12000,
              service_period_start: '2024-12-01',
              service_period_end: '2024-12-31',
            },
          ],
        },
        'en-US'
      );

      expect(mapped!.items[0].description).toBe('Remote Support (late time, service period 2024-12-01–2024-12-31)');
      expect(mapped!.items[0].servicePeriodStart).toBe('2024-12-01');
      expect(mapped!.items[0].servicePeriodEnd).toBe('2024-12-31');
    });

    it('leaves a one-time line blank', () => {
      const mapped = mapDbInvoiceToWasmViewModel({
        ...base,
        invoice_charges: [
          { item_id: 'once', description: 'Setup', quantity: 1, unit_price: 500, total_price: 500 },
        ],
      });

      expect(mapped!.items[0].servicePeriodLabel ?? null).toBeNull();
    });

    it('fills the label on an already-mapped view model that lacks it', () => {
      const mapped = mapDbInvoiceToWasmViewModel(
        {
          invoiceNumber: 'INV-1',
          issueDate: '2026-02-01',
          dueDate: '2026-02-01',
          customer: { name: 'Acme', address: 'x' },
          currencyCode: 'USD',
          subtotal: 0,
          tax: 0,
          total: 0,
          items: [
            {
              id: 'a',
              description: 'Recurring',
              quantity: 1,
              unitPrice: 1,
              total: 1,
              billingTiming: 'arrears',
              servicePeriodStart: '2026-01-01',
              servicePeriodEnd: '2026-02-01',
            },
            { id: 'b', description: 'One-time', quantity: 1, unitPrice: 1, total: 1 },
          ],
        },
        'en-US'
      );

      expect(mapped!.items[0].servicePeriodLabel).toBe('Jan 1, 2026 - Feb 1, 2026');
      expect(mapped!.items[1].servicePeriodLabel ?? null).toBeNull();
    });
  });

  it('maps the payment-method snapshot to its label, and a missing one to null', () => {
    const base = {
      invoice_number: 'INV-600',
      invoice_date: '2026-02-01',
      due_date: '2026-02-01',
      client: { name: 'Acme', address: '123 Main' },
      invoice_charges: [],
      subtotal: '0',
      tax: '0',
      total: '0',
    };

    expect(mapDbInvoiceToWasmViewModel({ ...base, payment_method: 'check' })?.paymentMethod).toBe('Check');
    expect(mapDbInvoiceToWasmViewModel({ ...base, payment_method: null })?.paymentMethod).toBeNull();
    // Invoices generated before the snapshot existed carry no column value.
    expect(mapDbInvoiceToWasmViewModel(base)?.paymentMethod).toBeNull();
  });

  it('maps db invoice payload numeric and string fields into wasm preview model', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-500',
      invoice_date: '2026-02-01',
      due_date: '2026-02-15',
      currency_code: 'USD',
      po_number: 'PO-1',
      tax_source: 'internal',
      client: {
        name: 'Acme',
        address: '123 Main',
      },
      invoice_charges: [
        {
          item_id: 'item-1',
          description: 'Managed Service',
          quantity: '2',
          unit_price: '1000',
          total_price: '2000',
        },
      ],
      subtotal: '2000',
      tax: '100',
      total: '2100',
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.invoiceNumber).toBe('INV-500');
    expect(mapped?.customer.name).toBe('Acme');
    expect(mapped?.items[0]).toMatchObject({
      id: 'item-1',
      quantity: 2,
      unitPrice: 1000,
      total: 2000,
    });
    expect(mapped?.subtotal).toBe(2000);
    expect(mapped?.tax).toBe(100);
    expect(mapped?.total).toBe(2100);
  });

  it('passes the persisted partial-period description through the shared customer invoice model', () => {
    const description = 'SMOKE Prod Users — additional 3 users, Aug 16–31, 2026 — 3 × $100.00 × 16/31';
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-PARTIAL', invoice_date: '2026-09-01', due_date: '2026-09-15', currency_code: 'USD',
      client: { name: 'Smoke Customer', address: '' },
      invoice_charges: [{
        item_id: 'partial-increase', description, quantity: 3, unit_price: 5161, net_amount: 15483,
        total_price: 15483, manual_line_metadata: { partialPeriod: { source_item_id: 'source-charge-1', source_period_start: '2026-08-01', source_period_end: '2026-09-01', covered_days: 16, full_period_days: 31 } },
      }],
      subtotal: 15483, tax: 0, total: 15483,
    });

    expect(mapped?.items[0]).toMatchObject({ description, quantity: 3, unitPrice: 5161, total: 15483 });
    expect(mapped?.items[0].manualLineMetadata).toMatchObject({ partialPeriod: { source_item_id: 'source-charge-1', covered_days: 16, full_period_days: 31 } });
  });

  it('handles nullable/partial values safely', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: null,
      invoice_date: null,
      due_date: null,
      client: {
        name: null,
        address: null,
      },
      invoice_charges: [
        {
          item_id: null,
          description: null,
          quantity: null,
          unit_price: null,
          total_price: null,
        },
      ],
      subtotal: null,
      tax: null,
      total: null,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.invoiceNumber).toBe('N/A');
    expect(mapped?.items[0].quantity).toBe(0);
    expect(mapped?.items[0].unitPrice).toBe(0);
    expect(mapped?.items[0].total).toBe(0);
    expect(mapped?.subtotal).toBe(0);
    expect(mapped?.tax).toBe(0);
    expect(mapped?.total).toBe(0);
  });

  it('normalizes legacy existing-invoice major-unit payloads into minor units', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-005',
      invoice_date: '2026-01-01',
      due_date: '2026-02-16',
      currency_code: 'USD',
      client: {
        name: 'Emerald City',
        address: '1010 Emerald Street',
      },
      invoice_charges: [
        {
          item_id: 'line-1',
          description: 'Premium Rabbit Tracking Services',
          quantity: 50,
          unit_price: 125,
          total_price: 6250,
        },
        {
          item_id: 'line-2',
          description: 'Monthly Looking Glass Maintenance',
          quantity: 1,
          unit_price: 1250,
          total_price: 1250,
        },
      ],
      subtotal: 0,
      tax: 0,
      total: 7500,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.items[0].unitPrice).toBe(12_500);
    expect(mapped?.items[0].total).toBe(625_000);
    expect(mapped?.items[1].unitPrice).toBe(125_000);
    expect(mapped?.subtotal).toBe(750_000);
    expect(mapped?.total).toBe(750_000);
  });

  it('keeps canonical minor-unit payloads unchanged', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-2026-0147',
      invoice_date: '2026-02-06',
      due_date: '2026-02-20',
      currency_code: 'USD',
      client: {
        name: 'Blue Harbor Dental',
        address: '901 Harbor Ave',
      },
      invoice_charges: [
        {
          item_id: 'svc-monitoring',
          description: 'Managed Endpoint Monitoring',
          quantity: 15,
          unit_price: 4200,
          total_price: 63000,
        },
      ],
      subtotal: 87000,
      tax: 7830,
      total: 94830,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.items[0].unitPrice).toBe(4200);
    expect(mapped?.items[0].total).toBe(63000);
    expect(mapped?.subtotal).toBe(87000);
    expect(mapped?.tax).toBe(7830);
    expect(mapped?.total).toBe(94830);
  });

  it('maps tax-bearing line totals from net amounts while keeping tax in invoice totals', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-TAXED',
      invoice_date: '2026-07-30',
      due_date: '2026-08-15',
      currency_code: 'USD',
      client: { name: 'Taxed Client', address: '1 Main St' },
      invoice_charges: [
        {
          item_id: 'milestone-1',
          description: 'Project milestone',
          quantity: 1,
          unit_price: 10_000,
          net_amount: 10_000,
          tax_amount: 800,
          total_price: 10_800,
        },
      ],
      subtotal: 10_000,
      tax: 800,
      total: null,
    });

    expect(mapped?.items[0]).toMatchObject({ total: 10_000, taxAmount: 800 });
    expect(mapped?.subtotal).toBe(10_000);
    expect(mapped?.tax).toBe(800);
    expect(mapped?.total).toBe(10_800);
  });

  it('leaves discount and zero-tax line displays unchanged', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-NO-TAX',
      invoice_date: '2026-07-30',
      due_date: '2026-08-15',
      currency_code: 'USD',
      client: { name: 'No Tax Client', address: '2 Main St' },
      invoice_charges: [
        {
          item_id: 'service-1',
          description: 'Service',
          quantity: 1,
          unit_price: 10_000,
          net_amount: 10_000,
          tax_amount: 0,
          total_price: 10_000,
        },
        {
          item_id: 'discount-1',
          description: 'Discount',
          quantity: 1,
          unit_price: -1_000,
          net_amount: -1_000,
          tax_amount: 0,
          total_price: -1_000,
        },
      ],
      subtotal: 9_000,
      tax: 0,
      total: 9_000,
    });

    expect(mapped?.items.map((item) => item.total)).toEqual([10_000, -1_000]);
    expect(mapped?.subtotal).toBe(9_000);
    expect(mapped?.total).toBe(9_000);
  });

  it('maps tenant snapshot details when provided by the invoice query payload', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-601',
      invoice_date: '2026-02-06',
      due_date: '2026-02-20',
      currency_code: 'USD',
      client: {
        name: 'Blue Harbor Dental',
        address: '901 Harbor Ave',
      },
      tenantClientInfo: {
        client_name: 'Northwind MSP',
        location_address: '400 SW Main St',
        logo_url: 'https://cdn.example.com/logo.png',
      },
      invoice_charges: [],
      subtotal: 0,
      tax: 0,
      total: 0,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.tenantClient).toEqual({
      name: 'Northwind MSP',
      address: '400 SW Main St',
      logoUrl: 'https://cdn.example.com/logo.png',
    });
  });

  it('keeps tenant snapshot null when tenant details are not present', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-602',
      invoice_date: '2026-02-06',
      due_date: '2026-02-20',
      currency_code: 'USD',
      client: {
        name: 'Blue Harbor Dental',
        address: '901 Harbor Ave',
      },
      invoice_charges: [],
      subtotal: 0,
      tax: 0,
      total: 0,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.tenantClient).toBeNull();
  });

  it('maps canonical recurring invoice header service period fields into the renderer model', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-602A',
      invoice_date: '2026-02-06',
      due_date: '2026-02-20',
      currency_code: 'USD',
      recurring_service_period_start: '2026-01-01T00:00:00.000Z',
      recurring_service_period_end: '2026-02-01T00:00:00.000Z',
      client: {
        name: 'Blue Harbor Dental',
        address: '901 Harbor Ave',
      },
      invoice_charges: [],
      subtotal: 0,
      tax: 0,
      total: 0,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.recurringServicePeriodStart).toBe('2026-01-01T00:00:00.000Z');
    expect(mapped?.recurringServicePeriodEnd).toBe('2026-02-01T00:00:00.000Z');
    expect(mapped?.recurringServicePeriodLabel).toBe('Jan 1, 2026 - Feb 1, 2026');
  });

  it('leaves recurring invoice header service period fields null when canonical summary is incomplete', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-602B',
      invoice_date: '2026-02-06',
      due_date: '2026-02-20',
      currency_code: 'USD',
      recurring_service_period_start: '2026-01-01T00:00:00.000Z',
      client: {
        name: 'Blue Harbor Dental',
        address: '901 Harbor Ave',
      },
      invoice_charges: [],
      subtotal: 0,
      tax: 0,
      total: 0,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.recurringServicePeriodStart).toBe('2026-01-01T00:00:00.000Z');
    expect(mapped?.recurringServicePeriodEnd).toBeNull();
    expect(mapped?.recurringServicePeriodLabel).toBeNull();
  });

  it('T268: invoice rendering adapters produce stable output for invoices containing canonical recurring detail-backed charges', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-603',
      invoice_date: '2026-02-06',
      due_date: '2026-02-20',
      currency_code: 'USD',
      client: {
        name: 'Blue Harbor Dental',
        address: '901 Harbor Ave',
      },
      invoice_charges: [
        {
          item_id: 'svc-bundle',
          description: 'Managed Services Bundle',
          quantity: 1,
          unit_price: 10000,
          total_price: 10000,
          recurring_detail_periods: [
            {
              service_period_start: '2026-01-01',
              service_period_end: '2026-02-01',
              billing_timing: 'arrears',
            },
            {
              service_period_start: '2026-02-01',
              service_period_end: '2026-03-01',
              billing_timing: 'arrears',
            },
          ],
        },
      ],
      subtotal: 10000,
      tax: 0,
      total: 10000,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.items[0]).toMatchObject({
      servicePeriodStart: '2026-01-01',
      servicePeriodEnd: '2026-03-01',
      billingTiming: 'arrears',
      recurringDetailPeriods: [
        {
          servicePeriodStart: '2026-01-01',
          servicePeriodEnd: '2026-02-01',
          billingTiming: 'arrears',
        },
        {
          servicePeriodStart: '2026-02-01',
          servicePeriodEnd: '2026-03-01',
          billingTiming: 'arrears',
        },
      ],
    });
  });

  it('T195: invoice rendering adapters flatten recurring summary ranges while preserving canonical detail periods for mixed timing detail rows', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      invoice_number: 'INV-604',
      invoice_date: '2026-02-06',
      due_date: '2026-02-20',
      currency_code: 'USD',
      client: {
        name: 'Blue Harbor Dental',
        address: '901 Harbor Ave',
      },
      invoice_charges: [
        {
          item_id: 'svc-bundle-mixed',
          description: 'Managed Services Bundle',
          quantity: 1,
          unit_price: 10000,
          total_price: 10000,
          recurring_detail_periods: [
            {
              service_period_start: '2026-01-01',
              service_period_end: '2026-02-01',
              billing_timing: 'arrears',
            },
            {
              service_period_start: '2026-02-01',
              service_period_end: '2026-03-01',
              billing_timing: 'advance',
            },
          ],
        },
      ],
      subtotal: 10000,
      tax: 0,
      total: 10000,
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.items[0]).toMatchObject({
      servicePeriodStart: '2026-01-01',
      servicePeriodEnd: '2026-03-01',
      billingTiming: null,
      recurringDetailPeriods: [
        {
          servicePeriodStart: '2026-01-01',
          servicePeriodEnd: '2026-02-01',
          billingTiming: 'arrears',
        },
        {
          servicePeriodStart: '2026-02-01',
          servicePeriodEnd: '2026-03-01',
          billingTiming: 'advance',
        },
      ],
    });
  });
});

const snapshotSource = (
  overrides: Partial<InvoiceTimeCollectionSource> = {},
): InvoiceTimeCollectionSource => ({
  version: 2,
  rateKind: 'uniform',
  uniformRate: overrides.rate ?? 15000,
  entryId: 'entry-1',
  itemId: 'item-1',
  workItemType: 'ticket',
  workItemId: 'ticket-1',
  ticketNumber: 'T-001',
  title: 'Email outage',
  description: 'Mail flow failed.',
  entryDate: '2026-08-05',
  billedMinutes: 90,
  rate: 15000,
  netAmount: 22500,
  serviceId: 'svc-h',
  serviceName: 'Remote Support',
  ...overrides,
} as InvoiceTimeCollectionSource);

describe('buildInvoiceTimeCollections', () => {
  it('aggregates multiple entries on one ticket with integer minute/minor-unit sums', () => {
    const { ticketGroups, timeEntries } = buildInvoiceTimeCollections(
      [
        snapshotSource({ entryId: 'e2', entryDate: '2026-08-07', billedMinutes: 45, netAmount: 11250 }),
        snapshotSource({ entryId: 'e1' }),
      ],
    );

    expect(timeEntries.map((entry) => entry.id)).toEqual(['e1', 'e2']); // date-ordered
    expect(ticketGroups).toHaveLength(1);
    expect(ticketGroups[0]).toMatchObject({
      key: 'ticket:ticket-1',
      ticketNumber: 'T-001',
      title: 'Email outage',
      description: 'Mail flow failed.',
      label: 'T-001 — Email outage',
      dateStart: '2026-08-05',
      dateEnd: '2026-08-07',
      totalMinutes: 135,
      totalHours: 2.25,
      totalAmount: 33750,
      hasMixedRates: false,
      rate: 15000,
      rateDisplay: 15000,
      entryCount: 2,
    });
  });

  it('reports an explicit mixed-rate state instead of a blended rate', () => {
    const { ticketGroups } = buildInvoiceTimeCollections(
      [
        snapshotSource({ entryId: 'e1', rate: 12500, netAmount: 25000, billedMinutes: 120 }),
        snapshotSource({ entryId: 'e2', rate: 15000, netAmount: 7500, billedMinutes: 30 }),
      ],
    );

    expect(ticketGroups[0]).toMatchObject({
      hasMixedRates: true,
      rate: null,
      rateKind: 'mixed',
      rateDisplay: null,
      totalMinutes: 150,
      totalAmount: 32500,
    });
  });

  it('groups project-task time by task and ticketless time under the ad-hoc fallback', () => {
    const { ticketGroups } = buildInvoiceTimeCollections(
      [
        snapshotSource({
          entryId: 'e-task',
          workItemType: 'project_task',
          workItemId: 'task-1',
          ticketNumber: null,
          title: 'Data sync validation',
          description: null,
        }),
        snapshotSource({
          entryId: 'e-adhoc',
          workItemType: 'ad_hoc',
          workItemId: null,
          ticketNumber: null,
          title: null,
          description: null,
        }),
        snapshotSource({ entryId: 'e-ticket' }),
      ],
    );

    // Deterministic order: tickets, then tasks, then the ad-hoc group.
    expect(ticketGroups.map((group) => group.key)).toEqual([
      'ticket:ticket-1',
      'task:task-1',
      'ad_hoc',
    ]);
    expect(ticketGroups[1].label).toBe('Data sync validation');
    expect(ticketGroups[2].labelKey).toBe('time.other');
  });

  it('orders tickets deterministically by ticket number', () => {
    const { ticketGroups } = buildInvoiceTimeCollections(
      [
        snapshotSource({ entryId: 'e2', workItemId: 'ticket-b', ticketNumber: 'T-900' }),
        snapshotSource({ entryId: 'e1', workItemId: 'ticket-a', ticketNumber: 'T-100' }),
      ],
    );

    expect(ticketGroups.map((group) => group.ticketNumber)).toEqual(['T-100', 'T-900']);
  });
});

describe('mapDbInvoiceToWasmViewModel billed-time collections', () => {
  const baseInvoice = {
    invoice_number: 'INV-900',
    invoice_date: '2026-09-01',
    due_date: '2026-09-15',
    currency_code: 'USD',
    tax_source: 'internal',
    client: { name: 'EQUIT', address: '1 Foundry Rd' },
    subtotal: '37500',
    tax: '0',
    total: '37500',
  };

  it('builds timeEntries and ticketGroups from charge snapshots', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      ...baseInvoice,
      invoice_charges: [
        {
          item_id: 'item-1',
          description: 'Remote Support',
          quantity: '1.5',
          unit_price: '15000',
          net_amount: '22500',
          total_price: '22500',
          time_entry_snapshots: [snapshotSource({ itemId: undefined })],
        },
        {
          item_id: 'item-2',
          description: 'Remote Support',
          quantity: '1',
          unit_price: '15000',
          net_amount: '15000',
          total_price: '15000',
          time_entry_snapshots: [
            snapshotSource({ itemId: undefined, entryId: 'entry-2', entryDate: '2026-08-06', billedMinutes: 60, netAmount: 15000 }),
          ],
        },
      ],
    });

    expect(mapped?.timeEntries).toHaveLength(2);
    expect(mapped?.timeEntries?.[0]).toMatchObject({ id: 'entry-1', itemId: 'item-1' });
    expect(mapped?.ticketGroups).toHaveLength(1);
    expect(mapped?.ticketGroups?.[0]).toMatchObject({
      totalMinutes: 150,
      totalAmount: 37500,
    });
    // Canonical charge descriptions are untouched by the snapshot pipeline.
    expect(mapped?.items.map((item) => item.description)).toEqual([
      'Remote Support',
      'Remote Support',
    ]);
  });

  it('leaves the collections absent on legacy invoices without snapshots', () => {
    const mapped = mapDbInvoiceToWasmViewModel({
      ...baseInvoice,
      invoice_charges: [
        {
          item_id: 'item-1',
          description: 'Remote Support',
          quantity: '1.5',
          unit_price: '15000',
          total_price: '22500',
        },
      ],
    });

    expect(mapped).not.toBeNull();
    expect(mapped?.timeEntries).toBeUndefined();
    expect(mapped?.ticketGroups).toBeUndefined();
  });
});

describe('buildLocationAddressBlock', () => {
  it('skips an empty or whitespace address_line2 instead of printing an empty line', () => {
    const base = {
      address_line1: '2315 W Ayleen St',
      city: 'Tampa',
      state_province: 'FL',
      postal_code: '33607',
      country_name: 'United States',
    } as any;
    const expected = '2315 W Ayleen St\nTampa, FL, 33607\nUnited States';
    expect(buildLocationAddressBlock({ ...base, address_line2: '' })).toBe(expected);
    expect(buildLocationAddressBlock({ ...base, address_line2: '   ' })).toBe(expected);
    expect(buildLocationAddressBlock({ ...base, address_line2: null })).toBe(expected);
  });

  it('skips empty city-line parts and returns null for an all-empty location', () => {
    expect(
      buildLocationAddressBlock({ address_line1: '1 Main', city: 'Tampa', state_province: '', postal_code: ' ' } as any),
    ).toBe('1 Main\nTampa');
    expect(buildLocationAddressBlock({ address_line1: '', city: '  ' } as any)).toBeNull();
  });
});

describe('mapDbInvoiceToWasmViewModel bundle components (T007)', () => {
  const snapshot = {
    version: 1 as const,
    subtitle: 'Seats and backup',
    components: [
      { serviceId: 's1', name: 'Seat', quantity: 25, pricingBasis: 'unit' as const, order: 0, servicePeriodStart: '2026-01-01', servicePeriodEnd: '2026-02-01', detailItemIds: ['d1'], previousQuantity: 22, comparison: 'compared' as const },
      { serviceId: 's2', name: 'Backup', quantity: null, pricingBasis: 'bundle' as const, order: 1, servicePeriodStart: '2026-01-01', servicePeriodEnd: '2026-02-01', detailItemIds: ['d2'], previousQuantity: null, comparison: 'no_prior_period' as const },
    ],
  };
  const base = {
    invoice_number: 'INV-1', invoice_date: '2026-02-01', due_date: '2026-02-15',
    client: { name: 'Acme', address: '1 Main' }, subtotal: '1000', tax: '0', total: '1000',
  };
  const bundleCharge = {
    item_id: 'bundle-1', description: 'Managed IT', quantity: '1', unit_price: '1000', total_price: '1000', net_amount: '1000',
    billing_timing: 'arrears', service_period_start: '2026-01-01', service_period_end: '2026-02-01',
  };

  it('keeps qty 1 / rate = total and attaches subtitle + components without prices by default', () => {
    const vm = mapDbInvoiceToWasmViewModel({ ...base, invoice_charges: [{ ...bundleCharge, bundle_presentation: snapshot }] } as any)!;
    const item = vm.items[0] as any;
    expect(item.quantity).toBe(1);
    expect(item.unitPrice).toBe(1000);
    expect(item.total).toBe(1000);
    expect(item.subtitle).toBe('Seats and backup');
    expect(item.hasComponents).toBe(true);
    expect(item.components.map((c: any) => [c.name, c.quantity, c.quantityChange])).toEqual([['Seat', 25, 3], ['Backup', null, null]]);
    expect(item.components.every((c: any) => c.total === undefined && c.unitPrice === undefined)).toBe(true);
  });

  it('adds component money only when amounts were loaded', () => {
    const vm = mapDbInvoiceToWasmViewModel({
      ...base,
      invoice_charges: [{
        ...bundleCharge, bundle_presentation: snapshot,
        bundle_component_amounts: { d1: { allocated_amount: 7, rate: 3 }, d2: { allocated_amount: 3, rate: 0 } },
      }],
    } as any)!;
    const components = (vm.items[0] as any).components;
    expect(components[0].total).toBeGreaterThan(0);
    expect(components[1].total).toBeGreaterThan(0);
  });

  it('leaves snapshot-less invoices unchanged', () => {
    const vm = mapDbInvoiceToWasmViewModel({ ...base, invoice_charges: [bundleCharge] } as any)!;
    const item = vm.items[0] as any;
    expect('components' in item).toBe(false);
    expect('subtitle' in item).toBe(false);
    expect('hasComponents' in item).toBe(false);
  });

  it('components ride along into recurringItems and ticketPresentationRows', () => {
    const vm = enrichWithGroupedItems(
      mapDbInvoiceToWasmViewModel({ ...base, invoice_charges: [{ ...bundleCharge, bundle_presentation: snapshot }] } as any)!,
    ) as any;
    expect(vm.recurringItems[0].components).toHaveLength(2);
    expect(vm.ticketPresentationRows[0].components).toHaveLength(2);
    expect(vm.ticketPresentationRows[0].subtitle).toBe('Seats and backup');
    expect((buildInvoiceLocationGroups(vm.items)[0].items[0] as any).components).toHaveLength(2);
  });
});

describe('invoice discount summary (alga0002295)', () => {
  const dbInvoice = (overrides: Record<string, unknown> = {}) => ({
    invoice_number: 'INV-D1',
    invoice_date: '2026-07-30',
    due_date: '2026-08-15',
    currency_code: 'EUR',
    client: { name: 'Client', address: '2 Main St' },
    invoice_charges: [
      { item_id: 's1', description: 'Service', quantity: 1, unit_price: 10_000, net_amount: 10_000, tax_amount: 0, total_price: 10_000, is_discount: false },
      { item_id: 'd1', description: 'Discount', quantity: 1, unit_price: -1_000, net_amount: -1_000, tax_amount: 0, total_price: -1_000, is_discount: true },
      { item_id: 'c1', description: 'Manual credit', quantity: 1, unit_price: -500, net_amount: -500, tax_amount: 0, total_price: -500, is_discount: true },
      { item_id: 'a1', description: 'Contract adjustment', quantity: 1, unit_price: -200, net_amount: -200, tax_amount: 0, total_price: -200, is_discount: false },
    ],
    subtotal: 8_300,
    tax: 830,
    total: 9_130,
    ...overrides,
  });

  it('maps is_discount to isDiscount on the DB branch', () => {
    const mapped = mapDbInvoiceToWasmViewModel(dbInvoice());
    expect(mapped?.items.map((item) => item.isDiscount)).toEqual([false, true, true, false]);
  });

  it('derives a positive discountTotal from discounts and credits only, and keeps both identities', () => {
    const mapped = mapDbInvoiceToWasmViewModel(dbInvoice())!;
    expect(mapped.discountTotal).toBe(1_500);
    expect(mapped.grossSubtotal).toBe(9_800);
    expect(mapped.grossSubtotal! - mapped.discountTotal!).toBe(mapped.subtotal);
    expect(mapped.subtotal + mapped.tax).toBe(mapped.total);
    // Non-discount negative rows stay inside the gross figure; net values are unchanged.
    expect(mapped.subtotal).toBe(8_300);
    expect(mapped.tax).toBe(830);
    expect(mapped.total).toBe(9_130);
  });

  it('is zero / equal to subtotal when no line is a discount', () => {
    const mapped = mapDbInvoiceToWasmViewModel(
      dbInvoice({
        invoice_charges: [
          { item_id: 's1', description: 'Service', quantity: 1, unit_price: 10_000, net_amount: 10_000, tax_amount: 0, total_price: 10_000 },
        ],
        subtotal: 10_000,
        tax: 0,
        total: 10_000,
      })
    )!;
    expect(mapped.discountTotal).toBe(0);
    expect(Object.is(mapped.discountTotal, 0)).toBe(true);
    expect(mapped.grossSubtotal).toBe(mapped.subtotal);
  });

  it('keeps the identity on legacy major-unit payloads', () => {
    const mapped = mapDbInvoiceToWasmViewModel(
      dbInvoice({
        invoice_charges: [
          { item_id: 's1', description: 'Service', quantity: 1, unit_price: 8000, total_price: 8000 },
          { item_id: 'd1', description: 'Discount', quantity: 1, unit_price: -500, total_price: -500, is_discount: true },
        ],
        subtotal: 0,
        tax: 0,
        total: 7500,
      })
    )!;
    expect(mapped.subtotal).toBe(750_000);
    expect(mapped.discountTotal).toBe(50_000);
    expect(mapped.grossSubtotal).toBe(800_000);
    expect(mapped.grossSubtotal! - mapped.discountTotal!).toBe(mapped.subtotal);
  });

  it('uses the computed subtotal fallback when the persisted subtotal is 0', () => {
    const mapped = mapDbInvoiceToWasmViewModel(dbInvoice({ subtotal: 0, tax: 0, total: 0 }))!;
    expect(mapped.subtotal).toBe(8_300);
    expect(mapped.grossSubtotal! - mapped.discountTotal!).toBe(mapped.subtotal);
  });

  it('keeps isDiscount through the pass-through Wasm branch and re-derives idempotently', () => {
    const wasm = {
      invoiceNumber: 'INV-W1',
      issueDate: '2026-01-01',
      dueDate: '2026-01-31',
      currencyCode: 'USD',
      customer: { name: 'C', address: 'A' },
      tenantClient: null,
      items: [
        { id: 'a', description: 'Svc', quantity: '1', unitPrice: '5000', total: '5000' },
        { id: 'b', description: 'Disc', quantity: '1', unitPrice: '-500', total: '-500', isDiscount: true },
      ],
      subtotal: 4_500,
      tax: 0,
      total: 4_500,
    } as unknown as WasmInvoiceViewModel;
    const once = mapDbInvoiceToWasmViewModel(wasm)!;
    expect(once.items[1].isDiscount).toBe(true);
    expect(once.discountTotal).toBe(500);
    expect(once.grossSubtotal).toBe(5_000);
    const twice = mapDbInvoiceToWasmViewModel(once)!;
    expect(twice.discountTotal).toBe(500);
    expect(twice.grossSubtotal).toBe(5_000);
  });

  it('is safe on legacy Wasm payloads with no isDiscount flag', () => {
    const vm = applyInvoiceDiscountSummary({
      items: [{ id: 'a', description: 'x', quantity: 1, unitPrice: -100, total: -100 }],
      subtotal: 1_000,
      tax: 0,
      total: 1_000,
    } as unknown as WasmInvoiceViewModel);
    expect(vm.discountTotal).toBe(0);
    expect(vm.grossSubtotal).toBe(1_000);
  });
});

describe('charge-level invoice quantity display rounding (alga-2026-0002771 follow-up)', () => {
  const renderWithAst = async (ast: TemplateAst, vm: WasmInvoiceViewModel) =>
    (
      await renderEvaluatedTemplateAst(
        ast,
        evaluateTemplateAst(ast, vm as unknown as Record<string, unknown>),
      )
    ).html;

  const renderStandard = async (code: string, vm: WasmInvoiceViewModel) =>
    renderWithAst(getStandardTemplateAstByCode(code)!, vm);

  const dbPayload = () => ({
    invoice_number: 'INV-2771',
    invoice_date: '2026-09-01',
    due_date: '2026-10-01',
    currency_code: 'USD',
    client: { name: 'Acme Corp', address: '123 Main St' },
    invoice_charges: [
      {
        item_id: 'time-1',
        invoice_id: 'inv-2771',
        tenant: 'tenant-1',
        billing_charge_type: 'time',
        description: 'Remote Support',
        quantity: 2.083333, // 125 minutes at $150/hr = $312.50 exact (not 2.08 * $150 = $312.00)
        unit_price: 15_000,
        net_amount: 31_250,
        tax_amount: 3_125,
        total_price: 34_375,
        location_id: 'loc-1',
        time_entry_snapshots: [
          {
            version: 2,
            entryId: 'entry-1',
            workItemType: 'ticket',
            workItemId: 'ticket-1',
            ticketNumber: 'T-100',
            title: 'Email outage',
            description: 'Mail server restored',
            entryDate: '2026-08-15',
            billedMinutes: 125,
            rateKind: 'uniform',
            uniformRate: 15_000,
            netAmount: 31_250,
            serviceId: 'svc-time',
            serviceName: 'Remote Support',
          },
        ],
        time_entry_links: [
          {
            itemId: 'time-1',
            invoiceId: 'inv-2771',
            tenant: 'tenant-1',
            entryId: 'entry-1',
            snapshot: {
              version: 2,
              workItemType: 'ticket',
              workItemId: 'ticket-1',
              ticketNumber: 'T-100',
              title: 'Email outage',
              description: 'Mail server restored',
              entryDate: '2026-08-15',
              billedMinutes: 125,
              rateKind: 'uniform',
              uniformRate: 15_000,
              netAmount: 31_250,
              serviceId: 'svc-time',
              serviceName: 'Remote Support',
            },
          },
        ],
      },
      {
        item_id: 'seats-1',
        invoice_id: 'inv-2771',
        tenant: 'tenant-1',
        description: 'Managed Workstations',
        quantity: 3,
        unit_price: 10_000,
        net_amount: 30_000,
        tax_amount: 3_000,
        total_price: 33_000,
        billing_timing: 'arrears',
        service_period_start: '2026-08-01',
        service_period_end: '2026-08-31',
        location_id: 'loc-1',
      },
    ],
    subtotal: 61_250,
    tax: 6_125,
    total: 67_375,
  });

  it('rounds DB-shaped fractional quantities to 2dp while preserving integers, totals, and 6dp time collections', async () => {
    const vm = mapDbInvoiceToWasmViewModel(dbPayload(), 'en-US')!;
    // Line-item display quantities are rounded; integers stay untouched.
    expect(vm.items[0].quantity).toBe(2.08);
    expect(vm.items[1].quantity).toBe(3);

    // Monetary amounts are never recomputed from rounded quantities ($312.50, not $312.00).
    expect(vm.items[0].unitPrice).toBe(15_000);
    expect(vm.items[0].total).toBe(31_250);
    expect(vm.items[0].taxAmount).toBe(3_125);
    expect(vm.subtotal).toBe(61_250);
    expect(vm.tax).toBe(6_125);
    expect(vm.total).toBe(67_375);

    // Derived 6dp time-collection hours and authoritative minutes are untouched.
    expect(vm.timeEntries![0].hours).toBe(2.083333);
    expect(vm.timeEntries![0].billedMinutes).toBe(125);
    expect(vm.ticketGroups![0].totalHours).toBe(2.083333);
    expect(vm.ticketGroups![0].totalMinutes).toBe(125);

    // Attach location groups (as enrichInvoiceViewModelWithLocations does) to verify by-location too.
    vm.items[0].location = { id: 'loc-1', location_name: 'HQ' };
    vm.items[1].location = { id: 'loc-1', location_name: 'HQ' };
    vm.groupsByLocation = buildInvoiceLocationGroups(vm.items);

    for (const code of [
      'standard-default',
      'standard-detailed',
      'standard-grouped',
      'standard-invoice-by-location',
      'standard-invoice-by-ticket',
      'standard-bundle-quantities',
    ]) {
      const html = await renderStandard(code, vm);
      expect(html, `${code} should render 2.08`).toContain('>2.08<');
      expect(html, `${code} must not leak 6dp 2.083333`).not.toContain('2.083333');
      expect(html, `${code} should render integer 3 without trailing decimals`).toContain('>3<');
      expect(html, `${code} must not render integer 3 as 3.00`).not.toContain('>3.00<');
      expect(html, `${code} must preserve exact line amount $312.50`).toContain('$312.50');
      if (code === 'standard-grouped') {
        expect(html, `${code} must preserve exact recurring total $330.00`).toContain('$330.00');
        expect(html, `${code} must preserve exact one-time total $343.75`).toContain('$343.75');
      } else {
        expect(html, `${code} must preserve exact invoice total $673.75`).toContain('$673.75');
      }
    }
  });

  it('rounds WASM-shaped pass-through quantities and serves rounded values to custom AST templates', async () => {
    const wasmInput: WasmInvoiceViewModel = {
      invoiceNumber: 'INV-WASM-2771',
      issueDate: '2026-09-01',
      dueDate: '2026-10-01',
      currencyCode: 'USD',
      customer: { name: 'Acme Corp', address: '123 Main St' },
      tenantClient: null,
      items: [
        { id: 'time-1', description: 'Remote Support', quantity: 2.083333, unitPrice: 15_000, total: 31_250, taxAmount: 3_125 },
        { id: 'seats-1', description: 'Managed Workstations', quantity: 3, unitPrice: 10_000, total: 30_000, taxAmount: 3_000 },
      ],
      subtotal: 61_250,
      tax: 6_125,
      total: 67_375,
    };

    const vm = mapDbInvoiceToWasmViewModel(wasmInput, 'en-US')!;
    expect(vm.items[0].quantity).toBe(2.08);
    expect(vm.items[1].quantity).toBe(3);
    expect(vm.items[0].total).toBe(31_250);
    expect(vm.subtotal).toBe(61_250);
    expect(vm.tax).toBe(6_125);
    expect(vm.total).toBe(67_375);

    const detailedHtml = await renderStandard('standard-detailed', vm);
    expect(detailedHtml).toContain('>2.08<');
    expect(detailedHtml).not.toContain('2.083333');
    expect(detailedHtml).toContain('>3<');
    expect(detailedHtml).not.toContain('>3.00<');
    expect(detailedHtml).toContain('$312.50');

    const defaultHtml = await renderStandard('standard-default', vm);
    expect(defaultHtml).toContain('>2.08<');
    expect(defaultHtml).not.toContain('2.083333');

    const customAst: TemplateAst = {
      kind: 'invoice-template-ast',
      version: TEMPLATE_AST_VERSION,
      metadata: { templateName: 'Custom Quantity Template' },
      bindings: {
        values: {
          currencyCode: { id: 'currencyCode', kind: 'value', path: 'currencyCode' },
        },
        collections: {
          lineItems: { id: 'lineItems', kind: 'collection', path: 'items' },
        },
      },
      layout: {
        id: 'root',
        type: 'document',
        children: [
          {
            id: 'custom-lines',
            type: 'dynamic-table',
            repeat: { sourceBinding: { bindingId: 'lineItems' }, itemBinding: 'item' },
            columns: [
              { id: 'desc', header: 'Item', value: { type: 'path', path: 'item.description' } },
              { id: 'qty', header: 'Qty', value: { type: 'path', path: 'item.quantity' }, format: 'number' },
              { id: 'amt', header: 'Amount', value: { type: 'path', path: 'item.total' }, format: 'currency' },
            ],
          },
        ],
      },
    };

    const customHtml = await renderWithAst(customAst, vm);
    expect(customHtml).toContain('>2.08<');
    expect(customHtml).not.toContain('2.083333');
    expect(customHtml).toContain('>3<');
    expect(customHtml).not.toContain('>3.00<');
    expect(customHtml).toContain('$312.50');
  });

  it('rounds fallback canonical rows when attachInvoiceTimeCollections is called directly on an unrounded vm', () => {
    const vm: WasmInvoiceViewModel = {
      invoiceNumber: 'INV-FALLBACK',
      issueDate: '2026-09-01',
      dueDate: '2026-10-01',
      currencyCode: 'USD',
      customer: { name: 'Acme Corp', address: '123 Main St' },
      tenantClient: null,
      items: [
        { id: 'unlinked-time', description: 'Legacy Support', quantity: 2.083333, unitPrice: 15_000, total: 31_250 },
        { id: 'seats', description: 'Seats', quantity: 3, unitPrice: 10_000, total: 30_000 },
      ],
      subtotal: 61_250,
      tax: 0,
      total: 61_250,
    };

    attachInvoiceTimeCollections(vm, [
      { item_id: 'unlinked-time', invoice_id: 'inv-fb', tenant: 't', billing_charge_type: 'time', time_entry_links: [] },
      { item_id: 'seats', invoice_id: 'inv-fb', tenant: 't', time_entry_links: [] },
    ]);

    expect(vm.ticketPresentationRows![0].quantity).toBe(2.08);
    expect(vm.ticketPresentationRows![1].quantity).toBe(3);
    expect(vm.ticketPresentationRows![0].amount).toBe(31_250);
  });
});
