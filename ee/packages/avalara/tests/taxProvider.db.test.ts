/**
 * From saved invoice rows, through `buildTaxableDocument`, to Avalara (the
 * emulator). Real Postgres: set TEST_DB_PORT and a private TEST_DB_NAME
 * (test_*), and run from server/ with vitest.workspace-db.config.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../../packages/billing/src/actions/_dbTestUtils';
import { buildTaxableDocument } from '../../../../packages/billing/src/lib/tax-provider/buildTaxableDocument';
import { runTaxProviderOperations } from '../../../../packages/billing/src/lib/tax-provider/operationWorker';
import { queueTaxProviderRefund } from '../../../../packages/billing/src/lib/tax-provider/queueRefund';
import { registerTaxProviderRefundHandler } from '../../../../packages/billing/src/lib/tax-provider/registerRefundHandler';
import { registerTaxProvider } from '../../../../packages/billing/src/lib/tax-provider/registry';
import { getTaxProviderDocument } from '../../../../packages/billing/src/repositories/taxProviderDocumentRepository';
import { listTaxProviderOperationsForInvoice } from '../../../../packages/billing/src/repositories/taxProviderOperationRepository';
import { startHarness, type Harness } from './taxProviderHarness';

let db: Knex;
let h: Harness;
const tenant = uuidv4();
const clientId = uuidv4();
const sellerClientId = uuidv4();
const dcLocationId = uuidv4();
const waLocationId = uuidv4();
const serviceTypeId = uuidv4();

async function insert<T extends object>(table: string, row: T) {
  await db(table).insert({ tenant, ...row });
}

async function insertLocation(owner: string, locationId: string, region: string, flags: object = {}) {
  await insert('client_locations', {
    client_id: owner, location_id: locationId, address_line1: `1 ${region} St`, city: 'Town', state_province: region,
    postal_code: '20004', country_code: 'US', country_name: 'United States', ...flags,
  });
}

beforeAll(async () => {
  wireLocalTestDbEnv();
  // First: the secret store fixes its directory on first use, and the database
  // connection reads secrets (falling back to the environment wired above).
  h = await startHarness();
  h.reset();
  db = await createTestDbConnection();
  await db('tenants').insert({
    tenant, client_name: 'Avalara seam', email: `avalara-${tenant.slice(0, 8)}@example.invalid`,
    created_at: db.fn.now(), updated_at: db.fn.now(),
  });
  await insert('clients', { client_id: clientId, client_name: 'Acme' });
  await insert('clients', { client_id: sellerClientId, client_name: 'The MSP' });
  await insertLocation(clientId, dcLocationId, 'DC', { is_default: true, is_billing_address: true });
  await insertLocation(clientId, waLocationId, 'WA');
  await insertLocation(sellerClientId, uuidv4(), 'WA', { is_default: true, is_billing_address: true });
  await insert('tenant_companies', { client_id: sellerClientId, is_default: true });
  await insert('service_types', { id: serviceTypeId, name: 'Managed', order_number: 1 });
}, 600_000);

beforeEach(() => {
  h.reset();
});

afterAll(async () => {
  await h?.stop();
  await db?.destroy();
});

describe('a saved invoice through Avalara', () => {
  it('taxes a fixed-plan bundle, percentage discount, credit and two locations line by line', async () => {
    const service = async (name: string) => {
      const serviceId = uuidv4();
      await insert('service_catalog', {
        service_id: serviceId, service_name: name, billing_method: 'fixed', custom_service_type_id: serviceTypeId,
        provider_tax_code: 'P0000000',
      });
      return serviceId;
    };
    const invoiceId = uuidv4();
    await insert('invoices', {
      invoice_id: invoiceId, client_id: clientId, invoice_number: 'AV-1', invoice_date: '2026-03-01',
      due_date: '2026-03-31', total_amount: 0, status: 'draft',
    });
    const charge = async (netAmount: number, extra: object = {}) => {
      const itemId = uuidv4();
      await insert('invoice_charges', {
        invoice_id: invoiceId, item_id: itemId, description: 'Charge', quantity: 1, unit_price: netAmount,
        net_amount: netAmount, total_price: netAmount, is_taxable: true, ...extra,
      });
      return itemId;
    };
    const bundle = await charge(90000, { description: 'Bundle', location_id: dcLocationId });
    const detail = async (name: string, amount: number, isTaxable: boolean | null = null) => {
      const detailId = uuidv4();
      const serviceId = await service(name);
      await insert('invoice_charge_details', {
        item_detail_id: detailId, item_id: bundle, service_id: serviceId, config_id: uuidv4(), quantity: 2, rate: amount / 2,
      });
      // A service with a tax code but no Alga rate: only an explicit flag on a rated service exempts.
      if (isTaxable === false) {
        const rateId = uuidv4();
        await insert('tax_regions', { region_code: 'US-DC', region_name: 'US-DC' });
        await insert('tax_rates', { tax_rate_id: rateId, region_code: 'US-DC', tax_percentage: 6, start_date: '2020-01-01' });
        await db('service_catalog').where({ tenant, service_id: serviceId }).update({ tax_rate_id: rateId });
      }
      await insert('invoice_charge_fixed_details', {
        item_detail_id: detailId, allocated_amount: amount, is_taxable: isTaxable, tax_region: null,
      });
      return detailId;
    };
    const monitoring = await detail('Monitoring', 40000);
    const training = await detail('Training', 30000, false);
    const backup = await detail('Backup', 20000);
    const usage = await charge(10001, { service_id: await service('Usage'), location_id: waLocationId });
    await charge(-5000, { is_discount: true, discount_type: 'fixed', is_taxable: false, is_manual: true });
    const credit = await charge(-2000, { is_manual: true });
    await charge(-1, { is_discount: true, discount_type: 'percentage', discount_percentage: 10, is_taxable: false, is_manual: true });

    const input = await buildTaxableDocument(db, tenant, invoiceId);
    const provider = await h.connect(tenant);
    const result = await provider.calculate(input);

    // DC 6%; WA 6.5% + 0.5% + 2%, each rounded on its own.
    expect(Object.fromEntries(result.lines.map((line) => [line.lineId, [line.taxableAmount, line.taxAmount]]))).toEqual({
      [monitoring]: [34080, 2045],
      [training]: [0, 0],
      [backup]: [17040, 1022],
      [usage]: [8521, 767],
      [credit]: [0, 0],
    });
    expect(result.taxAmount).toBe(3834);
    expect(result.lines.reduce((sum, line) => sum + line.taxAmount, 0)).toBe(result.taxAmount);
    expect(h.sandbox.transactions[0].totalTax).toBe(38.34);
    expect(result.totalAmount).toBe(input.lines.reduce((sum, line) => sum + line.amount, 0));

    await provider.commit({ documentCode: invoiceId });
    expect(h.sandbox.transactions.map((doc) => [doc.code, doc.status])).toEqual([[invoiceId, 'Committed']]);
  });
});

describe('credit note refunds through Avalara (PRD §6 test 9)', () => {
  let unregisterProvider: () => void;
  let unregisterRefundHandler: () => void;
  let serviceId: string;
  const userId = uuidv4();
  const profileId = uuidv4();

  beforeAll(async () => {
    unregisterProvider = registerTaxProvider(h.definition);
    unregisterRefundHandler = registerTaxProviderRefundHandler();
    await insert('users', {
      user_id: userId,
      username: `av-${userId.slice(0, 8)}`,
      email: `av-${userId.slice(0, 8)}@example.invalid`,
      hashed_password: 'x',
      user_type: 'internal',
    });
    await insert('client_billing_profiles', {
      billing_profile_id: profileId,
      client_id: clientId,
      name: 'Default',
      is_default: true,
    });
    serviceId = uuidv4();
    await insert('service_catalog', {
      service_id: serviceId,
      service_name: 'Managed DC Service',
      billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      provider_tax_code: 'P0000000',
    });
  });

  beforeEach(async () => {
    // DC is 6% in June, then increases to 10% on 2026-10-01.
    h.sandbox.setRate({
      region: 'DC',
      effectiveDate: '2026-10-01',
      jurisdictions: [{ jurisType: 'State', jurisCode: '11', jurisName: 'DISTRICT OF COLUMBIA', rate: 0.1 }],
    });
    await h.connect(tenant);
    await db('tax_provider_operations').where({ tenant }).del();
  });

  afterAll(() => {
    unregisterRefundHandler?.();
    unregisterProvider?.();
  });

  const makeDue = () =>
    db('tax_provider_operations').where({ tenant, status: 'pending' }).update({ next_attempt_at: db.fn.now() });

  it('refunds a linked credit note at the original invoice tax date (6%, not October 10%) and records provenance', async () => {
    const origId = uuidv4();
    await insert('invoices', {
      invoice_id: origId, client_id: clientId, billing_profile_id: profileId, invoice_number: 'AV-ORIG-1',
      invoice_date: '2026-06-15', due_date: '2026-07-15', total_amount: 10000, subtotal: 10000,
      status: 'sent', finalized_at: '2026-06-15', currency_code: 'USD', tax_provider: 'avalara', tax_source: 'internal',
    });
    await insert('invoice_charges', {
      invoice_id: origId, service_id: serviceId, description: 'June Service', quantity: 1,
      unit_price: 10000, net_amount: 10000, total_price: 10000, is_taxable: true, location_id: dcLocationId,
    });
    const provider = await h.connect(tenant);
    const saleCalc = await provider.calculate(await buildTaxableDocument(db, tenant, origId));
    expect(saleCalc.taxAmount).toBe(600);
    await provider.commit({ documentCode: origId });
    await insert('tax_provider_documents', {
      invoice_id: origId, provider: 'avalara', document_code: origId, status: 'committed',
      total_amount: 10000, taxable_amount: 10000, tax_amount: 600,
    });

    const creditNoteId = uuidv4();
    const creditItemId = uuidv4();
    await insert('invoices', {
      invoice_id: creditNoteId, client_id: clientId, billing_profile_id: profileId, invoice_number: 'CM-AV-1',
      invoice_type: 'credit_note', invoice_date: '2026-10-20', due_date: '2026-10-20',
      total_amount: -10000, subtotal: -10000, status: 'sent', finalized_at: '2026-10-20',
      currency_code: 'USD', tax_provider: 'avalara', tax_source: 'internal',
    });
    await insert('invoice_charges', {
      invoice_id: creditNoteId, item_id: creditItemId, service_id: serviceId, description: 'June Service Credit',
      quantity: 1, unit_price: -10000, net_amount: -10000, total_price: -10000,
      is_manual: true, is_discount: true, is_manual_credit: true, is_taxable: false,
      tax_treatment: 'non_taxable', discount_type: 'fixed', location_id: dcLocationId,
    });

    await db.transaction((trx) => queueTaxProviderRefund(trx, tenant, creditNoteId, { originalInvoiceId: origId }));
    expect(await runTaxProviderOperations(db, tenant)).toMatchObject({ claimed: 1, succeeded: 1 });

    const refundCode = `${creditNoteId}:refund`;
    expect(refundCode).not.toBe(origId);
    const returnTx = h.sandbox.transactions.find((tx) => tx.code === refundCode);
    expect(returnTx).toMatchObject({
      type: 'ReturnInvoice',
      status: 'Committed',
      date: '2026-10-20',
      taxDate: '2026-06-15',
      referenceCode: origId,
      taxOverrideType: 'TaxDate',
      totalAmount: -100,
      totalTaxable: -100,
      totalTax: -6,
    });
    const doc = await getTaxProviderDocument(db, tenant, creditNoteId);
    expect(doc).toMatchObject({
      status: 'committed',
      documentCode: refundCode,
      totalAmount: -10000,
      taxableAmount: -10000,
      taxAmount: -600,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: origId,
    });
    expect(doc?.committedAt).toBeInstanceOf(Date);
    expect(await db('tax_provider_line_results').where({ tenant, invoice_id: creditNoteId })).toEqual([
      expect.objectContaining({
        item_id: creditItemId,
        taxable_amount: '-10000',
        tax_amount: '-600',
      }),
    ]);
  });

  it('refunds an unlinked credit note at its own October rate (10%) without colliding with its earlier draft SalesInvoice', async () => {
    const creditNoteId = uuidv4();
    await insert('invoices', {
      invoice_id: creditNoteId, client_id: clientId, billing_profile_id: profileId, invoice_number: 'CM-AV-UNLINKED',
      invoice_type: 'credit_note', invoice_date: '2026-10-20', due_date: '2026-10-20',
      total_amount: -10000, subtotal: -10000, status: 'sent', finalized_at: '2026-10-20',
      currency_code: 'USD', tax_provider: 'avalara', tax_source: 'internal',
    });
    await insert('invoice_charges', {
      invoice_id: creditNoteId, service_id: serviceId, description: 'Standalone credit',
      quantity: 1, unit_price: -10000, net_amount: -10000, total_price: -10000,
      is_manual: true, is_discount: true, is_manual_credit: true, is_taxable: false,
      tax_treatment: 'non_taxable', discount_type: 'fixed', location_id: dcLocationId,
    });
    // Simulate the prior draft calculate under documentCode = creditNoteId.
    const provider = await h.connect(tenant);
    await provider.calculate(await buildTaxableDocument(db, tenant, creditNoteId));
    await insert('tax_provider_documents', {
      invoice_id: creditNoteId, provider: 'avalara', document_code: creditNoteId, status: 'calculated',
      input_version: 2, total_amount: 0, taxable_amount: 0, tax_amount: 0,
    });

    await db.transaction((trx) => queueTaxProviderRefund(trx, tenant, creditNoteId));
    expect(await runTaxProviderOperations(db, tenant)).toMatchObject({ claimed: 1, succeeded: 1 });

    const refundCode = `${creditNoteId}:refund`;
    expect(h.sandbox.transactions.map((tx) => [tx.type, tx.code, tx.status])).toEqual([
      ['SalesInvoice', creditNoteId, 'Saved'],
      ['ReturnInvoice', refundCode, 'Committed'],
    ]);
    expect(h.sandbox.transactions[1]).toMatchObject({
      date: '2026-10-20',
      taxDate: '2026-10-20',
      referenceCode: '',
      totalAmount: -100,
      totalTax: -10,
    });
    expect(await getTaxProviderDocument(db, tenant, creditNoteId)).toMatchObject({
      status: 'committed',
      inputVersion: 2,
      documentCode: refundCode,
      totalAmount: -10000,
      taxableAmount: -10000,
      taxAmount: -1000,
      taxDate: '2026-10-20',
      taxDateSource: 'credit_note',
      originalDocumentCode: null,
    });
  });

  it.each([
    ['down', { status: 503, code: 'ServiceUnavailable', message: 'Avalara down', loseResponse: false }],
    ['lost_response', { status: 503, code: 'LostResponse', message: 'Dropped', loseResponse: true }],
  ] as const)('recovers from %s on Avalara refund and ends with one committed ReturnInvoice', async (_label, fault) => {
    const creditNoteId = uuidv4();
    await insert('invoices', {
      invoice_id: creditNoteId, client_id: clientId, billing_profile_id: profileId, invoice_number: `CM-${creditNoteId.slice(0, 6)}`,
      invoice_type: 'credit_note', invoice_date: '2026-10-20', due_date: '2026-10-20',
      total_amount: -5000, subtotal: -5000, status: 'sent', finalized_at: '2026-10-20',
      currency_code: 'USD', tax_provider: 'avalara', tax_source: 'internal',
    });
    await insert('invoice_charges', {
      invoice_id: creditNoteId, service_id: serviceId, description: 'Credit',
      quantity: 1, unit_price: -5000, net_amount: -5000, total_price: -5000,
      is_manual: true, is_discount: true, is_manual_credit: true, is_taxable: false,
      tax_treatment: 'non_taxable', discount_type: 'fixed', location_id: dcLocationId,
    });

    await db.transaction((trx) => queueTaxProviderRefund(trx, tenant, creditNoteId));
    h.sandbox.armFault({ operation: 'POST /transactions/createoradjust', remaining: 1, ...fault });

    expect(await runTaxProviderOperations(db, tenant)).toMatchObject({ claimed: 1, retrying: 1 });
    expect((await listTaxProviderOperationsForInvoice(db, tenant, creditNoteId))[0].status).toBe('pending');

    await makeDue();
    expect(await runTaxProviderOperations(db, tenant)).toMatchObject({ claimed: 1, succeeded: 1 });

    const refundCode = `${creditNoteId}:refund`;
    expect(h.sandbox.transactions.filter((tx) => tx.code === refundCode)).toHaveLength(1);
    expect(h.sandbox.transactions.find((tx) => tx.code === refundCode)).toMatchObject({
      type: 'ReturnInvoice', status: 'Committed', totalAmount: -50, totalTax: -5,
    });
    expect(await getTaxProviderDocument(db, tenant, creditNoteId)).toMatchObject({
      status: 'committed', documentCode: refundCode, totalAmount: -5000, taxAmount: -500,
    });
  });
});
