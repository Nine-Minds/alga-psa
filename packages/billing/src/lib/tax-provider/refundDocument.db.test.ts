import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Knex } from 'knex';
import { v4 as uuidv4 } from 'uuid';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../actions/_dbTestUtils';
import { getTaxProviderDocument } from '../../repositories/taxProviderDocumentRepository';
import {
  enqueueTaxProviderOperation,
  listTaxProviderOperationsForInvoice,
} from '../../repositories/taxProviderOperationRepository';
import { createFakeTaxProvider } from '../../test-utils/fakeTaxProvider';
import {
  buildTaxableRefundDocument,
  taxProviderRefundDocumentCode,
} from './buildTaxableRefundDocument';
import { runTaxProviderOperations } from './operationWorker';
import { queueTaxProviderRefund } from './queueRefund';
import { registerTaxProviderRefundHandler } from './registerRefundHandler';
import { registerTaxProvider } from './registry';

// Real Postgres. Set TEST_DB_PORT and a private TEST_DB_NAME (test_*).

let db: Knex;
const tenant = uuidv4();
const otherTenant = uuidv4();
const userId = uuidv4();
const serviceTypeId = uuidv4();
const clientId = uuidv4();
const exemptClientId = uuidv4();
const sellerClientId = uuidv4();
const mainLocationId = uuidv4();
const branchLocationId = uuidv4();
const defaultProfileId = uuidv4();
let ratedService: string;
let codedService: string;

const address = (line1: string, city: string, region: string, postalCode: string) => ({
  line1, line2: null, line3: null, city, region, postalCode, countryCode: 'US',
});
const MAIN = address('1 Main St', 'Albany', 'NY', '12207');
const BRANCH = address('2 Branch Ave', 'Fresno', 'CA', '93701');
const SELLER = address('9 Seller Rd', 'Austin', 'TX', '73301');

async function insertLocation(owner: string, locationId: string, at: typeof MAIN, flags: object) {
  await db('client_locations').insert({
    tenant,
    client_id: owner,
    location_id: locationId,
    address_line1: at.line1,
    city: at.city,
    state_province: at.region,
    postal_code: at.postalCode,
    country_code: 'US',
    country_name: 'United States',
    ...flags,
  });
}

async function insertService(name: string, extra: Record<string, unknown> = {}) {
  const serviceId = uuidv4();
  await db('service_catalog').insert({
    tenant,
    service_id: serviceId,
    service_name: name,
    billing_method: 'fixed',
    custom_service_type_id: serviceTypeId,
    ...extra,
  });
  return serviceId;
}

async function insertInvoice(extra: Record<string, unknown> = {}) {
  const invoiceId = uuidv4();
  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    client_id: clientId,
    billing_profile_id: defaultProfileId,
    invoice_number: `RFD-${uuidv4().slice(0, 8)}`,
    invoice_date: '2026-10-20',
    due_date: '2026-11-20',
    total_amount: -5000,
    subtotal: -5000,
    tax: 0,
    status: 'sent',
    currency_code: 'USD',
    tax_provider: 'fake-refund',
    tax_source: 'internal',
    ...extra,
  });
  return invoiceId;
}

async function insertCharge(invoiceId: string, netAmount: number, extra: Record<string, unknown> = {}) {
  const itemId = uuidv4();
  await db('invoice_charges').insert({
    tenant,
    invoice_id: invoiceId,
    item_id: itemId,
    description: 'Charge',
    quantity: 1,
    unit_price: netAmount,
    net_amount: netAmount,
    total_price: netAmount,
    is_taxable: true,
    ...extra,
  });
  return itemId;
}

async function insertFixedDetail(
  itemId: string,
  serviceId: string,
  amount: number,
  extra: { is_taxable?: boolean | null; tax_region?: string | null } = {},
) {
  const detailId = uuidv4();
  await db('invoice_charge_details').insert({
    tenant,
    item_detail_id: detailId,
    item_id: itemId,
    service_id: serviceId,
    config_id: uuidv4(),
    quantity: 2,
    rate: Math.round(amount / 2),
  });
  await db('invoice_charge_fixed_details').insert({
    tenant,
    item_detail_id: detailId,
    allocated_amount: amount,
    is_taxable: null,
    tax_region: null,
    ...extra,
  });
  return detailId;
}

