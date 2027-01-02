import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../actions/_dbTestUtils';

// An invoice with no tax provider keeps the totals, rows and ledger it had
// before the provider seam. Imports only modules that predate calculate-after-save.

const state = vi.hoisted(() => ({ db: null as any, tenant: '', userId: '' }));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/auth')>()),
  withAuth: (fn: any) => (...args: any[]) =>
    fn({ user_id: state.userId, tenant: state.tenant, user_type: 'internal', roles: [] }, { tenant: state.tenant }, ...args),
  getSession: async () => ({ user: { id: state.userId, tenant: state.tenant } }),
}));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
}));

import { updateInvoiceManualItems } from '../../actions/invoiceModification';
import {
  calculateAndDistributeTax,
  getClientDetails,
  persistManualInvoiceCharges,
  updateInvoiceTotalsAndRecordTransaction,
} from '../../services/invoiceService';
import { TaxService } from '../../services/taxService';
import { BillingEngine } from '../billing/billingEngine';

let db: Knex;
const tenant = uuidv4();
const userId = uuidv4();
const clientId = uuidv4();
const profileId = uuidv4();
const nyRateId = uuidv4();
const serviceTypeId = uuidv4();
const rated = uuidv4();
const unrated = uuidv4();

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  state.db = db;
  state.tenant = tenant;
  state.userId = userId;
  await db('tenants').insert({
    tenant, client_name: 'No provider', email: `np-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await db('users').insert({
    tenant, user_id: userId, username: `np-${userId.slice(0, 8)}`,
    email: `np-${userId.slice(0, 8)}@example.invalid`, hashed_password: 'x', user_type: 'internal',
  });
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Managed', order_number: 1 });
  await db('tax_regions').insert({ tenant, region_code: 'US-NY', region_name: 'US-NY' });
  await db('tax_rates').insert({
    tenant, tax_rate_id: nyRateId, region_code: 'US-NY', tax_percentage: 8, start_date: '2020-01-01',
  });
  for (const [service_id, service_name, tax_rate_id] of [[rated, 'Rated', nyRateId], [unrated, 'Unrated', null]]) {
    await db('service_catalog').insert({
      tenant, service_id, service_name, tax_rate_id, billing_method: 'fixed', custom_service_type_id: serviceTypeId,
    });
  }
  await db('clients').insert({ tenant, client_id: clientId, client_name: 'Acme' });
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: profileId, client_id: clientId, name: 'Default', is_default: true,
  });
  await db('client_tax_rates').insert({
    tenant, client_tax_rates_id: uuidv4(), client_id: clientId, tax_rate_id: nyRateId, is_default: true,
  });
}, 600_000);

afterAll(async () => {
  await db?.destroy();
});

describe('an invoice with no tax provider', () => {
  it('has unchanged line, detail, invoice and ledger figures, and no provider rows', async () => {
    const invoiceId = uuidv4();
    const bundle = uuidv4();
    await db('invoices').insert({
      tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: 'NP-1', invoice_date: '2026-03-01',
      due_date: '2026-03-31', total_amount: 0, status: 'draft', is_manual: true, currency_code: 'USD',
    });
    await db('invoice_charges').insert({
      tenant, invoice_id: invoiceId, item_id: bundle, description: 'Bundle', quantity: 1,
      unit_price: 1000, net_amount: 1000, total_price: 1000, is_taxable: true, tax_region: 'US-NY',
    });
    const details = [uuidv4(), uuidv4()];
    for (const [index, detailId] of details.entries()) {
      await db('invoice_charge_details').insert({
        tenant, item_detail_id: detailId, item_id: bundle, service_id: rated,
        config_id: uuidv4(), quantity: 1, rate: 500,
      });
      await db('invoice_charge_fixed_details').insert({
        tenant, item_detail_id: detailId, allocated_amount: index ? 400 : 600, is_taxable: index === 0,
      });
    }

    await db.transaction(async (trx) => {
      const client = await getClientDetails(trx, tenant, clientId);
      await persistManualInvoiceCharges(trx, invoiceId, [
        { service_id: rated, rate: 9999, quantity: 1, description: 'Rated' },
        { service_id: unrated, rate: 3000, quantity: 1, description: 'Unrated', tax_rate_id: null },
        {
          rate: 0, quantity: 1, description: 'Discount', is_discount: true,
          discount_type: 'percentage', discount_percentage: 10,
        },
      ] as any, client, { user: { id: userId } } as any, tenant);
      await calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
      await updateInvoiceTotalsAndRecordTransaction(trx, invoiceId, client, tenant, 'NP-1');
    });

    const figures = async () => {
      const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
      const charges = await db('invoice_charges').where({ tenant, invoice_id: invoiceId }).orderBy('net_amount', 'desc');
      const rows = await db('invoice_charge_fixed_details').where({ tenant }).whereIn('item_detail_id', details)
        .orderBy('allocated_amount', 'desc');
      const ledger = await db('transactions').where({ tenant, invoice_id: invoiceId }).orderBy('created_at');
      return {
        invoice: [invoice.tax_source, Number(invoice.subtotal), Number(invoice.tax), Number(invoice.total_amount)],
        lines: charges.map((c) => [
          Number(c.net_amount), Number(c.tax_amount), Number(c.tax_rate), Number(c.total_price),
          c.is_taxable, c.tax_treatment,
        ]),
        details: rows.map((r) => [Number(r.tax_amount), Number(r.tax_rate)]),
        ledger: ledger.map((t) => [t.type, Number(t.amount)]),
      };
    };

    expect(await figures()).toEqual({
      invoice: ['internal', 12599, 764, 13363],
      lines: [
        [9999, 720, 8, 10719, true, 'taxable'],
        [3000, 0, 0, 3000, false, 'non_taxable'],
        [1000, 44, 0, 1044, true, null],
        [-1400, 0, 0, -1400, false, 'non_taxable'],
      ],
      details: [[44, 8], [0, 0]],
      ledger: [['invoice_generated', 13363]],
    });

    await db.transaction(async (trx) => {
      await trx('invoice_charges').where({ tenant, invoice_id: invoiceId, service_id: rated })
        .update({ unit_price: 20000, net_amount: 20000, total_price: 20000 });
      await new BillingEngine().recalculateInvoice(invoiceId, trx, tenant);
    });

    expect(await figures()).toMatchObject({
      invoice: ['internal', 21600, 1484, 23084],
      ledger: [['invoice_generated', 13363], ['invoice_adjustment', 9721]],
    });

    for (const table of ['tax_provider_documents', 'tax_provider_operations', 'tax_provider_line_results']) {
      expect(await db(table).where({ tenant })).toHaveLength(0);
    }
    expect((await db('invoices').where({ tenant, invoice_id: invoiceId }).first()).tax_provider).toBeNull();
  });

  it('saves an edited null tax choice as non-taxable, rated service or not', async () => {
    const invoiceId = uuidv4();
    await db('invoices').insert({
      tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: 'NP-2', invoice_date: '2026-03-01',
      due_date: '2026-03-31', total_amount: 0, status: 'draft', is_manual: true, currency_code: 'USD',
    });
    await db.transaction(async (trx) => {
      const client = await getClientDetails(trx, tenant, clientId);
      await persistManualInvoiceCharges(trx, invoiceId, [
        { service_id: rated, rate: 3000, quantity: 1, description: 'Rated' },
        { service_id: unrated, rate: 2000, quantity: 1, description: 'Unrated' },
        { service_id: rated, rate: 1000, quantity: 1, description: 'Switched' },
      ] as any, client, { user: { id: userId } } as any, tenant);
      await calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
      await updateInvoiceTotalsAndRecordTransaction(trx, invoiceId, client, tenant, 'NP-2');
    });
    const charges = () => db('invoice_charges').where({ tenant, invoice_id: invoiceId }).orderBy('net_amount', 'desc');
    const [first, second, third] = await charges();

    const result = await updateInvoiceManualItems(invoiceId, {
      newItems: [],
      removedItemIds: [],
      updatedItems: [first, second, third].map((line, index) => ({
        item_id: line.item_id, service_id: index === 2 ? unrated : line.service_id,
        rate: Number(line.unit_price), quantity: 1, tax_rate_id: null,
      })),
    } as any);
    expect(result).not.toHaveProperty('success', false);

    expect((await charges()).map((c) => [c.tax_treatment, c.is_taxable, c.tax_region, Number(c.tax_amount)]))
      .toEqual(Array(3).fill(['non_taxable', false, null, 0]));
    const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect([Number(invoice.tax), Number(invoice.total_amount)]).toEqual([0, 6000]);
  });
});
