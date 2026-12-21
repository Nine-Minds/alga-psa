import { beforeEach, describe, expect, it, vi } from 'vitest';

/** No double collection: a non-direct owner never gets a direct auto-pay scheduler (F010/F012). */
const mocks = vi.hoisted(() => ({
  ownerByInvoice: {} as Record<string, string>,
  defaultOwner: 'direct' as string,
  startInvoiceAutopay: vi.fn(async () => undefined),
  signalInvoiceAutopay: vi.fn(async () => true),
  chargeSavedPaymentMethod: vi.fn(async () => ({ status: 'succeeded', paymentIntentId: 'pi_1' })),
  recordAutoPaySuccess: vi.fn(async () => ({ success: true })),
  expireActiveLinksForInvoice: vi.fn(async () => undefined),
  getConnection: vi.fn(),
  tenantDb: vi.fn(),
}));

vi.mock('@alga-psa/db', () => ({ getConnection: mocks.getConnection, tenantDb: mocks.tenantDb }));
vi.mock('../../../lib/payments/PaymentService', () => ({
  PaymentService: {
    create: vi.fn(async () => ({
      expireActiveLinksForInvoice: mocks.expireActiveLinksForInvoice,
      recordAutoPaySuccess: mocks.recordAutoPaySuccess,
    })),
  },
}));
vi.mock('../../../lib/payments/StripePaymentProvider', () => ({
  createStripePaymentProvider: vi.fn(() => ({
    capabilities: () => ({ supportedCurrencies: ['USD', 'EUR'] }),
    prepareSavedPaymentMethodCharge: async () => mocks.chargeSavedPaymentMethod,
  })),
}));
vi.mock('../../../lib/temporal/invoiceAutopay', () => ({
  startInvoiceAutopay: mocks.startInvoiceAutopay,
  signalInvoiceAutopay: mocks.signalInvoiceAutopay,
  signalProfileAutopayChanged: vi.fn(),
}));
vi.mock('../../../lib/payments/stripeWebhookEvents', () => ({ reconcileStripeWebhookEvents: vi.fn() }));
vi.mock('@alga-psa/email', () => ({ getSystemEmailService: vi.fn() }));
vi.mock('@alga-psa/billing/services/invoiceBillingRecipientService', () => ({ resolveInvoiceBillingRecipient: vi.fn() }));
vi.mock('@alga-psa/billing/lib/payments/invoicePaymentUrls', () => ({ buildDurablePaymentUrl: vi.fn(), buildPortalInvoiceUrl: vi.fn() }));
vi.mock('@alga-psa/event-bus/publishers', () => ({ publishWorkflowEvent: vi.fn() }));
vi.mock('@alga-psa/billing/services/invoiceCollectionOwner', () => ({
  resolveInvoiceCollectionOwner: vi.fn(async ({ invoiceId }: { invoiceId: string }) => ({
    owner: mocks.ownerByInvoice[invoiceId] ?? mocks.defaultOwner,
  })),
  ownerPermitsDirectAutopay: (o: string) => o === 'direct',
}));

import { AutopayService } from '../../../lib/payments/AutopayService';

function createChainBuilder(rowsByTable: Record<string, any>, updates: Array<{ table: string; patch: any }>, inserts: Array<{ table: string; row: any }>) {
  return (tableName: string) => {
    const state = { where: {} as Record<string, any> };
    const builder: any = {
      where(arg: any) {
        if (arg && typeof arg === 'object') Object.assign(state.where, arg);
        return builder;
      },
      whereIn() { return builder; },
      whereNotNull() { return builder; },
      whereNotExists() { return builder; },
      whereExists() { return builder; },
      sum() { return builder; },
      select: async () => rowsByTable[tableName] ?? [],
      first: async () => {
        const entry = rowsByTable[tableName];
        if (typeof entry === 'function') return entry(state.where);
        return Array.isArray(entry) ? entry[0] : entry;
      },
      insert: async (row: any) => {
        inserts.push({ table: tableName, row });
        return [row];
      },
      update: async (patch: any) => {
        updates.push({ table: tableName, patch });
        return 1;
      },
    };
    return builder;
  };
}