/** Builds while asserting every executed SQL statement is read-only SELECT. */
async function buildReadOnly(
  invoiceId: string,
  options?: { originalInvoiceId?: string | null },
  forTenant = tenant,
) {
  const statements: string[] = [];
  const record = (query: { sql: string }) => statements.push(query.sql);
  db.on('query', record);
  try {
    return await buildTaxableRefundDocument(db, forTenant, invoiceId, options);
  } finally {
    db.removeListener('query', record);
    expect(statements.filter((sql) => !/^select\b/i.test(sql))).toEqual([]);
  }
}

async function seedAlgaPayAdjustmentLink(
  sourceInvoiceId: string,
  kind: 'credit_issuance' | 'consumed_adjustment' | 'leg_only',
  creditNoteInvoiceId: string,
) {
  const connectionId = uuidv4();
  await db('algapay_connections').insert({
    tenant, connection_id: connectionId, installation_ref: connectionId, tenant_ref: tenant,
  });
  const [payment] = await db('invoice_payments').insert({
    tenant, invoice_id: sourceInvoiceId, amount: 10000, payment_method: 'algapay', status: 'completed',
  }).returning('payment_id');
  const txRef = `tx-${connectionId}`;
  const allocRef = `alloc-${connectionId}`;
  await db('algapay_transaction_identities').insert({
    tenant,
    connection_id: connectionId,
    transaction_id: txRef,
    transaction_kind: 'payment',
    amount_minor: 10000,
    currency_code: 'USD',
    applied_at: db.fn.now(),
  });
  await db('algapay_allocation_identities').insert({
    tenant,
    connection_id: connectionId,
    allocation_id: allocRef,
    transaction_id: txRef,
    invoice_id: sourceInvoiceId,
    alga_payment_id: payment.payment_id,
    amount_minor: 10000,
    currency_code: 'USD',
    applied_at: db.fn.now(),
  });
  const [adjustment] = await db('algapay_adjustments').insert({
    tenant,
    connection_id: connectionId,
    source_invoice_id: sourceInvoiceId,
    source_payment_id: payment.payment_id,
    source_transaction_id: txRef,
    source_allocation_id: allocRef,
    client_id: clientId,
    billing_profile_id: defaultProfileId,
    currency_code: 'USD',
    mode: kind === 'consumed_adjustment' ? 'refund' : 'credit',
    reason: 'Credit',
    actor_user_id: userId,
    gross_minor: 10000,
    discounted_base_minor: 10000,
    discount_minor: 0,
    tax_minor: 0,
    credit_minor: kind === 'consumed_adjustment' ? 0 : 10000,
    cash_minor: kind === 'consumed_adjustment' ? 10000 : 0,
    quote_version: 'v1',
    submission_key: `sub-${connectionId}`,
    payload_fingerprint: 'fp',
  }).returning('adjustment_id');
  const [leg] = await db('algapay_adjustment_legs').insert({
    tenant,
    adjustment_id: adjustment.adjustment_id,
    connection_id: connectionId,
    billing_profile_id: defaultProfileId,
    kind: kind === 'consumed_adjustment' ? 'cash' : 'credit',
    reserved_minor: 10000,
  }).returning('leg_id');
  const [attempt] = await db('algapay_adjustment_attempts').insert({
    tenant,
    adjustment_id: adjustment.adjustment_id,
    connection_id: connectionId,
    leg_id: leg.leg_id,
    attempt_number: 1,
  }).returning('attempt_id');

  if (kind === 'leg_only') {
    await db('algapay_refund_credit_origins').insert({
      tenant, credit_origin_id: leg.leg_id, billing_profile_id: defaultProfileId,
    });
    await db('invoices').where({ tenant, invoice_id: creditNoteInvoiceId }).update({
      invoice_type: 'credit_note',
      finalized_at: '2026-10-20',
      refund_origin_leg_id: leg.leg_id,
    });
    return;
  }

  const [transaction] = await db('transactions').insert({
    tenant,
    client_id: clientId,
    billing_profile_id: defaultProfileId,
    invoice_id: kind === 'consumed_adjustment' ? sourceInvoiceId : creditNoteInvoiceId,
    amount: kind === 'consumed_adjustment' ? -10000 : 10000,
    type: kind === 'consumed_adjustment' ? 'price_adjustment' : 'credit_issuance_from_negative_invoice',
    status: 'completed',
    description: 'Link fixture',
  }).returning('transaction_id');

  let extraEffect: Record<string, unknown>;
  if (kind === 'credit_issuance') {
    const creditId = uuidv4();
    await db('credit_tracking').insert({
      tenant,
      credit_id: creditId,
      client_id: clientId,
      billing_profile_id: defaultProfileId,
      transaction_id: transaction.transaction_id,
      amount: 10000,
      remaining_amount: 10000,
      is_expired: false,
      currency_code: 'USD',
    });
    extraEffect = { credit_note_invoice_id: creditNoteInvoiceId, credit_tracking_id: creditId };
  } else {
    const [allocation] = await db('credit_allocations').insert({
      tenant,
      invoice_id: sourceInvoiceId,
      billing_profile_id: defaultProfileId,
      transaction_id: transaction.transaction_id,
      amount: 10000,
    }).returning('allocation_id');
    extraEffect = {
      credit_allocation_id: allocation.allocation_id,
      consumed_credit_note_invoice_id: creditNoteInvoiceId,
    };
  }

  await db('algapay_adjustment_effects').insert({
    tenant,
    adjustment_id: adjustment.adjustment_id,
    leg_id: leg.leg_id,
    attempt_id: attempt.attempt_id,
    effect_kind: kind,
    source_effect_key: leg.leg_id,
    transaction_id: transaction.transaction_id,
    ...extraEffect,
    amount_minor: 10000,
  });
}

