import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';

// Behavioural tests for REST API InvoiceService (create, duplicate, generateManualInvoice)
// and FinancialService.createPrepaymentInvoice at 2026-10-18T22:00:00Z.
// Runs the real resolveInvoiceDates -> resolveTenantToday + resolveInvoiceBillingTerms
// against a fake DB; only Temporal.Now.instant is stubbed.

const SYDNEY_BOUNDARY = Temporal.Instant.from('2026-10-18T22:00:00Z');

const state = vi.hoisted(() => ({
  settings: undefined as Record<string, unknown> | undefined,
  clientPaymentTerms: 'net_15' as string | null,
  profilePaymentTerms: null as string | null,
  insertedInvoices: [] as Array<Record<string, any>>,
}));

function makeTrx() {
  const fn: any = (table: string) => {
    const baseTable = table.split(/\s+/)[0];
    const qb: any = {
      where: () => qb,
      andWhere: () => qb,
      select: () => qb,
      orderBy: async () => [],
      first: async () => {
        if (baseTable === 'tenant_settings') return state.settings ? { settings: state.settings } : undefined;
        if (baseTable === 'clients') {
          return {
            client_id: 'client-1',
            client_name: 'Acme',
            default_currency_code: 'AUD',
            payment_terms: state.clientPaymentTerms,
            preferred_payment_method: 'credit_card',
          };
        }
        if (baseTable === 'client_billing_profiles') {
          return {
            billing_profile_id: 'profile-default',
            name: 'Default',
            is_default: true,
            is_active: true,
            client_id: 'client-1',
            payment_terms: state.profilePaymentTerms,
            preferred_payment_method: null,
          };
        }
        if (baseTable === 'invoices') {
          return state.insertedInvoices[state.insertedInvoices.length - 1];
        }
        return undefined;
      },
      insert: (row: Record<string, any>) => {
        if (baseTable === 'invoices') {
          const inserted = { invoice_id: row.invoice_id ?? 'inv-1', ...row };
          state.insertedInvoices.push(inserted);
          return {
            returning: async () => [inserted],
            then: (resolve: any, reject: any) => Promise.resolve([inserted]).then(resolve, reject),
          };
        }
        return Promise.resolve([row]);
      },
    };
    return qb;
  };
  return fn;
}

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    withTransaction: async (_knex: unknown, cb: (trx: any) => Promise<unknown>) => cb(makeTrx()),
  };
});

vi.mock('../../../lib/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('../../../lib/logging/auditLog', () => ({ auditLog: vi.fn(async () => undefined) }));
vi.mock('../../../lib/eventBus/publishers', () => ({
  publishEvent: vi.fn(async () => undefined),
  publishUnregisteredEventType: vi.fn(async () => undefined),
  publishWorkflowEvent: vi.fn(async () => undefined),
}));
vi.mock('@shared/services/numberingService', () => ({
  NumberingService: class {
    async getNextNumber() { return 'INV-API-1'; }
  },
  SharedNumberingService: {
    getNextNumber: vi.fn(async () => 'INV-FIN-1'),
  },
}));
vi.mock('@alga-psa/billing/actions/invoiceGeneration', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  generateInvoiceNumber: vi.fn(async () => 'INV-API-1'),
}));
vi.mock('@alga-psa/billing/services/invoiceService', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getClientDetails: vi.fn(async () => ({ client_id: 'client-1', client_name: 'Acme', default_currency_code: 'AUD' })),
  persistManualInvoiceCharges: vi.fn(async () => undefined),
  calculateAndDistributeTax: vi.fn(async () => undefined),
  recomputeInvoiceHeaderTotals: vi.fn(async () => undefined),
  updateInvoiceTotalsAndRecordTransaction: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/billing/lib/billing/resolveManualInvoiceCurrency', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveManualInvoiceCurrency: vi.fn(async () => 'AUD'),
}));
vi.mock('@alga-psa/billing/models/invoice', () => ({
  default: {
    getInvoiceCharges: vi.fn(async () => []),
    getFullInvoiceById: vi.fn(async () => state.insertedInvoices[state.insertedInvoices.length - 1]),
  },
}));

import { InvoiceService } from '../../../lib/api/services/InvoiceService';
import { FinancialService } from '../../../lib/api/services/FinancialService';

