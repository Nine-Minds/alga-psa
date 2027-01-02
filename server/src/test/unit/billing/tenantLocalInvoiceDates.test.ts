import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Temporal } from '@js-temporal/polyfill';

// Behavioural tests for remaining invoice-creating paths at 2026-10-18T22:00:00Z:
// - Prepaid-block follow-on invoice (tenant-local invoice_date + client payment-terms due_date)
// - Bucket auto-replenishment invoice (tenant-local invoice_date, due-on-receipt override, preserved payment-term snapshot)
// - Credit auto-replenishment / prepayment invoice (tenant-local invoice_date, due-on-receipt override, preserved payment-term snapshot)
// - Prepaid-block issuance row (tenant-local today due_date, no payment terms)

const SYDNEY_BOUNDARY = Temporal.Instant.from('2026-10-18T22:00:00Z');

const state = vi.hoisted(() => ({
  settings: undefined as Record<string, unknown> | undefined,
  clientPaymentTerms: 'net_30' as string | null,
  insertedInvoices: [] as Array<Record<string, any>>,
  insertedIssuances: [] as Array<Record<string, any>>,
  alertRow: null as Record<string, any> | null,
}));

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: any) => fn, getSession: vi.fn() }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/shared/services/numberingService', () => ({
  SharedNumberingService: { getNextNumber: vi.fn(async () => 'INV-9001') },
}));
vi.mock('@alga-psa/core', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  enqueueImmediateJob: vi.fn(async () => undefined),
}));
vi.mock('../../../../../packages/billing/src/actions/invoiceGeneration', () => ({
  generateInvoiceNumber: vi.fn(async () => 'INV-9001'),
}));
vi.mock('../../../../../packages/billing/src/actions/invoiceModification', () => ({
  finalizeInvoiceWithKnex: vi.fn(async () => undefined),
}));
vi.mock('../../../../../packages/billing/src/actions/taxSourceActions', () => ({
  getInitialInvoiceTaxSource: vi.fn(async () => 'internal'),
}));
vi.mock('../../../../../packages/billing/src/services/taxService', () => ({ TaxService: class {} }));
vi.mock('../../../../../packages/billing/src/services/invoiceService', () => ({
  persistManualInvoiceCharges: vi.fn(async () => undefined),
  calculateAndDistributeTax: vi.fn(async () => undefined),
  updateInvoiceTotalsAndRecordTransaction: vi.fn(async () => undefined),
  persistPrepaidBlockIssuance: vi.fn(async () => undefined),
}));
vi.mock('../../../../../packages/billing/src/services/pendingHourBlockService', () => ({
  createPendingHourBlockForInvoiceCharge: vi.fn(async () => ({ blockId: 'block-pending-1' })),
}));
vi.mock('../../../../../packages/billing/src/services/prepaidBlockLifecycleService', () => ({
  EXPIRY_REPLACED_BY_USAGE_BLOCK_REASON: 'replaced_by_usage',
  supersedeExpiryIssuancesForLine: vi.fn(async () => undefined),
}));
vi.mock('@alga-psa/shared/billingClients/prepaidBlockPrice', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadPrepaidBlockPriceTermsForLine: vi.fn(async () => ({
    contractLineId: 'line-1',
    blockMinutes: 600,
    storedPrice: 150000,
    provenance: 'explicit',
    soldAsServiceId: 'service-1',
    contractCurrency: 'AUD',
    catalogPrices: [],
    schedules: [],
  })),
}));

