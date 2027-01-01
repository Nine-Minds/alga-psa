import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';

// createHourBlockPurchaseInvoiceInternal routes invoice_date and due_date through
// resolveInvoiceDates: explicit values are respected (normalized to YYYY-MM-DD),
// otherwise tenant-local today (resolveTenantToday) and the client's payment terms
// (resolveInvoiceBillingTerms) are resolved against the fake trx below.

const state = vi.hoisted(() => ({
  settings: undefined as Record<string, unknown> | undefined,
  clientPaymentTerms: 'net_30' as string | null,
  profilePaymentTerms: null as string | null,
  insertedInvoices: [] as Array<Record<string, any>>,
  queriedTables: [] as string[],
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => fn, getSession: vi.fn() }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../src/actions/invoiceGeneration', () => ({ generateInvoiceNumber: vi.fn() }));
vi.mock('../src/actions/billingAndTax', () => ({ getDueDate: vi.fn() }));
vi.mock('../src/actions/taxSourceActions', () => ({ getInitialInvoiceTaxSource: vi.fn() }));
vi.mock('../src/services/taxService', () => ({ TaxService: class {} }));
vi.mock('../src/services/invoiceService', () => ({
  persistManualInvoiceCharges: vi.fn(async () => undefined),
  calculateAndDistributeTax: vi.fn(async () => undefined),
  updateInvoiceTotalsAndRecordTransaction: vi.fn(async () => undefined),
}));
vi.mock('../src/services/pendingHourBlockService', () => ({
  createPendingHourBlockForInvoiceCharge: vi.fn(async () => ({ blockId: 'block-1' })),
}));

function makeTrx() {
  return ((table: string) => {
    const qb: any = {
      where: () => qb,
      select: () => qb,
      first: async () => {
        state.queriedTables.push(table);
        if (table === 'tenant_settings') return state.settings ? { settings: state.settings } : undefined;
        if (table === 'invoice_charges') return { item_id: 'charge-1' };
        if (table === 'clients') {
          return {
            client_id: 'client-1',
            client_name: 'Acme',
            payment_terms: state.clientPaymentTerms,
            preferred_payment_method: 'credit_card',
          };
        }
        if (table === 'client_billing_profiles') {
          return {
            billing_profile_id: 'profile-default',
            name: 'Default',
            is_default: true,
            payment_terms: state.profilePaymentTerms,
            preferred_payment_method: null,
          };
        }
        return undefined;
      },
      insert: async (row: Record<string, any>) => {
        if (table === 'invoices') state.insertedInvoices.push(row);
      },
    };
    return qb;
  }) as any;
}

import { createHourBlockPurchaseInvoiceInternal } from '../src/services/hourBlockPurchaseInvoice';

const baseInput = () => ({
  trx: makeTrx(),
  tenant: 'tenant-1',
  clientId: 'client-1',
  serviceId: 'service-1',
  hours: 10,
  hourlyRate: 100,
  client: { client_id: 'client-1' },
  service: { service_name: 'Support' },
  currencyCode: 'USD',
  taxSource: 'internal',
  invoiceNumber: 'INV-1',
  createdBy: 'user-1',
});

describe('createHourBlockPurchaseInvoiceInternal invoice_date and due_date', () => {
  beforeEach(() => {
    state.settings = undefined;
    state.clientPaymentTerms = 'net_30';
    state.profilePaymentTerms = null;
    state.insertedInvoices.length = 0;
    state.queriedTables.length = 0;
    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(Temporal.Instant.from('2026-10-18T22:00:00Z'));
  });
  afterEach(() => vi.restoreAllMocks());

  it('reuses pre-resolved billingTerms without re-querying clients or profiles', async () => {
    await createHourBlockPurchaseInvoiceInternal({
      ...baseInput(),
      invoiceDate: '2026-10-18',
      billingTerms: {
        billingProfileId: 'profile-pre',
        paymentMethod: 'check',
        dueDate: '2026-11-01',
        source: 'profile',
        term: { id: 'net_14', name: 'Net 14', rule: { kind: 'days', days: 14 }, active: true },
      },
    });
    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-18',
      due_date: '2026-11-01',
      due_date_overridden: false,
      payment_term_id: 'net_14',
      billing_profile_id: 'profile-pre',
      payment_method: 'check',
    });
    expect(state.queriedTables).not.toContain('tenant_settings');
    expect(state.queriedTables).not.toContain('clients');
    expect(state.queriedTables).not.toContain('client_billing_profiles');
  });

  it('stores the resolved payment term snapshot on an interactive purchase invoice', async () => {
    await createHourBlockPurchaseInvoiceInternal({
      ...baseInput(),
      billingTerms: {
        billingProfileId: 'profile',
        paymentMethod: null,
        dueDate: '2026-11-01',
        source: 'profile',
        term: { id: 'net_14', name: 'Net 14', rule: { kind: 'days', days: 14 }, active: true },
      },
    });
    expect(state.insertedInvoices[0]).toMatchObject({
      due_date: '2026-11-01',
      due_date_overridden: false,
      payment_term_id: 'net_14',
      payment_term_name: 'Net 14',
      payment_term_rule: { kind: 'days', days: 14 },
      payment_term_source: 'profile',
    });
  });

  it('uses tenant-local invoice_date, client payment-terms due_date, and stores payment term snapshot when dueDate is omitted', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_30';

    await createHourBlockPurchaseInvoiceInternal({ ...baseInput(), createdBy: null });

    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-11-18',
      due_date_overridden: false,
      payment_term_id: 'net_30',
      payment_term_name: 'Net 30',
      payment_term_rule: { kind: 'days', days: 30 },
      payment_term_source: 'client',
      billing_profile_id: 'profile-default',
      payment_method: 'credit_card',
    });
  });

  it('supports due-on-receipt override (dueDate === invoiceDate) while preserving the resolved payment term snapshot', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_30';

    await createHourBlockPurchaseInvoiceInternal({
      ...baseInput(),
      createdBy: null,
      invoiceDate: '2026-10-19',
      dueDate: '2026-10-19',
    });

    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-10-19',
      due_date_overridden: true,
      payment_term_id: 'net_30',
      payment_term_name: 'Net 30',
      payment_term_rule: { kind: 'days', days: 30 },
      payment_term_source: 'client',
    });
  });

  it('respects explicit invoiceDate and dueDate overrides as plain YYYY-MM-DD', async () => {
    state.settings = { timezone: 'Pacific/Honolulu' };
    await createHourBlockPurchaseInvoiceInternal({
      ...baseInput(),
      invoiceDate: '2026-10-19',
      dueDate: '2026-12-01',
    });
    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-12-01',
      due_date_overridden: true,
    });
  });

  it('without invoiceDate, a Sydney tenant at 2026-10-18T22:00Z is dated the 19th with net-15 due date on the 3rd', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_15';
    await createHourBlockPurchaseInvoiceInternal(baseInput());
    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-11-03',
      payment_term_id: 'net_15',
    });
  });

  it('without invoiceDate and no saved timezone, the UTC date and client payment terms are used', async () => {
    await createHourBlockPurchaseInvoiceInternal(baseInput());
    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-18',
      due_date: '2026-11-17',
      payment_term_id: 'net_30',
    });
  });
});