describe('REST API invoice services tenant-local invoice dates', () => {
  const context = {
    tenant: 'tenant-1',
    userId: 'user-1',
    user: { user_id: 'user-1', user_type: 'internal' },
  } as any;

  let invoiceService: InvoiceService;
  let financialService: FinancialService;

  beforeEach(() => {
    vi.clearAllMocks();
    state.settings = undefined;
    state.clientPaymentTerms = 'net_15';
    state.profilePaymentTerms = null;
    state.insertedInvoices.length = 0;
    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(SYDNEY_BOUNDARY);

    invoiceService = new InvoiceService();
    vi.spyOn(invoiceService as any, 'getKnex').mockResolvedValue({ knex: makeTrx(), tenant: 'tenant-1' });
    vi.spyOn(invoiceService as any, 'validatePermissions').mockResolvedValue(undefined);
    vi.spyOn(invoiceService as any, 'filterAuditFields').mockImplementation(async (_t: any, d: any) => d);
    vi.spyOn(invoiceService as any, 'createInvoiceLineItems').mockResolvedValue(undefined);
    vi.spyOn(invoiceService as any, 'assertBillingProfileBelongsToClient').mockResolvedValue(undefined);

    financialService = new FinancialService();
    vi.spyOn(financialService as any, 'getKnex').mockResolvedValue({ knex: makeTrx(), tenant: 'tenant-1' });
    vi.spyOn(financialService as any, 'validatePermissions').mockResolvedValue(undefined);
    vi.spyOn(financialService as any, 'generateHATEOASLinks').mockReturnValue({});
  });

  afterEach(() => vi.restoreAllMocks());

  it('InvoiceService.create defaults Sydney invoice_date to 2026-10-19 and due_date to net-15 2026-11-03 (not +30)', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_15';
    vi.spyOn(invoiceService as any, 'loadInvoice').mockResolvedValue({ invoice_id: 'x' });

    await invoiceService.create({ client_id: 'client-1' } as any, context);

    expect(state.insertedInvoices).toHaveLength(1);
    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-11-03',
      due_date_overridden: false,
      payment_term_id: 'net_15',
    });
  });

  it('InvoiceService.duplicate uses tenant-local today and client payment terms instead of server UTC date', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_15';
    vi.spyOn(invoiceService, 'getById')
      .mockResolvedValueOnce({
        invoice_id: 'orig-1',
        client_id: 'client-1',
        billing_profile_id: null,
        invoice_charges: [],
      } as any);
    vi.spyOn(invoiceService as any, 'loadInvoice').mockResolvedValue({ invoice_id: 'dup-1' });

    await invoiceService.duplicate('orig-1', context);

    expect(state.insertedInvoices).toHaveLength(1);
    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-11-03',
      due_date_overridden: false,
      payment_term_id: 'net_15',
      is_manual: true,
    });
  });

  it('InvoiceService.generateManualInvoice uses tenant-local today and client payment terms', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_30';

    await invoiceService.generateManualInvoice(
      {
        clientId: 'client-1',
        items: [{ service_id: 'svc-1', quantity: 1, description: 'Work', rate: 10000 }],
        isPrepayment: false,
      },
      context,
    );

    expect(state.insertedInvoices).toHaveLength(1);
    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-11-18',
      due_date_overridden: false,
      payment_term_id: 'net_30',
    });
  });

  it('falls back to UTC date (2026-10-18) when tenant has no saved timezone', async () => {
    state.clientPaymentTerms = 'net_15';
    vi.spyOn(invoiceService as any, 'loadInvoice').mockResolvedValue({ invoice_id: 'x' });

    await invoiceService.create({ client_id: 'client-1' } as any, context);

    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-18',
      due_date: '2026-11-02',
    });
  });

  it('respects explicit invoice_date and due_date overrides as plain YYYY-MM-DD', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_30';
    vi.spyOn(invoiceService as any, 'loadInvoice').mockResolvedValue({ invoice_id: 'x' });

    await invoiceService.create(
      { client_id: 'client-1', invoice_date: '2026-10-25T15:00:00Z', due_date: '2026-12-01' } as any,
      context,
    );

    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-25',
      due_date: '2026-12-01',
      due_date_overridden: true,
    });
  });

  it('FinancialService.createPrepaymentInvoice uses tenant-local today as due-on-receipt override while preserving payment term snapshot', async () => {
    state.settings = { timezone: 'Australia/Sydney' };
    state.clientPaymentTerms = 'net_30';

    await financialService.createPrepaymentInvoice(
      { client_id: 'client-1', amount: 50000 } as any,
      context,
    );

    expect(state.insertedInvoices).toHaveLength(1);
    expect(state.insertedInvoices[0]).toMatchObject({
      invoice_date: '2026-10-19',
      due_date: '2026-10-19',
      due_date_overridden: true,
      payment_term_id: 'net_30',
      is_prepayment: true,
    });
  });
});