const fake = createFakeTaxProvider({
  id: 'fake-refund',
  rateForDate: (date) => (date >= '2026-10-01' ? 10 : 6),
});
let unregisterProvider: () => void;
let unregisterRefundHandler: () => void;

beforeAll(async () => {
  wireLocalTestDbEnv();
  db = await createTestDbConnection();

  unregisterProvider = registerTaxProvider(fake.definition);
  unregisterRefundHandler = registerTaxProviderRefundHandler();

  for (const [id, label] of [[tenant, 'a'], [otherTenant, 'b']]) {
    await db('tenants').insert({
      tenant: id,
      client_name: `Refund doc ${label}`,
      email: `refund-doc-${label}-${id.slice(0, 8)}@example.invalid`,
      created_at: db.fn.now(),
      updated_at: db.fn.now(),
    });
  }
  await db('users').insert({
    tenant,
    user_id: userId,
    username: `rfd-${userId.slice(0, 8)}`,
    email: `rfd-${userId.slice(0, 8)}@example.invalid`,
    hashed_password: 'x',
    user_type: 'internal',
  });
  await db('service_types').insert({ tenant, id: serviceTypeId, name: 'Managed', order_number: 1 });
  ratedService = await insertService('Monitoring');
  codedService = await insertService('Cloud', { provider_tax_code: 'SW054000' });

  await db('clients').insert([
    { tenant, client_id: clientId, client_name: 'Acme' },
    {
      tenant,
      client_id: exemptClientId,
      client_name: 'Charity',
      is_tax_exempt: true,
      tax_exemption_certificate: 'CERT-EX',
    },
    { tenant, client_id: sellerClientId, client_name: 'The MSP' },
  ]);
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: defaultProfileId, client_id: clientId, name: 'Default', is_default: true,
  });
  await db('client_billing_profiles').insert({
    tenant, billing_profile_id: uuidv4(), client_id: exemptClientId, name: 'Default', is_default: true,
  });
  await insertLocation(clientId, mainLocationId, MAIN, { is_default: true, is_billing_address: true });
  await insertLocation(clientId, branchLocationId, BRANCH, {});
  await insertLocation(sellerClientId, uuidv4(), SELLER, { is_default: true, is_billing_address: true });
  await db('tenant_companies').insert({ tenant, client_id: sellerClientId, is_default: true });
}, 600_000);

beforeEach(async () => {
  fake.setFault(null);
  await db('tax_provider_operations').where({ tenant }).del();
});

afterAll(async () => {
  unregisterRefundHandler?.();
  unregisterProvider?.();
  await db?.destroy();
});

