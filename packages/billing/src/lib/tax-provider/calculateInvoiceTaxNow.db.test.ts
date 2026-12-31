import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../actions/_dbTestUtils';

// Real Postgres and the fake provider. Set TEST_DB_PORT and a private TEST_DB_NAME (test_*).

const state = vi.hoisted(() => ({ db: null as any, tenant: '', flagOn: true }));

vi.mock('@alga-psa/auth', () => ({ withAuth: (fn: unknown) => fn }));
vi.mock('@alga-psa/auth/rbac', () => ({ hasPermission: vi.fn(async () => true) }));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/db')>()),
  createTenantKnex: async () => ({ knex: state.db, tenant: state.tenant }),
}));
vi.mock('@alga-psa/core/features', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@alga-psa/core/features')>()),
  isFeatureFlagEnabled: async () => state.flagOn,
}));

import { convertQuoteToDraftInvoice as convertInWorkflow } from '@alga-psa/shared/workflow/runtime/actions/businessOperations/crmWorkerDal';
import { resolveTaxProviderStamp } from '@alga-psa/shared/billingClients/taxProvider/resolveEffectiveTaxProvider';
import { changeInvoiceTaxSourceInternal, validateInvoiceFinalizationInternal } from '../../actions/taxSourceActions';
import {
  calculateAndDistributeTax,
  getClientDetails,
  persistInvoiceCharges,
  persistManualInvoiceCharges,
  updateInvoiceTotalsAndRecordTransaction,
} from '../../services/invoiceService';
import { convertQuoteToDraftInvoice } from '../../services/quoteConversionService';
import { TaxService } from '../../services/taxService';
import { listTaxProviderOperationsForInvoice } from '../../repositories/taxProviderOperationRepository';
import { getTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';
import { createFakeTaxProvider } from '../../test-utils/fakeTaxProvider';
import { BillingEngine } from '../billing/billingEngine';
import { buildTaxableDocument } from './buildTaxableDocument';
import { calculateInvoiceTaxNow } from './calculateInvoiceTaxNow';
import { isTaxProviderError } from './errors';
import { getTaxProviderOperationHandler } from './operationHandlers';
import { registerTaxProviderCalculateHandler } from './registerCalculateHandler';
import { registerTaxProvider } from './registry';
import type { TaxProvider, TaxProviderCalculation, TaxProviderDocumentInput } from './types';

let db: Knex;
const tenant = uuidv4();
const userId = uuidv4();
const serviceTypeId = uuidv4();
const nyRateId = uuidv4();
let ratedService: string;
let unratedService: string;

/** The fake at 10%, with a hook around `calculate` for holding or spoiling answers. */
const fake = createFakeTaxProvider();
let calls: TaxProviderDocumentInput[] = [];
let beforeAnswer: (() => Promise<void>) | null = null;
let spoil: ((answer: TaxProviderCalculation) => TaxProviderCalculation) | null = null;
const unregister = registerTaxProvider({
  id: 'fake',
  async forTenant(forTenant): Promise<TaxProvider> {
    const provider = await fake.definition.forTenant(forTenant);
    return {
      ...provider,
      async calculate(input) {
        calls.push(input);
        const answer = await provider.calculate(input);
        const hold = beforeAnswer;
        beforeAnswer = null;
        await hold?.();
        return spoil ? spoil(answer) : answer;
      },
    };
  },
});

async function insertService(name: string, extra: Record<string, unknown> = {}) {
  const serviceId = uuidv4();
  await db('service_catalog').insert({
    tenant, service_id: serviceId, service_name: name, billing_method: 'fixed',
    custom_service_type_id: serviceTypeId, ...extra,
  });
  return serviceId;
}

/** A client with its default profile and tax region. */
async function insertClient(extra: Record<string, unknown> = {}) {
  const clientId = uuidv4();
  await db('clients').insert({ tenant, client_id: clientId, client_name: `C ${clientId.slice(0, 8)}`, ...extra });
  const profileId = await insertProfile(clientId, { is_default: true });
  await db('client_tax_rates').insert({
    tenant, client_tax_rates_id: uuidv4(), client_id: clientId, tax_rate_id: nyRateId, is_default: true,
  });
  return { clientId, profileId };
}

async function insertProfile(clientId: string, extra: Record<string, unknown> = {}) {
  const profileId = uuidv4();
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: profileId, client_id: clientId, name: `P ${profileId.slice(0, 8)}`, ...extra,
  });
  return profileId;
}