function makeDb() {
  const fn: any = (table: string) => {
    const baseTable = table.split(/\s+/)[0];
    let lastWhere: Record<string, any> = {};
    const qb: any = {
      where: (criteria: any) => {
        if (criteria && typeof criteria === 'object') lastWhere = { ...lastWhere, ...criteria };
        return qb;
      },
      andWhere: () => qb,
      whereNull: () => qb,
      whereIn: () => qb,
      leftJoin: () => qb,
      join: () => qb,
      select: () => {
        if (baseTable === 'contract_line_services') return Promise.resolve([{ service_id: 'service-1' }]);
        if (baseTable === 'prepaid_balance_alerts') {
          return Promise.resolve(state.alertRow ? [{ alert_id: state.alertRow.alert_id }] : []);
        }
        return qb;
      },
      forUpdate: () => qb,
      update: async () => 1,
      first: async () => {
        if (baseTable === 'tenant_settings') return state.settings ? { settings: state.settings } : undefined;
        if (baseTable === 'clients') {
          return {
            client_id: 'client-1',
            client_name: 'Acme',
            default_currency_code: 'USD',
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
            payment_terms: null,
            preferred_payment_method: null,
          };
        }
        if (baseTable === 'service_catalog') {
          return { service_id: 'service-1', service_name: 'Support', default_rate: 15000 };
        }
        if (baseTable === 'invoice_charges') {
          return { item_id: 'charge-1' };
        }
        if (baseTable === 'hour_blocks') {
          return lastWhere.issuance_id ? { block_id: 'block-followon-1' } : undefined;
        }
        if (baseTable === 'contract_line_block_issuances') {
          if (state.alertRow && state.insertedIssuances.length === 0) return undefined;
          return {
            issuance_id: 'issuance-1',
            contract_line_id: 'line-1',
            client_contract_id: 'cc-1',
            client_id: 'client-1',
            status: 'scheduled',
            due_date: state.insertedIssuances.at(-1)?.due_date ?? '2026-10-19',
          };
        }
        if (baseTable === 'contract_line_prepaid_blocks') {
          return {
            contract_line_id: 'line-1',
            block_minutes: 600,
            block_price: 150000,
            sold_as_service_id: 'service-1',
            expiry_months: 12,
            contract_currency_code: 'AUD',
            sold_as_service_name: 'Prepaid Support',
            replenishment_tier: 'draft',
          };
        }
        if (baseTable === 'prepaid_balance_alerts') {
          return state.alertRow;
        }
        if (baseTable === 'client_billing_settings') {
          return {
            prepaid_replenishment_tier: 'draft',
            prepaid_credit_replenishment_amount: 50000,
            prepaid_bucket_replenishment_minutes: 600,
            prepaid_replenishment_horizon_days: 30,
          };
        }
        return undefined;
      },
      insert: (row: Record<string, any>) => {
        if (baseTable === 'invoices') {
          state.insertedInvoices.push(row);
          return {
            returning: async () => [{ invoice_id: row.invoice_id ?? 'inv-credit-1', ...row }],
          };
        }
        if (baseTable === 'contract_line_block_issuances') {
          state.insertedIssuances.push(row);
        }
        return Promise.resolve([row]);
      },
      then: (resolve: any, reject: any) => {
        if (baseTable === 'client_contracts') {
          return Promise.resolve([
            {
              client_contract_id: 'cc-1',
              contract_id: 'contract-1',
              end_date: null,
              renewal_mode: 'auto',
              use_tenant_renewal_defaults: false,
              tenant_default_renewal_mode: 'auto',
              status: 'active',
              decision_due_date: null,
              prepaid_replenishment_tier: 'draft',
              prepaid_credit_replenishment_amount: null,
              prepaid_bucket_replenishment_minutes: null,
              prepaid_replenishment_horizon_days: 30,
            },
          ]).then(resolve, reject);
        }
        return Promise.resolve([]).then(resolve, reject);
      },
    };
    return qb;
  };
  fn.fn = { now: () => 'NOW()' };
  fn.raw = (sql: string) => sql;
  fn.transaction = async (cb: (trx: any) => Promise<unknown>) => cb(fn);
  return fn;
}

import { createPrepaidBlockFollowOnInvoice } from '../../../../../packages/billing/src/services/prepaidBlockFollowOnInvoice';
import { createPrepaidReplenishmentInvoice } from '../../../../../packages/billing/src/lib/prepaidAutoReplenishment';
import { replenishOpenPrepaidBalanceAlerts } from '../../../lib/eventBus/subscribers/prepaidAutoReplenishment';