describe('buildTaxableRefundDocument', () => {
  it('generates a distinct refund code under 50 chars and converts manual credit lines to taxable positive return lines', async () => {
    const invoiceId = await insertInvoice({ invoice_date: '2026-10-20' });
    const itemId = await insertCharge(invoiceId, -5000, {
      service_id: codedService,
      location_id: branchLocationId,
      is_discount: true,
      is_manual: true,
      is_manual_credit: true,
      is_taxable: false,
      tax_treatment: 'non_taxable',
      discount_type: 'fixed',
      description: 'Manual credit',
    });

    const refundInput = await buildReadOnly(invoiceId);

    expect(taxProviderRefundDocumentCode(invoiceId)).toBe(`${invoiceId}:refund`);
    expect(refundInput.documentCode).toBe(`${invoiceId}:refund`);
    expect(refundInput.documentCode.length).toBeLessThanOrEqual(50);
    expect(refundInput).toMatchObject({
      currencyCode: 'USD',
      documentDate: '2026-10-20',
      taxDate: '2026-10-20',
      taxDateSource: 'credit_note',
      originalDocumentCode: null,
      exemption: { isExempt: false, certificateNumber: null, usageCode: null },
      sellerAddress: SELLER,
      customerAddress: MAIN,
    });
    expect(refundInput.lines).toEqual([
      expect.objectContaining({
        lineId: itemId,
        itemId,
        amount: 5000,
        quantity: 1,
        taxCode: 'SW054000',
        isExempt: false,
        isReverseCharge: false,
        description: 'Manual credit',
        address: BRANCH,
      }),
    ]);
  });

  it('honors customer exemption and reverse charge on manual credit lines', async () => {
    const exemptInvoice = await insertInvoice({ client_id: exemptClientId, billing_profile_id: null });
    const exemptLine = await insertCharge(exemptInvoice, -4000, {
      is_discount: true, is_manual: true, is_manual_credit: true, is_taxable: false, discount_type: 'fixed',
    });
    const exemptDoc = await buildReadOnly(exemptInvoice);
    expect(exemptDoc.exemption).toEqual({ isExempt: true, certificateNumber: 'CERT-EX', usageCode: null });
    expect(exemptDoc.lines.find((l) => l.lineId === exemptLine)).toMatchObject({ amount: 4000, isExempt: true });

    const rcProfile = uuidv4();
    await db('client_billing_profiles').insert({
      tenant, billing_profile_id: rcProfile, client_id: clientId, name: 'EU RC', is_default: false,
    });
    await db('client_tax_settings').insert({
      tenant, client_id: clientId, billing_profile_id: rcProfile, is_reverse_charge_applicable: true,
    });
    const rcInvoice = await insertInvoice({ billing_profile_id: rcProfile });
    const rcLine = await insertCharge(rcInvoice, -3000, {
      is_discount: true, is_manual: true, is_manual_credit: true, is_taxable: false, discount_type: 'fixed',
    });
    const rcDoc = await buildReadOnly(rcInvoice);
    expect(rcDoc.lines.find((l) => l.lineId === rcLine)).toMatchObject({
      amount: 3000, isExempt: true, isReverseCharge: true,
    });
  });

  it('handles non-discount negative lines, explicit non-taxable flags, and negative fixed-plan bundles', async () => {
    const invoiceId = await insertInvoice();
    const taxableLine = await insertCharge(invoiceId, -6000, {
      service_id: codedService, is_taxable: true, tax_treatment: 'taxable',
    });
    const nonTaxableFlag = await insertCharge(invoiceId, -2000, {
      service_id: ratedService, is_taxable: false,
    });
    const nonTaxableTreatment = await insertCharge(invoiceId, -1500, {
      service_id: ratedService, is_taxable: true, tax_treatment: 'non_taxable',
    });
    const bundle = await insertCharge(invoiceId, -5000, {
      description: 'Bundle', location_id: branchLocationId, is_taxable: true,
    });
    const compTaxable = await insertFixedDetail(bundle, codedService, -3000, { is_taxable: true });
    const compExempt = await insertFixedDetail(bundle, ratedService, -2000, { is_taxable: false });

    const refundInput = await buildReadOnly(invoiceId);
    const byId = new Map(refundInput.lines.map((line) => [line.lineId, line]));

    expect(refundInput.lines.reduce((sum, line) => sum + line.amount, 0)).toBe(14500);
    expect(byId.get(taxableLine)).toMatchObject({ amount: 6000, isExempt: false, taxCode: 'SW054000' });
    expect(byId.get(nonTaxableFlag)).toMatchObject({ amount: 2000, isExempt: true });
    expect(byId.get(nonTaxableTreatment)).toMatchObject({ amount: 1500, isExempt: true });
    expect(byId.get(compTaxable)).toMatchObject({
      itemId: bundle, amount: 3000, isExempt: false, description: 'Cloud', address: BRANCH,
    });
    expect(byId.get(compExempt)).toMatchObject({
      itemId: bundle, amount: 2000, isExempt: true, description: 'Monitoring', address: BRANCH,
    });
    expect(byId.has(bundle)).toBe(false);
  });

  it('converts mixed positive + negative lines and standalone fixed discounts to positive lines summing to -subtotal', async () => {
    // Mixed positive + manual credit: +3000 and -8000 -> credited subtotal 5000.
    const mixedCreditId = await insertInvoice({ total_amount: -5000, subtotal: -5000 });
    await insertCharge(mixedCreditId, 3000, { service_id: ratedService });
    const creditItem = await insertCharge(mixedCreditId, -8000, {
      service_id: codedService, is_discount: true, is_manual: true, is_manual_credit: true,
      is_taxable: false, discount_type: 'fixed',
    });
    const mixedCreditDoc = await buildReadOnly(mixedCreditId);
    expect(mixedCreditDoc.lines).toEqual([
      expect.objectContaining({ lineId: creditItem, amount: 5000, isExempt: false }),
    ]);

    // Mixed positive + two non-discount negative lines: +2000, -6000, -4000 -> credited subtotal 8000.
    const mixedNonDiscountId = await insertInvoice({ total_amount: -8000, subtotal: -8000 });
    await insertCharge(mixedNonDiscountId, 2000, { service_id: ratedService });
    const negA = await insertCharge(mixedNonDiscountId, -6000, { service_id: codedService, location_id: mainLocationId });
    const negB = await insertCharge(mixedNonDiscountId, -4000, { service_id: ratedService, location_id: branchLocationId });
    const mixedNonDiscountDoc = await buildReadOnly(mixedNonDiscountId);
    expect(mixedNonDiscountDoc.lines.every((line) => line.amount > 0)).toBe(true);
    expect(mixedNonDiscountDoc.lines.reduce((sum, line) => sum + line.amount, 0)).toBe(8000);
    expect(Object.fromEntries(mixedNonDiscountDoc.lines.map((line) => [line.lineId, line.amount]))).toEqual({
      [negA]: 4800,
      [negB]: 3200,
    });

    // Standalone fixed discount with no positive lines.
    const standaloneDiscountId = await insertInvoice({ total_amount: -2500, subtotal: -2500 });
    const discItem = await insertCharge(standaloneDiscountId, -2500, {
      service_id: codedService, is_discount: true, is_manual: true, is_manual_credit: false,
      is_taxable: false, discount_type: 'fixed',
    });
    const standaloneDoc = await buildReadOnly(standaloneDiscountId);
    expect(standaloneDoc.lines).toEqual([
      expect.objectContaining({ lineId: discItem, amount: 2500, isExempt: false }),
    ]);
  });

  it('resolves original invoice date and document code across explicit, effects, and refund_origin_leg_id links', async () => {
    const origA = await insertInvoice({ invoice_date: '2026-06-15', total_amount: 10000, subtotal: 10000 });
    await db('tax_provider_documents').insert({
      tenant, invoice_id: origA, provider: 'fake-refund', document_code: 'CUSTOM-ORIG-CODE', status: 'committed',
    });
    const origB = await insertInvoice({ invoice_date: '2026-05-10', total_amount: 10000, subtotal: 10000 });

    // 1. Explicit originalInvoiceId takes precedence and uses original's tax_provider_documents.document_code.
    const explicitNote = await insertInvoice({ invoice_date: '2026-10-20' });
    await insertCharge(explicitNote, -5000);
    await seedAlgaPayAdjustmentLink(origB, 'credit_issuance', explicitNote);
    const explicitDoc = await buildReadOnly(explicitNote, { originalInvoiceId: origA });
    expect(explicitDoc).toMatchObject({
      documentCode: `${explicitNote}:refund`,
      documentDate: '2026-10-20',
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'CUSTOM-ORIG-CODE',
    });

    // 2a. algapay_adjustment_effects.credit_note_invoice_id link (falls back to origB id when no document row).
    const effectIssuedDoc = await buildReadOnly(explicitNote);
    expect(effectIssuedDoc).toMatchObject({
      taxDate: '2026-05-10',
      taxDateSource: 'original_invoice',
      originalDocumentCode: origB,
    });

    // 2b. algapay_adjustment_effects.consumed_credit_note_invoice_id link.
    const consumedNote = await insertInvoice({ invoice_date: '2026-10-22' });
    await insertCharge(consumedNote, -5000);
    await seedAlgaPayAdjustmentLink(origA, 'consumed_adjustment', consumedNote);
    const consumedDoc = await buildReadOnly(consumedNote);
    expect(consumedDoc).toMatchObject({
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: 'CUSTOM-ORIG-CODE',
    });

    // 3. invoices.refund_origin_leg_id -> algapay_adjustment_legs -> algapay_adjustments.source_invoice_id.
    const legNote = await insertInvoice({ invoice_date: '2026-10-25' });
    await insertCharge(legNote, -5000);
    await seedAlgaPayAdjustmentLink(origB, 'leg_only', legNote);
    const legDoc = await buildReadOnly(legNote);
    expect(legDoc).toMatchObject({
      taxDate: '2026-05-10',
      taxDateSource: 'original_invoice',
      originalDocumentCode: origB,
    });

    // Missing or cross-tenant explicit originalInvoiceId fails fast.
    await expect(buildReadOnly(explicitNote, { originalInvoiceId: uuidv4() }))
      .rejects.toThrow(/Original invoice .* not found/);
    await expect(buildReadOnly(explicitNote, undefined, otherTenant))
      .rejects.toThrow(/not found/);
  });
});