describe('AutopayService collection-owner guard', () => {
  beforeEach(() => {
    mocks.defaultOwner = 'direct';
    mocks.ownerByInvoice = {};
    mocks.startInvoiceAutopay.mockClear();
    mocks.signalInvoiceAutopay.mockClear();
    mocks.chargeSavedPaymentMethod.mockClear();
    mocks.recordAutoPaySuccess.mockClear();
    mocks.expireActiveLinksForInvoice.mockClear();
    mocks.getConnection.mockReset();
    mocks.tenantDb.mockReset();
  });

  it('direct owner: kickoff and charge-now start/signal the Temporal workflow as before', async () => {
    await AutopayService.startInvoiceAutopay('t1', 'inv-1');
    expect(mocks.startInvoiceAutopay).toHaveBeenCalledWith('t1', 'inv-1');
    expect(await AutopayService.chargeInvoiceNow('t1', 'inv-1')).toBe(true);
    expect(mocks.signalInvoiceAutopay).toHaveBeenCalledWith('t1', 'inv-1', 'chargeNow');
  });

  it.each(['algapay', 'offline', 'none'])('%s owner: no workflow is started and charge-now is refused', async (owner) => {
    mocks.defaultOwner = owner;
    await AutopayService.startInvoiceAutopay('t1', 'inv-1');
    expect(await AutopayService.chargeInvoiceNow('t1', 'inv-1')).toBe(false);
    expect(mocks.startInvoiceAutopay).not.toHaveBeenCalled();
    expect(mocks.signalInvoiceAutopay).not.toHaveBeenCalled();
  });

  it('prepareInvoiceAutopay skips AlgaPay-owned invoices without creating an attempt', async () => {
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue(knex);
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder({}, updates, inserts),
    }));
    mocks.ownerByInvoice['inv-algapay'] = 'algapay';

    const service = await AutopayService.create('t1');
    const result = await service.prepareInvoiceAutopay('inv-algapay');
    expect(result).toEqual({ status: 'skip', reason: 'not_direct_owner' });
    expect(inserts).toEqual([]);
  });

  it('prepareInvoiceAutopay still schedules direct-owned invoices with enabled mandate', async () => {
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue(knex);
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder(
        {
          invoices: { invoice_id: 'inv-direct', status: 'sent', invoice_type: 'standard', billing_profile_id: 'bp-1', client_id: 'c-1', total_amount: 12500, credit_applied: 0, currency_code: 'USD' },
          invoice_autopay_attempts: undefined,
          payment_provider_configs: { settings: { autopayEnabled: true } },
          billing_profile_autopay: { billing_profile_id: 'bp-1', is_enabled: true, payment_method_id: 'pm-1' },
          invoice_payments: { total: 0 },
          payment_methods: { payment_method_id: 'pm-1', external_payment_method_id: 'pm_ext_1', external_customer_id: 'cus_ext_1' },
        },
        updates,
        inserts,
      ),
    }));
    mocks.ownerByInvoice['inv-direct'] = 'direct';

    const service = await AutopayService.create('t1');
    const result = await service.prepareInvoiceAutopay('inv-direct');
    expect('attemptId' in result).toBe(true);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe('invoice_autopay_attempts');
  });

  it('executeAttempt cancels and never charges Stripe when owner is algapay', async () => {
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue(knex);
    let callCount = 0;
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder(
        {
          invoice_autopay_attempts: () => {
            callCount += 1;
            return {
              attempt_id: 'att-1',
              invoice_id: 'inv-algapay',
              billing_profile_id: 'bp-1',
              status: callCount === 1 ? 'scheduled' : 'processing',
              updated_at: new Date().toISOString(),
            };
          },
        },
        updates,
        inserts,
      ),
    }));
    mocks.ownerByInvoice['inv-algapay'] = 'algapay';

    const service = await AutopayService.create('t1');
    const result = await service.executeAttempt('att-1');
    expect(result).toEqual({ status: 'cancelled', reason: 'not_direct_owner' });
    expect(mocks.chargeSavedPaymentMethod).not.toHaveBeenCalled();
    expect(updates.some((u) => u.table === 'invoice_autopay_attempts' && u.patch.status === 'cancelled')).toBe(true);
  });

  it('executeAttempt still charges Stripe for a direct-owned attempt', async () => {
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue(knex);
    let callCount = 0;
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder(
        {
          invoice_autopay_attempts: () => {
            callCount += 1;
            return {
              attempt_id: 'att-direct',
              invoice_id: 'inv-direct',
              billing_profile_id: 'bp-1',
              payment_method_id: 'pm-1',
              idempotency_key: 'idem-1',
              currency: 'USD',
              status: callCount === 1 ? 'scheduled' : 'processing',
              updated_at: new Date().toISOString(),
            };
          },
          invoices: { invoice_id: 'inv-direct', status: 'sent', client_id: 'c-1', invoice_number: 'INV-1', total_amount: 12500, credit_applied: 0, currency_code: 'USD' },
          payment_provider_configs: { settings: { autopayEnabled: true } },
          billing_profile_autopay: { billing_profile_id: 'bp-1', is_enabled: true, payment_method_id: 'pm-1' },
          payment_methods: { payment_method_id: 'pm-1', external_payment_method_id: 'pm_ext_1', external_customer_id: 'cus_ext_1' },
          invoice_payments: { total: 0 },
        },
        updates,
        inserts,
      ),
    }));
    mocks.ownerByInvoice['inv-direct'] = 'direct';

    const service = await AutopayService.create('t1');
    const result = await service.executeAttempt('att-direct');
    expect(result).toEqual({ status: 'succeeded' });
    expect(mocks.chargeSavedPaymentMethod).toHaveBeenCalledTimes(1);
  });

  it('listAutopayReconcileWork filters out AlgaPay-owned invoices and preserves direct invoices', async () => {
    const inserts: Array<{ table: string; row: any }> = [];
    const updates: Array<{ table: string; patch: any }> = [];
    const knex: any = { fn: { now: () => new Date('2027-01-01T00:00:00Z') }, raw: vi.fn() };
    mocks.getConnection.mockResolvedValue(knex);
    mocks.tenantDb.mockImplementation(() => ({
      table: createChainBuilder(
        {
          invoice_autopay_attempts: [{ invoice_id: 'inv-direct-open' }],
          invoices: [{ invoice_id: 'inv-algapay-missed' }, { invoice_id: 'inv-direct-missed' }],
        },
        updates,
        inserts,
      ),
    }));
    mocks.ownerByInvoice['inv-direct-open'] = 'direct';
    mocks.ownerByInvoice['inv-direct-missed'] = 'direct';
    mocks.ownerByInvoice['inv-algapay-missed'] = 'algapay';

    const service = await AutopayService.create('t1');
    const work = await service.listAutopayReconcileWork();
    expect(work).toEqual([
      { invoiceId: 'inv-direct-missed', hasOpenAttempt: false },
      { invoiceId: 'inv-direct-open', hasOpenAttempt: true },
    ]);
  });
});