describe('tenant-local invoice dates across prepaid follow-on, auto-replenishment, and issuance paths', () => {
  beforeEach(() => {
    state.settings = undefined;
    state.clientPaymentTerms = 'net_30';
    state.insertedInvoices.length = 0;
    state.insertedIssuances.length = 0;
    state.alertRow = null;
    vi.spyOn(Temporal.Now, 'instant').mockReturnValue(SYDNEY_BOUNDARY);
  });

  afterEach(() => vi.restoreAllMocks());

  describe('prepaid-block follow-on invoice', () => {
    it('Sydney tenant at 2026-10-18T22:00Z gets invoice_date 2026-10-19 and client net-30 due_date 2026-11-18', async () => {
      state.settings = { timezone: 'Australia/Sydney' };
      state.clientPaymentTerms = 'net_30';

      await createPrepaidBlockFollowOnInvoice({
        trx: makeDb(),
        tenant: 'tenant-1',
        client: { client_id: 'client-1' },
        issuanceId: 'issuance-1',
        invoiceNumber: 'INV-9001',
        createdBy: null,
      });

      expect(state.insertedInvoices).toHaveLength(1);
      expect(state.insertedInvoices[0]).toMatchObject({
        invoice_date: '2026-10-19',
        due_date: '2026-11-18',
        due_date_overridden: false,
        payment_term_id: 'net_30',
        billing_profile_id: 'profile-default',
      });
    });

    it('no saved timezone falls back to UTC date 2026-10-18 and net-15 due_date 2026-11-02', async () => {
      state.clientPaymentTerms = 'net_15';

      await createPrepaidBlockFollowOnInvoice({
        trx: makeDb(),
        tenant: 'tenant-1',
        client: { client_id: 'client-1' },
        issuanceId: 'issuance-1',
        invoiceNumber: 'INV-9001',
        createdBy: null,
      });

      expect(state.insertedInvoices[0]).toMatchObject({
        invoice_date: '2026-10-18',
        due_date: '2026-11-02',
        payment_term_id: 'net_15',
      });
    });
  });

  describe('bucket auto-replenishment invoice', () => {
    it('Sydney tenant at 2026-10-18T22:00Z gets invoice_date 2026-10-19, due-on-receipt due_date 2026-10-19 with due_date_overridden, and preserved net-30 snapshot', async () => {
      state.settings = { timezone: 'Australia/Sydney' };
      state.clientPaymentTerms = 'net_30';

      await createPrepaidReplenishmentInvoice(makeDb(), {
        tenant: 'tenant-1',
        clientId: 'client-1',
        subject: 'bucket',
        amount: 600,
        currencyCode: 'AUD',
        serviceId: 'service-1',
        hourlyRate: 15000,
      });

      expect(state.insertedInvoices).toHaveLength(1);
      expect(state.insertedInvoices[0]).toMatchObject({
        invoice_date: '2026-10-19',
        due_date: '2026-10-19',
        due_date_overridden: true,
        payment_term_id: 'net_30',
      });
    });

    it('no saved timezone falls back to UTC date 2026-10-18 with due-on-receipt override', async () => {
      await createPrepaidReplenishmentInvoice(makeDb(), {
        tenant: 'tenant-1',
        clientId: 'client-1',
        subject: 'bucket',
        amount: 600,
        currencyCode: 'USD',
        serviceId: 'service-1',
        hourlyRate: 15000,
      });

      expect(state.insertedInvoices[0]).toMatchObject({
        invoice_date: '2026-10-18',
        due_date: '2026-10-18',
        due_date_overridden: true,
      });
    });
  });

  describe('credit auto-replenishment / prepayment invoice', () => {
    it('Sydney tenant at 2026-10-18T22:00Z gets plain YYYY-MM-DD invoice_date 2026-10-19, due-on-receipt due_date 2026-10-19 with due_date_overridden, and preserved net-30 snapshot', async () => {
      state.settings = { timezone: 'Australia/Sydney' };
      state.clientPaymentTerms = 'net_30';

      await createPrepaidReplenishmentInvoice(makeDb(), {
        tenant: 'tenant-1',
        clientId: 'client-1',
        subject: 'credit',
        amount: 50000,
        currencyCode: 'AUD',
      });

      expect(state.insertedInvoices).toHaveLength(1);
      expect(state.insertedInvoices[0]).toMatchObject({
        invoice_date: '2026-10-19',
        due_date: '2026-10-19',
        due_date_overridden: true,
        payment_term_id: 'net_30',
      });
    });
  });

  describe('prepaid-block issuance row (subscriber)', () => {
    it('Sydney tenant at 2026-10-18T22:00Z stamps issuance due_date as tenant-local today 2026-10-19 (no payment terms)', async () => {
      state.settings = { timezone: 'Australia/Sydney' };
      state.clientPaymentTerms = 'net_30';
      state.alertRow = {
        alert_id: 'alert-1',
        client_id: 'client-1',
        alert_type: 'prepaid_block',
        resolved_at: null,
        replenishment_status: null,
        replenishment_invoice_id: null,
        replenishment_credit_amount: null,
        replenishment_bucket_minutes: null,
        credit_currency_code: null,
        service_catalog_id: null,
        contract_line_id: 'line-1',
        bucket_usage_id: null,
        hour_block_id: 'block-old-1',
        bucket_percent: null,
      };

      const summary = await replenishOpenPrepaidBalanceAlerts(makeDb(), 'tenant-1', 'client-1');

      expect(summary.created).toBe(1);
      expect(state.insertedIssuances).toHaveLength(1);
      expect(state.insertedIssuances[0].due_date).toBe('2026-10-19');
      expect(state.insertedInvoices).toHaveLength(1);
      expect(state.insertedInvoices[0]).toMatchObject({
        invoice_date: '2026-10-19',
        due_date: '2026-11-18',
      });
    });

    it('no saved timezone stamps issuance due_date as UTC date 2026-10-18', async () => {
      state.alertRow = {
        alert_id: 'alert-2',
        client_id: 'client-1',
        alert_type: 'prepaid_block',
        resolved_at: null,
        replenishment_status: null,
        replenishment_invoice_id: null,
        replenishment_credit_amount: null,
        replenishment_bucket_minutes: null,
        credit_currency_code: null,
        service_catalog_id: null,
        contract_line_id: 'line-1',
        bucket_usage_id: null,
        hour_block_id: 'block-old-1',
        bucket_percent: null,
      };

      const summary = await replenishOpenPrepaidBalanceAlerts(makeDb(), 'tenant-1', 'client-1');

      expect(summary.created).toBe(1);
      expect(state.insertedIssuances[0].due_date).toBe('2026-10-18');
      expect(state.insertedInvoices[0]).toMatchObject({
        invoice_date: '2026-10-18',
        due_date: '2026-11-17',
      });
    });
  });
});