describe('refund operation handler edge cases', () => {
  it('stops needs_attention on malformed payload without looping', async () => {
    const invoiceId = await insertInvoice();
    await db.transaction((trx) => enqueueTaxProviderOperation(trx, tenant, {
      invoiceId,
      provider: 'fake-refund',
      documentCode: `${invoiceId}:refund`,
      operation: 'refund',
      payload: { broken: true },
    }));

    expect(await runTaxProviderOperations(db, tenant)).toMatchObject({ claimed: 1, needsAttention: 1 });
    expect(await listTaxProviderOperationsForInvoice(db, tenant, invoiceId)).toMatchObject([
      { status: 'needs_attention', lastError: expect.stringMatching(/payload is invalid/i) },
    ]);
  });

  it('writes tax_provider_line_results and leaves finalized invoice totals untouched', async () => {
    const origId = await insertInvoice({ invoice_date: '2026-06-15', total_amount: 10000, subtotal: 10000 });
    const noteId = await insertInvoice({ invoice_date: '2026-10-20', total_amount: -5000, subtotal: -5000, tax: 0 });
    const itemId = await insertCharge(noteId, -5000, { service_id: codedService });

    await db.transaction((trx) => queueTaxProviderRefund(trx, tenant, noteId, { originalInvoiceId: origId }));
    expect(await runTaxProviderOperations(db, tenant)).toMatchObject({ claimed: 1, succeeded: 1 });

    // Taxed at June's 6% (-300), NOT October's 10% (-500).
    const doc = await getTaxProviderDocument(db, tenant, noteId);
    expect(doc).toMatchObject({
      status: 'committed',
      documentCode: `${noteId}:refund`,
      totalAmount: -5000,
      taxableAmount: -5000,
      taxAmount: -300,
      taxDate: '2026-06-15',
      taxDateSource: 'original_invoice',
      originalDocumentCode: origId,
    });
    const lineResults = await db('tax_provider_line_results').where({ tenant, invoice_id: noteId });
    expect(lineResults).toEqual([
      expect.objectContaining({
        item_id: itemId,
        taxable_amount: '-5000',
        tax_amount: '-300',
      }),
    ]);
    // Finalized invoice header stays untouched by the async worker.
    const invoice = await db('invoices').where({ tenant, invoice_id: noteId }).first();
    expect([Number(invoice.subtotal), Number(invoice.tax), Number(invoice.total_amount)]).toEqual([-5000, 0, -5000]);
  });

  it('skips line_results cleanly when charges or document are deleted before drain', async () => {
    const noteId = await insertInvoice({ invoice_date: '2026-10-20', total_amount: -5000, subtotal: -5000 });
    await insertCharge(noteId, -5000, { service_id: codedService });
    await db.transaction((trx) => queueTaxProviderRefund(trx, tenant, noteId));

    // Delete the invoice (cascades tax_provider_documents + invoice_charges), queue survives.
    await db('invoice_charges').where({ tenant, invoice_id: noteId }).del();
    await db('invoices').where({ tenant, invoice_id: noteId }).del();

    expect(await runTaxProviderOperations(db, tenant)).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(fake.documents(tenant).get(`${noteId}:refund`)).toMatchObject({
      kind: 'refund',
      status: 'committed',
      calculation: expect.objectContaining({ totalAmount: -5000, taxAmount: -500 }),
    });
  });
});