async function insertInvoiceRow(clientId: string, extra: Record<string, unknown> = {}) {
  const invoiceId = uuidv4();
  await db('invoices').insert({
    tenant, invoice_id: invoiceId, client_id: clientId, invoice_number: `S5-${invoiceId.slice(0, 8)}`,
    invoice_date: '2026-03-01', due_date: '2026-03-31', total_amount: 0, status: 'draft',
    is_manual: true, currency_code: 'USD', ...extra,
  });
  return invoiceId;
}

type Item = { service_id?: string; rate: number; quantity?: number; tax_rate_id?: string | null } & Record<string, unknown>;
const manual = (items: Item[]) => items.map((item) => ({ quantity: 1, description: 'Line', ...item })) as any;
const session = { user: { id: userId } } as any;

/** A first save, as the manual invoice path does it. */
async function saveInvoice(
  clientId: string,
  items: Item[],
  extra: Record<string, unknown> = { tax_provider: 'fake' },
) {
  const invoiceId = await insertInvoiceRow(clientId, extra);
  await db.transaction(async (trx) => {
    const client = await getClientDetails(trx, tenant, clientId);
    await persistManualInvoiceCharges(trx, invoiceId, manual(items), client, session, tenant);
    await calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
    await updateInvoiceTotalsAndRecordTransaction(trx, invoiceId, client, tenant, `S5-${invoiceId.slice(0, 8)}`);
  });
  return invoiceId;
}

/** A later edit: change rows, then recalculate the draft in the same transaction. */
async function editInvoice(invoiceId: string, change: (trx: Knex.Transaction) => Promise<unknown>) {
  await db.transaction(async (trx) => {
    await change(trx);
    await new BillingEngine().recalculateInvoice(invoiceId, trx, tenant);
  });
}
const reprice = (invoiceId: string, amount: number) => editInvoice(invoiceId, (trx) =>
  trx('invoice_charges').where({ tenant, invoice_id: invoiceId })
    .update({ unit_price: amount, net_amount: amount, total_price: amount }));

async function amounts(invoiceId: string) {
  const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
  const charges = await db('invoice_charges').where({ tenant, invoice_id: invoiceId }).orderBy('net_amount', 'desc');
  const ledger = await db('transactions').where({ tenant, invoice_id: invoiceId });
  return {
    invoice,
    charges,
    header: [Number(invoice.subtotal), Number(invoice.tax), Number(invoice.total_amount)],
    lineTax: charges.map((charge) => Number(charge.tax_amount)),
    ledger: ledger.reduce((sum, row) => sum + Number(row.amount), 0),
    postings: ledger.length,
  };
}
const document = (invoiceId: string) => getTaxProviderDocument(db, tenant, invoiceId);
const operations = (invoiceId: string) => listTaxProviderOperationsForInvoice(db, tenant, invoiceId);
const lineResults = (invoiceId: string) => db('tax_provider_line_results').where({ tenant, invoice_id: invoiceId });
const calculate = (invoiceId: string) => calculateInvoiceTaxNow(db, tenant, invoiceId);
const gate = (invoiceId: string) => validateInvoiceFinalizationInternal(db, tenant, invoiceId);

/** Holds the next provider answer open while `during` runs. */
async function whileCalculating(invoiceId: string, during: () => Promise<unknown>) {
  let arrived!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  beforeAnswer = async () => { arrived(); await released; };
  const running = calculate(invoiceId);
  await reached;
  try {
    await during();
  } finally {
    release();
  }
  return running;
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();
  state.db = db;
  state.tenant = tenant;
  await db('tenants').insert({
    tenant, client_name: 'Tax provider S5', email: `s5-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await db('users').insert({
    tenant, user_id: userId, username: `s5-${userId.slice(0, 8)}`,
    email: `s5-${userId.slice(0, 8)}@example.invalid`, hashed_password: 'x', user_type: 'internal',
  });
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Managed', order_number: 1 });
  await db('tax_regions').insert({ tenant, region_code: 'US-NY', region_name: 'US-NY' });
  await db('tax_rates').insert({
    tenant, tax_rate_id: nyRateId, region_code: 'US-NY', tax_percentage: 8, start_date: '2020-01-01',
  });
  ratedService = await insertService('Monitoring', { tax_rate_id: nyRateId });
  unratedService = await insertService('Unrated');
}, 600_000);

beforeEach(() => {
  calls = [];
  beforeAnswer = null;
  spoil = null;
  state.flagOn = true;
  fake.setFault(null);
});

afterAll(async () => {
  unregister();
  await db?.destroy();
});

describe('saving a provider invoice', () => {
  it('records tax as not calculated, queues a calculation and posts the net amount', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);

    const saved = await amounts(invoiceId);
    expect(saved.header).toEqual([10000, 0, 10000]);
    expect(saved.ledger).toBe(10000);
    expect(saved.invoice.tax_source).toBe('internal');
    expect(await document(invoiceId)).toMatchObject({
      provider: 'fake', documentCode: invoiceId, status: 'pending', inputVersion: 1, taxAmount: null,
    });
    expect((await operations(invoiceId)).map((operation) => [operation.operation, operation.status]))
      .toEqual([['calculate', 'pending']]);
    expect(calls).toHaveLength(0);
  });

  it('leaves no document change and no queued operation when the save rolls back', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);
    await calculate(invoiceId);
    const before = await document(invoiceId);

    await expect(editInvoice(invoiceId, async (trx) => {
      await trx('invoice_charges').where({ tenant, invoice_id: invoiceId }).update({ net_amount: 1 });
      await new BillingEngine().recalculateInvoice(invoiceId, trx, tenant);
      throw new Error('abandon the save');
    })).rejects.toThrow('abandon the save');

    expect(await document(invoiceId)).toEqual(before);
    expect(await operations(invoiceId)).toHaveLength(1);
    expect((await amounts(invoiceId)).header).toEqual([10000, 1000, 11000]);
  });
});

describe('calculating and writing back', () => {
  it('moves the ledger only by the difference, after tax arrives and after each edit', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);
    const expectBalanced = async (header: number[]) => {
      const now = await amounts(invoiceId);
      expect(now.header).toEqual(header);
      expect(now.ledger).toBe(header[2]);
    };

    expect(await calculate(invoiceId)).toEqual({ status: 'calculated' });
    await expectBalanced([10000, 1000, 11000]);
    expect(await document(invoiceId)).toMatchObject({
      status: 'calculated', totalAmount: 10000, taxableAmount: 10000, taxAmount: 1000,
    });
    const [charge] = (await amounts(invoiceId)).charges;
    expect([Number(charge.tax_amount), Number(charge.tax_rate), Number(charge.total_price)]).toEqual([1000, 10, 11000]);
    expect(await lineResults(invoiceId)).toMatchObject([{ item_id: charge.item_id, tax_amount: '1000' }]);

    const postings = (await amounts(invoiceId)).postings;
    expect(await calculate(invoiceId)).toEqual({ status: 'current' });
    expect(calls).toHaveLength(1);
    expect((await amounts(invoiceId)).postings).toBe(postings);

    for (const amount of [25000, 4000]) {
      await reprice(invoiceId, amount);
      await expectBalanced([amount, 0, amount]);
      expect(await lineResults(invoiceId)).toHaveLength(0);
      await calculate(invoiceId);
      await expectBalanced([amount, amount / 10, amount + amount / 10]);
    }
  });

  it('drops the answer for a draft edited while it was being calculated', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);

    const first = await whileCalculating(invoiceId, () => reprice(invoiceId, 30000));

    expect(first).toEqual({ status: 'superseded' });
    expect((await amounts(invoiceId)).header).toEqual([30000, 0, 30000]);
    expect(await document(invoiceId)).toMatchObject({ status: 'pending', inputVersion: 2, lastError: null });
    expect(await calculate(invoiceId)).toEqual({ status: 'calculated' });
    expect((await amounts(invoiceId)).header).toEqual([30000, 3000, 33000]);
    expect((await amounts(invoiceId)).ledger).toBe(33000);
  });

  it.each([
    ['its tax source changes', (id: string) => db.transaction((trx) =>
      changeInvoiceTaxSourceInternal(trx, tenant, id, 'pending_external'))],
    ['it is cancelled', (id: string) => db('invoices').where({ tenant, invoice_id: id }).update({ status: 'cancelled' })],
    ['its provider changes', (id: string) => db('invoices').where({ tenant, invoice_id: id }).update({ tax_provider: 'other' })],
    ['it is deleted', async (id: string) => {
      await db('transactions').where({ tenant, invoice_id: id }).del();
      await db('invoice_charges').where({ tenant, invoice_id: id }).del();
      await db('invoices').where({ tenant, invoice_id: id }).del();
    }],
  ])('drops the answer when %s during the call', async (_label, change) => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);

    expect(await whileCalculating(invoiceId, async () => change(invoiceId))).toEqual({ status: 'superseded' });

    const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    if (invoice) expect(Number(invoice.tax)).toBe(0);
    expect(await lineResults(invoiceId)).toHaveLength(0);
  });

  it('refuses to run inside a transaction', async () => {
    await expect(db.transaction((trx) => calculateInvoiceTaxNow(trx, tenant, uuidv4())))
      .rejects.toThrow('not inside a transaction');
  });

  it('adds up through a bundle with a percentage discount', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await insertInvoiceRow(clientId, { tax_provider: 'fake' });
    const bundle = uuidv4();
    const single = uuidv4();
    const discount = uuidv4();
    const line = (itemId: string, net: number, extra: Record<string, unknown> = {}) => ({
      tenant, invoice_id: invoiceId, item_id: itemId, description: 'Line', quantity: 1,
      unit_price: net, net_amount: net, total_price: net, is_taxable: true, ...extra,
    });
    await db('invoice_charges').insert(line(bundle, 1000));
    await db('invoice_charges').insert(line(single, 999, { service_id: ratedService }));
    // Stored stale: the save must recompute it.
    await db('invoice_charges').insert(line(discount, -1, {
      is_discount: true, discount_type: 'percentage', discount_percentage: 15, is_taxable: false, is_manual: true,
    }));
    const details = [uuidv4(), uuidv4(), uuidv4()];
    for (const [index, detailId] of details.entries()) {
      await db('invoice_charge_details').insert({
        tenant, item_detail_id: detailId, item_id: bundle, service_id: ratedService,
        config_id: uuidv4(), quantity: 1, rate: 333,
      });
      await db('invoice_charge_fixed_details').insert({
        tenant, item_detail_id: detailId, allocated_amount: index === 0 ? 334 : 333, is_taxable: true,
      });
    }

    await db.transaction(async (trx) => {
      const client = await getClientDetails(trx, tenant, clientId);
      await calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
    });
    const stored = await db('invoice_charges').where({ tenant, item_id: discount }).first();
    expect(Number(stored.net_amount)).toBe(-300);
    expect(await calculate(invoiceId)).toEqual({ status: 'calculated' });

    const after = await amounts(invoiceId);
    const byItem = new Map(after.charges.map((charge) => [charge.item_id, charge]));
    const detailRows = await db('invoice_charge_fixed_details').where({ tenant }).whereIn('item_detail_id', details);
    const detailTax = detailRows.reduce((sum, row) => sum + Number(row.tax_amount), 0);
    expect(detailTax).toBe(Number(byItem.get(bundle)!.tax_amount));
    expect(Number(byItem.get(discount)!.tax_amount)).toBe(0);
    expect(after.lineTax.reduce((sum, tax) => sum + tax, 0)).toBe(after.header[1]);
    expect(after.header[0]).toBe(1699);
    expect(after.header[1]).toBeGreaterThan(0);
    const results = await lineResults(invoiceId);
    expect(results.filter((row) => row.item_id === bundle)).toHaveLength(3);
    expect(results.reduce((sum, row) => sum + Number(row.tax_amount), 0)).toBe(after.header[1]);
  });
});

describe('provider failures', () => {
  it.each([
    ['down', 'retryable'],
    ['lost_response', 'unknown_outcome'],
  ] as const)('keeps the draft pending when the provider is %s, then calculates', async (fault, kind) => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);
    fake.setFault(fault, { times: 1 });

    expect(await calculate(invoiceId)).toMatchObject({ status: 'failed', kind, reason: 'unavailable' });
    expect(await document(invoiceId)).toMatchObject({ status: 'pending', lastError: expect.any(String) });
    expect((await amounts(invoiceId)).header).toEqual([10000, 0, 10000]);
    expect(await gate(invoiceId)).toMatchObject({ canFinalize: false, code: 'tax_provider_not_current' });

    expect(await calculate(invoiceId)).toEqual({ status: 'calculated' });
    expect((await amounts(invoiceId)).header).toEqual([10000, 1000, 11000]);
    expect((await amounts(invoiceId)).ledger).toBe(11000);
  });

  it.each([
    ['a missing line', (answer: TaxProviderCalculation) => ({ ...answer, lines: answer.lines.slice(1) })],
    ['an unknown line', (answer: TaxProviderCalculation) => ({
      ...answer, lines: [{ ...answer.lines[0], lineId: uuidv4() }, ...answer.lines.slice(1)],
    })],
    ['a repeated line', (answer: TaxProviderCalculation) => ({ ...answer, lines: [answer.lines[0], answer.lines[0]] })],
    ['another currency', (answer: TaxProviderCalculation) => ({ ...answer, currencyCode: 'EUR' })],
    ['another document', (answer: TaxProviderCalculation) => ({ ...answer, documentCode: 'x' })],
    ['a fraction', (answer: TaxProviderCalculation) => ({ ...answer, taxAmount: answer.taxAmount + 0.5 })],
    ['a wrong total', (answer: TaxProviderCalculation) => ({ ...answer, taxAmount: answer.taxAmount + 1 })],
  ])('rejects an answer with %s and never writes it', async (_label, spoiler) => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [
      { service_id: ratedService, rate: 10000 }, { service_id: ratedService, rate: 500 },
    ]);
    spoil = spoiler;

    expect(await calculate(invoiceId)).toMatchObject({ status: 'failed', kind: 'needs_attention', reason: 'rejected' });
    expect(await document(invoiceId)).toMatchObject({ status: 'failed' });
    expect((await amounts(invoiceId)).header).toEqual([10500, 0, 10500]);
    expect(await lineResults(invoiceId)).toHaveLength(0);
  });

  it('does not use Alga rates when the build has no such provider', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }], { tax_provider: 'gone' });

    expect(await calculate(invoiceId)).toMatchObject({ status: 'failed', reason: 'provider_unavailable' });
    expect(await document(invoiceId)).toMatchObject({ status: 'failed' });
    expect((await amounts(invoiceId)).header).toEqual([10000, 0, 10000]);
  });
});

describe('the queued calculate operation', () => {
  it('is registered only on request, resolves when done or stale, and rejects on failure', async () => {
    expect(getTaxProviderOperationHandler('calculate')).toBeNull();
    const remove = registerTaxProviderCalculateHandler();
    try {
      const handler = getTaxProviderOperationHandler('calculate')!;
      const { clientId } = await insertClient();
      const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);
      const [operation] = await operations(invoiceId);
      const run = () => handler({ knex: db, tenant, operation });

      fake.setFault('down', { times: 1 });
      const failure = await run().then(() => null, (error) => error);
      expect(isTaxProviderError(failure) && failure.kind).toBe('retryable');

      await expect(run()).resolves.toBeUndefined();
      expect((await amounts(invoiceId)).header).toEqual([10000, 1000, 11000]);
      await expect(run()).resolves.toBeUndefined();
      expect(calls).toHaveLength(2);

      // Invoice gone: nothing left to do.
      await expect(handler({ knex: db, tenant, operation: { ...operation, invoiceId: uuidv4() } }))
        .resolves.toBeUndefined();
    } finally {
      remove();
    }
  });
});

describe('the finalize gate', () => {
  it('allows only a calculated document from the invoice’s own provider', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: ratedService, rate: 10000 }]);
    const refused = { canFinalize: false, code: 'tax_provider_not_current' };
    const set = (values: Record<string, unknown>) =>
      db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).update(values);

    expect(await gate(invoiceId)).toMatchObject(refused);
    await set({ status: 'failed', last_error: 'Bad address' });
    expect(await gate(invoiceId)).toMatchObject({ ...refused, error: expect.stringContaining('Bad address') });
    await set({ status: 'calculated', provider: 'other' });
    expect(await gate(invoiceId)).toMatchObject(refused);
    await set({ provider: 'fake' });
    expect(await gate(invoiceId)).toEqual({ canFinalize: true });
    await db('tax_provider_documents').where({ tenant, invoice_id: invoiceId }).del();
    expect(await gate(invoiceId)).toMatchObject(refused);
  });
});

describe('stamping the provider at creation', () => {
  beforeAll(async () => {
    await db('tenant_settings').insert({ tenant, default_tax_provider: 'fake' }).onConflict('tenant').merge();
  });

  async function acceptedQuote(clientId: string) {
    const quoteId = uuidv4();
    await db('quotes').insert({
      tenant, quote_id: quoteId, client_id: clientId, title: 'Quote', quote_number: `Q-${quoteId.slice(0, 8)}`,
      quote_date: '2026-03-01', valid_until: '2099-01-01', status: 'accepted', currency_code: 'USD',
      subtotal: 10000, discount_total: 0, tax: 800, total_amount: 10800,
    });
    const item = (serviceId: string, taxable: boolean, order: number) => ({
      tenant, quote_item_id: uuidv4(), quote_id: quoteId, service_id: serviceId, description: 'Item',
      quantity: 1, unit_price: 5000, total_price: 5000, net_amount: 5000, tax_amount: taxable ? 400 : 0,
      tax_rate: taxable ? 8 : 0, tax_region: 'US-NY', is_taxable: taxable, is_recurring: false,
      is_optional: false, is_selected: true, is_discount: false, display_order: order,
    });
    // The unrated line is saved non-taxable only because it has no rate.
    await db('quote_items').insert([item(ratedService, true, 1), item(unratedService, false, 2)]);
    return quoteId;
  }

  it.each([
    ['billing', convertQuoteToDraftInvoice],
    ['workflow', convertInWorkflow],
  ])('%s quote conversion keeps none of the quote tax and marks it pending', async (_path, convert) => {
    const { clientId } = await insertClient();
    const quoteId = await acceptedQuote(clientId);

    const { invoice } = await db.transaction((trx) => convert(trx, tenant, quoteId, userId));

    const saved = await amounts(invoice.invoice_id);
    expect(saved.invoice).toMatchObject({ tax_provider: 'fake', tax_source: 'internal' });
    expect(saved.header).toEqual([10000, 0, 10000]);
    expect(saved.charges.map((charge) => [charge.is_taxable, charge.tax_treatment, Number(charge.tax_amount)]))
      .toEqual([[true, 'taxable', 0], [true, 'taxable', 0]]);
    expect(await document(invoice.invoice_id)).toMatchObject({ status: 'pending' });
    expect(await operations(invoice.invoice_id)).toHaveLength(1);
  });

  it('keeps the quote tax and adds nothing when there is no provider', async () => {
    state.flagOn = false;
    const { clientId } = await insertClient();
    const quoteId = await acceptedQuote(clientId);

    const { invoice } = await db.transaction((trx) => convertQuoteToDraftInvoice(trx, tenant, quoteId, userId));

    const saved = await amounts(invoice.invoice_id);
    expect(saved.invoice.tax_provider).toBeNull();
    expect(saved.header).toEqual([10000, 400, 10400]);
    expect(await document(invoice.invoice_id)).toBeNull();
  });

  it('never stamps an invoice delegated to the accounting package', async () => {
    const { clientId, profileId } = await insertClient();
    await db('client_tax_settings').insert({
      tenant, client_id: clientId, billing_profile_id: profileId, is_reverse_charge_applicable: false,
      tax_provider_override: 'fake',
    });
    expect(await resolveTaxProviderStamp(db, tenant, clientId, 'pending_external')).toEqual({});
    expect(await resolveTaxProviderStamp(db, tenant, clientId, 'internal')).toEqual({ tax_provider: 'fake' });
  });
});

describe('captain’s gate', () => {
  const treatments = async (invoiceId: string) => (await amounts(invoiceId)).charges
    .map((charge) => [charge.service_id, charge.tax_treatment, charge.is_taxable]);

  it('saves non-taxable only when someone chose it', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [
      // The editor sends null for an unrated service without anyone choosing.
      { service_id: unratedService, rate: 3000, tax_rate_id: null },
      { service_id: ratedService, rate: 2000, tax_rate_id: null },
      { service_id: unratedService, rate: 1000 },
    ]);
    expect(await treatments(invoiceId)).toEqual([
      [unratedService, 'taxable', true],
      [ratedService, 'non_taxable', false],
      [unratedService, 'taxable', true],
    ]);

    await calculate(invoiceId);
    expect((await amounts(invoiceId)).lineTax).toEqual([300, 0, 100]);
  });

  it('saves a non-provider invoice exactly as before', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await saveInvoice(clientId, [{ service_id: unratedService, rate: 1000 }], {});
    expect(await treatments(invoiceId)).toEqual([[unratedService, 'non_taxable', false]]);
  });

  it('saves generated unrated lines as taxable even for an exempt client', async () => {
    const { clientId, profileId } = await insertClient({ is_tax_exempt: true });
    await db('client_billing_profiles').where({ tenant, billing_profile_id: profileId }).update({ is_tax_exempt: false });
    const invoiceId = await insertInvoiceRow(clientId, { tax_provider: 'fake' });
    await db.transaction(async (trx) => {
      const client = await getClientDetails(trx, tenant, clientId);
      await persistInvoiceCharges(trx, invoiceId, [{
        type: 'product', serviceId: unratedService, serviceName: 'Unrated', quantity: 1, rate: 1000, total: 1000,
        tax_amount: 0, tax_rate: 0, is_taxable: false, non_taxable_explicit: true,
        billing_profile_id: profileId,
      } as any], client, session, tenant, { requireRecurringServicePeriodLinkage: false });
      await calculateAndDistributeTax(trx, invoiceId, client, new TaxService(), tenant);
    });

    expect(await treatments(invoiceId)).toEqual([[unratedService, 'taxable', true]]);
    await calculate(invoiceId);
    // The profile says not exempt, and it wins over the client.
    expect((await amounts(invoiceId)).lineTax).toEqual([100]);
  });

  it('sends reverse charge and charges no tax, creating no settings rows', async () => {
    const { clientId, profileId } = await insertClient();
    const reverse = await insertProfile(clientId);
    const unset = await insertProfile(clientId);
    await db('client_tax_settings').insert({
      tenant, client_id: clientId, billing_profile_id: reverse, is_reverse_charge_applicable: true,
    });
    const invoiceId = await saveInvoice(clientId, [
      { service_id: ratedService, rate: 3000, billing_profile_id: reverse },
      { service_id: ratedService, rate: 2000, billing_profile_id: unset },
      { service_id: ratedService, rate: 1000, billing_profile_id: profileId },
    ]);
    const settings = () => db('client_tax_settings').where({ tenant, client_id: clientId });
    const rows = (await settings()).length;

    const input = await buildTaxableDocument(db, tenant, invoiceId);
    expect(input.lines.map((line) => [line.amount, line.isReverseCharge, line.isExempt]).sort())
      .toEqual([[1000, false, false], [2000, false, false], [3000, true, true]]);
    expect(input.exemption.isExempt).toBe(false);
    await calculate(invoiceId);
    expect((await amounts(invoiceId)).lineTax).toEqual([0, 200, 100]);
    expect(await settings()).toHaveLength(rows);

    // Unset profiles follow the default profile's row.
    await db('client_tax_settings').insert({
      tenant, client_id: clientId, billing_profile_id: profileId, is_reverse_charge_applicable: true,
    });
    const inherited = await buildTaxableDocument(db, tenant, invoiceId);
    expect(inherited.lines.every((line) => line.isReverseCharge && line.isExempt)).toBe(true);
  });

  it('sends each bundle component’s own tax region', async () => {
    const { clientId } = await insertClient();
    const invoiceId = await insertInvoiceRow(clientId, { tax_provider: 'fake' });
    const bundle = uuidv4();
    await db('invoice_charges').insert({
      tenant, invoice_id: invoiceId, item_id: bundle, description: 'Bundle', quantity: 1,
      unit_price: 200, net_amount: 200, total_price: 200, is_taxable: true, tax_region: 'US-NY',
    });
    const regions = ['US-CA', null];
    const ids = [uuidv4(), uuidv4()];
    for (const [index, detailId] of ids.entries()) {
      await db('invoice_charge_details').insert({
        tenant, item_detail_id: detailId, item_id: bundle, service_id: ratedService,
        config_id: uuidv4(), quantity: 1, rate: 100,
      });
      await db('invoice_charge_fixed_details').insert({
        tenant, item_detail_id: detailId, allocated_amount: 100, tax_region: regions[index],
      });
    }

    const input = await buildTaxableDocument(db, tenant, invoiceId);
    const byId = new Map(input.lines.map((line) => [line.lineId, line.taxRegion]));
    expect(ids.map((id) => byId.get(id))).toEqual(['US-CA', 'US-NY']);
  });

  it('follows an exempt billing profile through the write-back', async () => {
    const { clientId } = await insertClient();
    const exempt = await insertProfile(clientId, { is_tax_exempt: true });
    const invoiceId = await saveInvoice(clientId, [
      { service_id: ratedService, rate: 2000, billing_profile_id: exempt },
      { service_id: ratedService, rate: 1000 },
    ]);
    await calculate(invoiceId);
    expect((await amounts(invoiceId)).lineTax).toEqual([0, 100]);
    expect((await amounts(invoiceId)).header).toEqual([3000, 100, 3100]);
  });
});
