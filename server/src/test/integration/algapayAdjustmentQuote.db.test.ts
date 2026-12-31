import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { algapayAdjustmentTables, tenantDb } from '@alga-psa/db';
import {
  quoteAlgaPayAdjustment, readAlgaPayLegacyRefundCapacity, type AdjustmentQuoteRequest, type AdjustmentQuoteResult, type AdjustmentQuoteSourceIds,
} from '@alga-psa/billing/services/algapay/adjustmentQuote';
import {
  buildAlgaPayPublishIdempotencyKey, deriveAlgaPayCustomerRef, deriveAlgaPayInvoiceExternalRef,
} from '@alga-psa/billing/services/algapay/publishPolicy';
import {
  ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH, type PaymentRequestPublishCommandPayload,
} from '@alga-psa/billing/services/algapay/publishHandlers';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const date = new Date('2026-12-20T12:00:00Z');
const currency = 'USD';
type FixtureSettlement = AdjustmentQuoteSourceIds & { transactionId: string; remotePaymentId: string; refundId: string };

function uuidWithLetter() {
  let id = randomUUID();
  while (!/[a-f]/.test(id)) id = randomUUID();
  return id;
}

function success(result: AdjustmentQuoteResult) {
  expect(result.kind, JSON.stringify(result)).toBe('quoted');
  if (result.kind !== 'quoted') throw new Error('Expected a quote');
  return result.quote;
}

describeDb('AlgaPay adjustment quote (T006)', () => {
  let conn: Knex;
  let trx: Knex.Transaction;

  beforeAll(async () => {
    conn = await createTestDbConnection({ runSeeds: false, recreate: false });
  });
  beforeEach(async () => { trx = await conn.transaction(); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await trx?.rollback();
  });
  afterAll(async () => { await conn?.destroy(); });

  async function fixture(
    paid: number | 'snapshot' | 'draft snapshot' = 50000, taxed = false, connectionId = uuidWithLetter(), existingTenant?: string, delegation = randomUUID(),
  ) {
    const tenant = existingTenant ?? await createTenant(trx, 'Adjustment quote fixture');
    const db = tenantDb(trx, tenant);
    const invoiceId = uuidWithLetter();
    const clientId = await createClient(trx, tenant, `Adjustment quote client ${invoiceId}`);
    const [{ billing_profile_id: profile }] = await db.table('client_billing_profiles').insert({
      tenant, client_id: clientId, name: 'Original profile',
    }).returning('billing_profile_id');
    const itemId = randomUUID();
    const secondItemId = randomUUID();
    const mapping = randomUUID();
    await db.table('invoices').insert({ tenant,
      invoice_id: invoiceId, client_id: clientId, billing_profile_id: profile, invoice_number: invoiceId,
      invoice_date: date, due_date: date, finalized_at: date, total_amount: 50000,
      tax: taxed ? 4000 : 0, subtotal: taxed ? 46000 : 50000,
      status: paid === 'snapshot' ? 'sent' : paid === 50000 ? 'paid' : 'partially_applied', currency_code: currency,
      invoice_type: 'standard', credit_applied: 0, tax_source: 'internal',
    });
    const line = {
      tenant, invoice_id: invoiceId, item_id: itemId, description: 'Finalized service',
      quantity: '5.125', unit_price: 10000, net_amount: 50000, total_price: 50000, tax_amount: 0,
      is_taxable: false, tax_treatment: 'non_taxable',
    };
    await db.table('invoice_charges').insert(taxed ? [
      { ...line, net_amount: 41000, total_price: 45000, tax_amount: 4000, tax_rate: '10',
        tax_treatment: 'taxable', is_taxable: true, tax_region: 'TEST' },
      { ...line, item_id: secondItemId, net_amount: 6000, total_price: 6000 },
      { ...line, item_id: randomUUID(), quantity: 1, unit_price: -1000, net_amount: -1000, total_price: -1000,
        is_discount: true, discount_type: 'fixed', applies_to_item_id: itemId },
    ] : line);
    await db.table('algapay_connections').insert({ tenant,
      connection_id: connectionId, installation_ref: connectionId, tenant_ref: tenant,
    }).onConflict(['tenant', 'connection_id']).ignore();
    await db.table('algapay_merchant_mappings').insert({ tenant,
      mapping_id: mapping, connection_id: connectionId, merchant_ref: mapping, provider: 'algapay',
    });
    await db.table('algapay_invoice_delegations').insert({ tenant,
      delegation_id: delegation, connection_id: connectionId, invoice_id: invoiceId, mapping_id: mapping,
      merchant_ref: mapping, provider: 'algapay',
    });

    async function settle(amount: number, kind = 'payment', original?: FixtureSettlement): Promise<FixtureSettlement> {
      const paymentId = uuidWithLetter();
      const transactionId = randomUUID();
      const allocationId = uuidWithLetter();
      const remotePaymentId = original?.remotePaymentId ?? randomUUID();
      const refundId = randomUUID();
      await db.table('invoice_payments').insert({ tenant,
        payment_id: paymentId, invoice_id: invoiceId, payment_method: 'algapay', amount: original ? -amount : amount,
        status: original ? 'reversed' : 'completed',
        metadata: {
          algapay_connection_id: connectionId, algapay_delegation_id: delegation, algapay_transaction_id: transactionId,
          algapay_allocation_id: allocationId, algapay_payment_id: remotePaymentId,
          algapay_original_transaction_id: original?.transactionId,
        },
      });
      await db.table('algapay_transaction_identities').insert({ tenant,
        connection_id: connectionId, delegation_id: delegation, transaction_id: transactionId, transaction_kind: kind,
        amount_minor: amount, currency_code: currency, applied_at: date, original_transaction_id: original?.transactionId,
        metadata: { payment_id: remotePaymentId, alga_payment_id: paymentId, status: 'succeeded', algapay_refund_id: refundId },
      });
      await db.table('algapay_allocation_identities').insert({ tenant,
        connection_id: connectionId, allocation_id: allocationId, transaction_id: transactionId, invoice_id: invoiceId,
        alga_payment_id: paymentId, amount_minor: amount, currency_code: currency, applied_at: date,
      });
      return { paymentId, transactionId, allocationId, connectionId, invoiceId, remotePaymentId, refundId };
    }
    function payment(amount: number) { return settle(amount); }
    async function snapshotPayment(): Promise<FixtureSettlement> {
      const ids = { invoiceId, connectionId, transactionId: randomUUID(), allocationId: randomUUID(),
        remotePaymentId: randomUUID(), refundId: randomUUID() };
      const timestamp = date.toISOString();
      await reconcileSnapshot({ tenant, ids }, { reversals: [], transactions: [{
        transaction_id: ids.transactionId, allocation_id: ids.allocationId, payment_id: ids.remotePaymentId,
        external_reference: invoiceId, request_id: randomUUID(), customer_reference: randomUUID(), revision: 1,
        status: 'succeeded', method: 'card', amount: 50000, net_amount: 50000, fee_amount: 0, currency,
        created_at: timestamp, updated_at: timestamp, settled_at: timestamp, attempt_id: null, original_transaction_id: null,
        failure_code: null, failure_message: null, return_code: null, return_reason: null,
      }] });
      const allocation = await db.table('algapay_allocation_identities').where({
        connection_id: connectionId, allocation_id: ids.allocationId,
      }).first();
      return { ...ids, paymentId: allocation.alga_payment_id };
    }
    if (paid === 'draft snapshot') {
      await db.table('invoices').where({ invoice_id: invoiceId }).update({ status: 'draft', finalized_at: null });
    }
    const ids = typeof paid === 'number' ? await payment(paid) : await snapshotPayment();
    async function command(amount: number, status = 'pending', remote: Record<string, string> = {}, source = ids) {
      const commandId = randomUUID();
      await db.table('algapay_command_outbox').insert({ tenant,
        command_id: commandId, connection_id: connectionId, delegation_id: delegation,
        operation: 'refund.create', idempotency_key: commandId, status,
        payload: { invoice_id: invoiceId, payment_id: source.remotePaymentId, original_transaction_id: source.transactionId,
          amount, currency, ...remote },
      });
      return commandId;
    }
    const quote = (request: AdjustmentQuoteRequest, source = ids) => quoteAlgaPayAdjustment(trx, tenant, source, request);
    return { tenant, db, ids, quote, command, settle, payment, snapshotPayment, itemId, secondItemId, clientId, profile, delegation };
  }

  async function addInvoiceOnConnection(f: Awaited<ReturnType<typeof fixture>>) {
    const otherInvoice = randomUUID();
    const otherDelegation = randomUUID();
    await f.db.table('invoices').insert({
      tenant: f.tenant, invoice_id: otherInvoice, client_id: f.clientId, billing_profile_id: f.profile,
      invoice_number: otherInvoice, invoice_date: date, due_date: date, finalized_at: date,
      total_amount: 5000, subtotal: 5000, tax: 0, status: 'sent', currency_code: currency,
      invoice_type: 'standard', credit_applied: 0, tax_source: 'internal',
    });
    const { mapping_id } = await f.db.table('algapay_invoice_delegations').where({ delegation_id: f.delegation }).first();
    await f.db.table('algapay_invoice_delegations').insert({
      tenant: f.tenant, delegation_id: otherDelegation, connection_id: f.ids.connectionId, invoice_id: otherInvoice,
      mapping_id, merchant_ref: 'merchant', provider: 'algapay',
    });
    return { otherInvoice, otherDelegation };
  }

  const originalPublishConfig = { installationId: 'original-installation', environment: 'sandbox' } as const;

  function stubPublishConfig(installationId: string | undefined, environment = 'sandbox') {
    vi.stubEnv('ALGAPAY_INSTALLATION_ID', installationId);
    vi.stubEnv('ALGAPAY_ENVIRONMENT', environment);
    vi.stubEnv('ALGAPAY_BASE_URL', undefined);
  }

  async function recordSuccessfulPublication(
    f: Awaited<ReturnType<typeof fixture>>,
    config: Parameters<typeof deriveAlgaPayInvoiceExternalRef>[0] = originalPublishConfig,
    revision = 1,
    invoiceId = f.ids.invoiceId,
    delegationId = f.delegation,
  ) {
    const externalReference = deriveAlgaPayInvoiceExternalRef(config, f.tenant, invoiceId);
    const payload: PaymentRequestPublishCommandPayload = {
      version: 1, invoice_id: invoiceId, client_id: f.clientId, billing_profile_id: f.profile,
      external_reference: externalReference,
      customer_reference: deriveAlgaPayCustomerRef(config, f.tenant, { billingProfileId: f.profile, clientId: f.clientId }),
      display_reference: invoiceId, revision, amount: invoiceId === f.ids.invoiceId ? 50000 : 5000, currency,
      due_date: '2026-12-20', time_zone: 'UTC', allowed_methods: ['card'], authority_until: date.toISOString(),
      delivery: { original: 'psa', reminders: 'none', receipts: 'none' },
      consent: { share_contact: false, share_description: false, share_pdf: false },
    };
    await f.db.table('algapay_command_outbox').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: delegationId,
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_PUBLISH,
      idempotency_key: buildAlgaPayPublishIdempotencyKey(delegationId, revision),
      status: 'succeeded', attempt_count: 1, completed_at: date, payload,
    });
    return externalReference;
  }

  async function quarantineRefund(
    tenant: string, connectionId: string, externalReference: string, sequence = 1,
  ) {
    const eventId = randomUUID();
    await tenantDb(trx, tenant).table('algapay_event_inbox').insert({
      tenant, connection_id: connectionId, event_id: eventId, event_type: 'refund.succeeded',
      status: 'quarantined', sequence, schema_version: 1, occurred_at: date,
      external_reference: externalReference, payload: {},
    });
    return eventId;
  }

  // Put both connections in the inbox search scope without adding a settlement.
  async function addUnappliedConnection(f: Awaited<ReturnType<typeof fixture>>) {
    const connectionId = randomUUID();
    const transactionId = randomUUID();
    await f.db.table('algapay_connections').insert({
      tenant: f.tenant, connection_id: connectionId, installation_ref: connectionId, tenant_ref: f.tenant,
    });
    await f.db.table('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: connectionId, transaction_id: transactionId,
      transaction_kind: 'payment', amount_minor: 1000, currency_code: currency,
    });
    await f.db.table('algapay_allocation_identities').insert({
      tenant: f.tenant, connection_id: connectionId, transaction_id: transactionId,
      allocation_id: randomUUID(), invoice_id: f.ids.invoiceId, amount_minor: 1000, currency_code: currency,
    });
    return connectionId;
  }

  async function recordRefundBillingTransaction(
    f: Awaited<ReturnType<typeof fixture>>, refund: FixtureSettlement, source: FixtureSettlement, amount: number,
  ) {
    const transaction = randomUUID();
    const metadata = {
      payment_provider: 'algapay', reference_number: `refund:${refund.transactionId}`,
      origin: 'algapay', algapay_connection_id: source.connectionId, algapay_delegation_id: f.delegation,
      algapay_payment_id: source.remotePaymentId, algapay_transaction_id: refund.transactionId,
      algapay_allocation_id: refund.allocationId, algapay_original_transaction_id: source.transactionId,
      algapay_original_payment_id: source.paymentId, correction_kind: 'refund', currency,
      algapay_refund_id: refund.refundId, refund_reason: 'Fixture refund',
    };
    await f.db.table('transactions').insert({ tenant: f.tenant, transaction_id: transaction,
      invoice_id: f.ids.invoiceId, client_id: f.clientId, billing_profile_id: f.profile,
      currency_code: currency, type: 'payment_reversal', amount: -amount, status: 'completed', metadata,
    });
    return { transaction, metadata };
  }

  async function linkRepayment(
    f: Awaited<ReturnType<typeof fixture>>, repayment: FixtureSettlement, amount: number, command?: string,
    source = f.ids, billingTransaction?: string,
  ) {
    const transaction = billingTransaction ?? (await recordRefundBillingTransaction(f, repayment, source, amount)).transaction;
    const ledger = algapayAdjustmentTables(trx, f.tenant);
    const actor = randomUUID();
    await f.db.table('users').insert({ tenant: f.tenant,
      user_id: actor, username: actor, email: `${actor}@example.test`, hashed_password: 'disabled', user_type: 'internal',
    });
    const adjustment = randomUUID();
    const leg = randomUUID();
    const attempt = randomUUID();
    await ledger.adjustments().insert({
      adjustment_id: adjustment, connection_id: f.ids.connectionId, source_invoice_id: f.ids.invoiceId,
      source_payment_id: source.paymentId, source_transaction_id: source.transactionId, source_allocation_id: source.allocationId,
      client_id: f.clientId, billing_profile_id: f.profile, currency_code: currency, mode: 'repayment',
      reason: 'fixture', actor_user_id: actor, gross_minor: amount, cash_minor: amount, credit_minor: 0,
      discounted_base_minor: 0, discount_minor: 0, tax_minor: 0,
      quote_version: 'v1', submission_key: adjustment, payload_fingerprint: 'fixture',
    });
    await ledger.legs().insert({
      adjustment_id: adjustment, leg_id: leg, connection_id: f.ids.connectionId,
      billing_profile_id: f.profile, kind: 'cash', state: 'succeeded', reserved_minor: amount,
    });
    await ledger.attempts().insert({
      adjustment_id: adjustment, leg_id: leg, attempt_id: attempt, connection_id: f.ids.connectionId,
      attempt_number: 1, state: 'succeeded', command_id: command ?? null,
    });
    await ledger.effects().insert({
      adjustment_id: adjustment, leg_id: leg, attempt_id: attempt, effect_kind: 'cash_reversal',
      source_effect_key: transaction, transaction_id: transaction, reversal_payment_id: repayment.paymentId, amount_minor: amount,
    });
    return { transaction, leg };
  }

  async function recordDisputeIdentity(
    f: Awaited<ReturnType<typeof fixture>>, disputeId: string,
    status: 'opened' | 'won', transactionId: string, amount: number,
  ) {
    await f.db.table('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
      transaction_id: transactionId, original_transaction_id: f.ids.transactionId,
      transaction_kind: `dispute_${status}`, amount_minor: amount, currency_code: currency, applied_at: date,
      metadata: { dispute_id: disputeId, payment_id: f.ids.remotePaymentId, status },
    });
  }

  async function recordResolution(
    f: Awaited<ReturnType<typeof fixture>>, outcome: 'won' | 'lost', disputeId = 'resolved-dispute',
    winIds = { transactionId: 'dispute-win', allocationId: 'win-allocation' }, amount = 5000,
  ) {
    const lost = outcome === 'lost' ? await f.settle(amount, 'dispute_lost', f.ids) : null;
    const transactionId = lost?.transactionId ?? winIds.transactionId;
    const allocationId = lost?.allocationId ?? winIds.allocationId;
    const transactions = f.db.table('algapay_transaction_identities');
    if (lost) {
      await transactions.where({ transaction_id: transactionId }).update({
        metadata: {
          payment_id: f.ids.remotePaymentId, alga_payment_id: lost.paymentId,
          algapay_dispute_id: disputeId, dispute_outcome: 'lost',
        },
      });
    } else {
      await recordDisputeIdentity(f, disputeId, 'won', transactionId, amount);
    }
    // The resolution arrived first, so the posting handler also uses its
    // identifiers for the initial transaction_id and allocation_id.
    await f.db.table('algapay_disputes').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, delegation_id: f.delegation,
      dispute_id: disputeId, transaction_id: transactionId, allocation_id: allocationId,
      original_transaction_id: f.ids.transactionId, payment_id: f.ids.remotePaymentId,
      status: outcome, amount_minor: amount, currency_code: currency, reason: 'fixture',
      resolved_at: date, resolution_transaction_id: transactionId, resolution_allocation_id: allocationId,
    });
    return { disputeId, transactionId, allocationId, amount };
  }

  function request(mode: 'refund' | 'credit' | 'split' | 'repayment', gross: number, cash: number, itemId: string): AdjustmentQuoteRequest {
    const amounts = { gross, cash, futureCredit: gross - cash, currency, fractionDigits: 2 };
    return mode === 'repayment' ? { mode, ...amounts } : {
      mode, ...amounts, selection: { kind: 'lines', lines: [{ lineId: itemId, kind: 'gross', gross }] },
    };
  }

  it.each([
    [50000, 'refund', 10000, 10000, 40000, 0, 0],
    [50000, 'credit', 15000, 0, 50000, 0, 15000],
    [50000, 'split', 15000, 10000, 40000, 0, 5000],
    [50000, 'repayment', 7500, 7500, 42500, 7500, 0],
    [30000, 'refund', 10000, 10000, 20000, 20000, 0],
    [30000, 'repayment', 10000, 10000, 20000, 30000, 0],
  ] as const)('projects a %i paid invoice with %s of %i', async (paid, mode, gross, cash, netPaid, amountDue, credit) => {
    const f = await fixture(paid);
    const quote = success(await f.quote(request(mode, gross, cash, f.itemId)));
    expect(quote.projected).toMatchObject({ netPaid, amountDue, availableFutureCredit: credit });
    expect(quote.amounts.immediateCorrection).toBe(mode === 'repayment' ? 0 : cash);
    expect(quote.projectedLineLimits[0].gross).toBe(mode === 'repayment' ? 50000 : 50000 - gross);
    if (mode === 'repayment') expect(quote.lines).toEqual([]);
  });

  it('allocates a mapped custom split and requires all contributing tax mappings', async () => {
    const f = await fixture(50000, true);
    const req = {
      ...request('split', 15000, 10000, f.itemId), mode: 'split',
      selection: { kind: 'custom' },
    } as const;
    expect(await f.quote(req)).toMatchObject({ kind: 'needs_resolution' });
    const mapped: AdjustmentQuoteRequest = {
      ...req, selection: { kind: 'custom', mapping: { adjustmentItemId: 'mapped-item', lines: [
        { lineId: f.itemId, revenueAccountId: 'services', taxTreatment: 'original',
          taxes: [{ taxId: 'internal:TEST:10.00', taxCode: 'mapped-tax' }] },
        { lineId: f.secondItemId, revenueAccountId: 'services', taxTreatment: 'exempt' },
      ] } },
    };
    const quote = success(await f.quote(mapped));
    expect(quote.projected).toMatchObject({ netPaid: 40000, amountDue: 0, availableFutureCredit: 5000 });
    expect(quote.lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ lineId: f.itemId, gross: 13200, revenue: 12000, discount: 300,
        taxes: [expect.objectContaining({ amount: 1200 })] }),
      expect.objectContaining({ lineId: f.secondItemId, gross: 1800, revenue: 1800 }),
    ]));
    expect(quote.projectedLineLimits).toEqual(expect.arrayContaining([
      expect.objectContaining({ lineId: f.itemId, gross: 30800, quantity: '5.125' }),
      expect.objectContaining({ lineId: f.secondItemId, gross: 4200, quantity: '5.125' }),
    ]));
  });

  it.each([
    [{ gross: 0, cash: 0, futureCredit: 0 }, 'amount'],
    [{ gross: -1 }, 'amount'],
    [{ currency: 'CAD' }, 'currency'],
    [{ fractionDigits: 3 }, 'precision'],
    [{ gross: 10000.1 }, 'amount'],
    [{ futureCredit: 1 }, 'totals'],
    [{ cash: 0, futureCredit: 10000 }, 'mode'],
    [{ cash: 10000, futureCredit: 0 }, 'mode'],
    [{ cash: -1, futureCredit: 10001 }, 'amount'],
  ])('rejects invalid amount or split overrides %o', async (override, code) => {
    const f = await fixture();
    expect(await f.quote({ ...request('split', 10000, 6000, f.itemId), ...override }))
      .toMatchObject({ kind: 'invalid', code });
  });

  it.each([
    { status: 'draft' }, { status: 'cancelled' }, { status: 'void' }, { finalized_at: null },
    { invoice_type: 'credit_note' }, { invoice_type: 'prepayment' }, { is_prepayment: true },
  ])('rejects ineligible invoices %o', async change => {
    const f = await fixture();
    await f.db.table('invoices').where({ invoice_id: f.ids.invoiceId }).update(change);
    expect(await f.quote(request('refund', 1000, 1000, f.itemId))).toMatchObject({ code: 'ineligible_invoice' });
  });

  it.each([
    { fields: ['invoiceId'] },
    { fields: ['paymentId'] },
    { fields: ['connectionId'] },
    { fields: ['paymentId', 'connectionId'] },
    { fields: ['invoiceId', 'paymentId', 'connectionId'] },
  ] as const)('returns the identical quote and version for uppercase $fields', async ({ fields }) => {
    const f = await fixture();
    const req = request('credit', 1000, 0, f.itemId);
    const baseline = success(await f.quote(req));
    const source = { ...f.ids };
    for (const field of fields) source[field] = f.ids[field].toUpperCase();
    expect(success(await f.quote(req, source))).toStrictEqual(baseline);
  });

  it('rejects different local UUIDs and a case change to the opaque allocation ID', async () => {
    const f = await fixture();
    const req = request('credit', 1000, 0, f.itemId);
    success(await f.quote(req));
    const unavailable = { kind: 'unavailable', code: 'ineligible_settlement' };
    expect(await f.quote(req, { ...f.ids, paymentId: randomUUID() })).toMatchObject(unavailable);
    expect(await f.quote(req, { ...f.ids, connectionId: randomUUID() })).toMatchObject(unavailable);
    expect(await f.quote(req, { ...f.ids, allocationId: f.ids.allocationId.toUpperCase() })).toMatchObject(unavailable);
    expect(await f.quote(req, { ...f.ids, invoiceId: randomUUID() }))
      .toMatchObject({ kind: 'unavailable', code: 'ineligible_invoice' });
  });

  it('rejects pending ACH, foreign identifiers and unresolved corrections', async () => {
    const f = await fixture();
    const req = request('refund', 1000, 1000, f.itemId);
    const otherTenant = await createTenant(trx);
    expect(await quoteAlgaPayAdjustment(trx, otherTenant, f.ids, req)).toMatchObject({ code: 'ineligible_invoice' });
    await f.db.table('algapay_allocation_identities').where({ allocation_id: f.ids.allocationId }).update({ applied_at: null });
    await f.db.table('algapay_transaction_identities').where({ transaction_id: f.ids.transactionId })
      .update({ applied_at: null, transaction_kind: 'payment_processing' });
    expect(await f.quote(req)).toMatchObject({ code: 'ineligible_settlement' });
    await f.db.table('algapay_allocation_identities').where({ allocation_id: f.ids.allocationId }).update({ applied_at: date });
    await f.db.table('algapay_transaction_identities').where({ transaction_id: f.ids.transactionId })
      .update({ applied_at: date, transaction_kind: 'payment' });
    const eventId = 'unresolved-event';
    await f.db.table('algapay_event_inbox').insert({ tenant: f.tenant, connection_id: f.ids.connectionId,
      event_type: 'refund.succeeded', event_id: eventId, status: 'quarantined', sequence: 1, schema_version: 1,
      occurred_at: date, payload: { original_transaction_id: f.ids.transactionId },
    });
    expect(await f.quote(req)).toMatchObject({ code: 'unresolved_evidence' });
    await f.db.table('algapay_event_inbox').where({ event_id: eventId }).update({ status: 'applied', applied_at: date });
    await f.db.table('algapay_reconciliation_discrepancies').insert({ tenant: f.tenant,
      connection_id: f.ids.connectionId, original_transaction_id: f.ids.transactionId,
      dedupe_key: 'external-correction', conflict_kind: 'identity', detail: 'Unresolved correction', status: 'open',
    });
    expect(await f.quote(req)).toMatchObject({ code: 'unresolved_evidence' });
  });

  it.each((['refund.succeeded', 'dispute.resolved'] as const).flatMap(eventType => [
    { reference: 'invoice', blocks: true },
    { reference: 'invoice with uppercase input', blocks: true },
    { reference: 'delegation', blocks: true },
    { reference: 'uppercase invoice', blocks: true },
    { reference: 'uppercase delegation', blocks: true },
    { reference: 'padded invoice', blocks: true },
    { reference: 'padded delegation', blocks: true },
    { reference: 'opaque invoice', blocks: true },
    { reference: 'uppercase opaque invoice', blocks: false },
    { reference: 'null', blocks: false },
    { reference: 'empty', blocks: false },
    { reference: 'whitespace only', blocks: false },
    { reference: 'unrelated invoice', blocks: false },
  ].map(testCase => ({ eventType, ...testCase }))))(
    'scopes quarantined $eventType evidence by external reference ($reference)',
    async ({ eventType, reference, blocks }) => {
      const config = { installationId: 'adjustment-quote-fixture', environment: 'sandbox' } as const;
      vi.stubEnv('ALGAPAY_INSTALLATION_ID', config.installationId);
      vi.stubEnv('ALGAPAY_ENVIRONMENT', config.environment);
      vi.stubEnv('ALGAPAY_BASE_URL', undefined);
      const f = await fixture();
      const { otherInvoice } = await addInvoiceOnConnection(f);
      const req = request('credit', 1000, 0, f.itemId);
      const before = success(await f.quote(req));
      const uppercaseIds = { ...f.ids, invoiceId: f.ids.invoiceId.toUpperCase() };
      const source = reference === 'invoice with uppercase input' || reference === 'opaque invoice' ? uppercaseIds : f.ids;
      const eventId = 'external-reference-only';
      const opaque = deriveAlgaPayInvoiceExternalRef(config, f.tenant, f.ids.invoiceId);
      const references: Record<string, string | null> = {
        invoice: f.ids.invoiceId,
        'invoice with uppercase input': f.ids.invoiceId,
        delegation: f.delegation,
        'uppercase invoice': f.ids.invoiceId.toUpperCase(),
        'uppercase delegation': f.delegation.toUpperCase(),
        'padded invoice': ` ${f.ids.invoiceId}  `,
        'padded delegation': `\t${f.delegation}\n`,
        'opaque invoice': opaque,
        'uppercase opaque invoice': opaque.toUpperCase(),
        null: null,
        empty: '',
        'whitespace only': '  \t  ',
        'unrelated invoice': otherInvoice,
      };
      await f.db.table('algapay_event_inbox').insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, event_id: eventId, event_type: eventType,
        status: 'quarantined', sequence: 1, schema_version: 1, occurred_at: date,
        external_reference: references[reference], payload: {},
      });

      const result = await f.quote(req, source);
      if (!blocks) {
        expect(success(result)).toEqual(before);
        expect(success(await f.quote(req, uppercaseIds))).toEqual(before);
        return;
      }
      expect(result).toEqual({
        kind: 'unavailable', code: 'unresolved_evidence',
        message: 'Reconcile an unprocessed or quarantined AlgaPay financial event on this settlement.',
      });
      expect(result).not.toHaveProperty('quote');

      await f.db.table('algapay_reconciliation_discrepancies').insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, delegation_id: f.delegation,
        event_id: eventId, dedupe_key: eventId, conflict_kind: 'identity', detail: 'Resolved fixture event',
        status: 'resolved', resolved_at: date,
      });
      expect(success(await f.quote(req, source))).toEqual(before);
      await f.db.table('algapay_event_inbox').where({ event_id: eventId }).update({ status: 'applied' });
      expect(success(await f.quote(req, source))).toEqual(before);
    },
  );

  it.each([
    { change: 'removed installation ID', installationId: undefined, environment: 'sandbox' },
    { change: 'changed installation ID', installationId: 'replacement-installation', environment: 'sandbox' },
    { change: 'invalid environment', installationId: 'replacement-installation', environment: 'invalid' },
  ])('blocks historical refund evidence after $change', async ({ installationId, environment }) => {
    stubPublishConfig(originalPublishConfig.installationId);
    const f = await fixture();
    const req = request('credit', 1000, 0, f.itemId);
    const before = success(await f.quote(req));
    const firstRef = await recordSuccessfulPublication(f);
    const secondRef = await recordSuccessfulPublication(f, { ...originalPublishConfig, installationId: 'second-installation' }, 2);
    expect(firstRef).not.toBe(secondRef);
    stubPublishConfig(installationId, environment);
    const source = { ...f.ids, invoiceId: f.ids.invoiceId.toUpperCase() };

    for (const [index, reference] of [firstRef, secondRef].entries()) {
      const eventId = await quarantineRefund(f.tenant, f.ids.connectionId, reference, index + 1);
      expect(await f.quote(req, source)).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
      await f.db.table('algapay_event_inbox').where({ connection_id: f.ids.connectionId, event_id: eventId })
        .update({ status: 'applied', applied_at: date });
      expect(success(await f.quote(req, source))).toEqual(before);
    }
  });

  it('preserves the quote with an invalid publish environment and an empty inbox', async () => {
    stubPublishConfig(originalPublishConfig.installationId);
    const f = await fixture();
    const req = request('credit', 1000, 0, f.itemId);
    const before = success(await f.quote(req));
    stubPublishConfig(originalPublishConfig.installationId, 'invalid');
    expect(success(await f.quote(req))).toEqual(before);
  });

  it('matches only the published opaque invoice reference when configuration is absent', async () => {
    stubPublishConfig(originalPublishConfig.installationId);
    const f = await fixture();
    const reference = await recordSuccessfulPublication(f);
    const quote = () => f.quote(request('credit', 50000, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(50000);
    const { otherInvoice } = await addInvoiceOnConnection(f);
    const unpublished = deriveAlgaPayInvoiceExternalRef(originalPublishConfig, f.tenant, otherInvoice);
    expect(unpublished).not.toBe(reference);

    stubPublishConfig(undefined);
    const eventId = await quarantineRefund(f.tenant, f.ids.connectionId, unpublished);
    expect(success(await quote())).toEqual(before);

    await f.db.table('algapay_event_inbox').where({ connection_id: f.ids.connectionId, event_id: eventId })
      .update({ external_reference: reference });
    expectUnresolvedEvidence(await quote());
    await f.db.table('algapay_reconciliation_discrepancies').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, event_id: eventId,
      dedupe_key: eventId, conflict_kind: 'identity', detail: 'Resolved fixture event',
      status: 'resolved', resolved_at: date,
    });
    expect(success(await quote())).toEqual(before);
  });

  it('preserves the quote for unrelated references with an invalid publish environment', async () => {
    stubPublishConfig(originalPublishConfig.installationId);
    const f = await fixture();
    const req = request('credit', 1000, 0, f.itemId);
    const before = success(await f.quote(req));
    const targetRef = await recordSuccessfulPublication(f);
    const { otherInvoice, otherDelegation } = await addInvoiceOnConnection(f);
    const otherRef = await recordSuccessfulPublication(f, originalPublishConfig, 1, otherInvoice, otherDelegation);
    stubPublishConfig(originalPublishConfig.installationId, 'invalid');
    for (const [index, reference] of [otherInvoice, otherRef, targetRef.toUpperCase(), ` ${targetRef} `].entries()) {
      await quarantineRefund(f.tenant, f.ids.connectionId, reference, index + 1);
      expect(success(await f.quote(req))).toEqual(before);
    }
  });

  it.each(['tenant', 'connection'] as const)('ignores a historical reference on another %s', async scope => {
    stubPublishConfig(originalPublishConfig.installationId);
    const f = await fixture();
    const req = request('credit', 1000, 0, f.itemId);
    const before = success(await f.quote(req));
    const reference = await recordSuccessfulPublication(f);
    stubPublishConfig(undefined);
    if (scope === 'tenant') {
      const other = await fixture(50000, false, f.ids.connectionId);
      await quarantineRefund(other.tenant, f.ids.connectionId, reference);
    } else {
      const connectionId = await addUnappliedConnection(f);
      await quarantineRefund(f.tenant, connectionId, reference);
      stubPublishConfig('replacement-installation');
    }
    expect(success(await f.quote(req))).toEqual(before);
  });

  it('blocks an opened dispute until a verified win, then preserves full capacity', async () => {
    const f = await fixture();
    const req = request('refund', 50000, 50000, f.itemId);
    const disputeId = 'won-dispute';
    const openedTxn = 'dispute-open';
    await recordDisputeIdentity(f, disputeId, 'opened', openedTxn, 2000);
    await f.db.table('algapay_disputes').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, delegation_id: f.delegation,
      dispute_id: disputeId, transaction_id: openedTxn, allocation_id: 'opening-allocation',
      original_transaction_id: f.ids.transactionId, payment_id: f.ids.remotePaymentId,
      status: 'opened', amount_minor: 2000, currency_code: currency, reason: 'fixture', opened_at: date,
    });
    const discrepancy = f.db.table('algapay_reconciliation_discrepancies');
    await discrepancy.insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, original_transaction_id: f.ids.transactionId,
      dedupe_key: 'dispute:won-dispute', conflict_kind: 'dispute_opened', detail: 'Opened dispute', status: 'open',
    });
    expect(await f.quote(req)).toMatchObject({ code: 'open_dispute' });

    const wonTxn = 'dispute-win';
    await f.db.table('algapay_disputes').where({ dispute_id: disputeId }).update({
      status: 'won', resolved_at: date, resolution_transaction_id: wonTxn, resolution_allocation_id: 'win-allocation',
    });
    await f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: 'dispute:won-dispute' })
      .update({ status: 'resolved', resolved_at: date });
    await f.db.table('algapay_invoice_delegations').where({ delegation_id: f.delegation }).update({
      coordination_state: { reconciliation_required: true, pending_action: 'reconciliation_required', last_dispute_outcome: 'won' },
    });
    expect(await f.quote(req)).toMatchObject({ code: 'unresolved_evidence' });

    await recordDisputeIdentity(f, disputeId, 'won', wonTxn, 2000);
    const result = success(await f.quote(req));
    expect(result.capacity.payment).toMatchObject({ reversed: 0, remaining: 50000 });
    await f.db.table('algapay_transaction_identities').where({ transaction_id: wonTxn }).update({ amount_minor: 2100 });
    expect(await f.quote(req)).toMatchObject({ code: 'unresolved_evidence' });
    expect(result.current).toMatchObject({ netPaid: 50000, amountDue: 0 });
  });

  it.each([
    { order: 'bridge first', bridgeFirst: true },
    { order: 'refund-only first', bridgeFirst: false },
  ])('reconciles a posted refund through both remote identities ($order)', async ({ bridgeFirst }) => {
    const f = await fixture();
    const refund = await f.settle(3000, 'refund', f.ids);
    await f.db.table('algapay_transaction_identities').where({ transaction_id: refund.transactionId })
      .update({ metadata: { payment_id: f.ids.remotePaymentId, alga_payment_id: refund.paymentId } });
    const bridge = { remote_transaction_id: refund.transactionId, remote_refund_id: refund.refundId };
    const refundOnly = { remote_refund_id: refund.refundId };
    for (const remote of bridgeFirst ? [bridge, refundOnly] : [refundOnly, bridge]) {
      await f.command(3000, 'succeeded', remote);
    }
    const result = success(await f.quote(request('credit', 47000, 0, f.itemId)));
    expect(result.capacity.payment).toMatchObject({ original: 50000, reversed: 3000, pending: 0, legacyPending: 0, remaining: 47000 });
  });

  it.each((['transaction-only first', 'refund-only first'] as const).flatMap(order => [
    { order, padding: 'neither' },
    { order, padding: 'command refund ID' },
    { order, padding: 'posting refund ID' },
    { order, padding: 'command transaction ID' },
  ]))(
    'reconciles a refund ID stored only on the negative payment ($order, padded $padding)', async ({ order, padding }) => {
      const f = await fixture();
      const refund = await f.settle(3000, 'refund', f.ids);
      await f.db.table('algapay_transaction_identities').where({ transaction_id: refund.transactionId })
        .update({ metadata: { payment_id: f.ids.remotePaymentId, alga_payment_id: refund.paymentId } });
      await f.db.table('invoice_payments').where({ payment_id: refund.paymentId }).update({
        metadata: trx.raw("metadata || jsonb_build_object('algapay_refund_id', ?::text)", [padding === 'posting refund ID' ? ` ${refund.refundId}\t` : refund.refundId]),
      });
      const transactionOnly = {
        remote_transaction_id: padding === 'command transaction ID' ? ` ${refund.transactionId}\t` : refund.transactionId,
      };
      const refundOnly = { remote_refund_id: padding === 'command refund ID' ? ` ${refund.refundId}\t` : refund.refundId };
      for (const remote of order === 'transaction-only first' ? [transactionOnly, refundOnly] : [refundOnly, transactionOnly]) {
        await f.command(3000, 'succeeded', remote);
      }

      const quote = success(await f.quote(request('credit', 1000, 0, f.itemId)));
      expect(quote.capacity.payment).toEqual({
        original: 50000, reversed: 3000, issuedCredit: 0, reserved: 0,
        legacyPending: 0, successful: 3000, pending: 0, remaining: 47000,
      });
    },
  );

  async function resolveReview(tenant: string, discrepancy_id: string) {
    // Run the staff action on the fixture's savepoint with an authorized internal user.
    const user = { user_id: await createUser(trx, tenant), user_type: 'internal' };
    vi.doMock('@alga-psa/auth', () => ({
      withAuth: (action: (actor: typeof user, context: { tenant: string }, input: unknown) => unknown) =>
        (input: unknown) => action(user, { tenant }, input),
    }));
    vi.doMock('@alga-psa/auth/rbac', () => ({ hasPermission: async () => true }));
    vi.doMock('@alga-psa/core/server', () => ({ featureFlags: { isEnabled: async () => true } }));
    vi.doMock('@alga-psa/authorization/clientScopeAuthorization', () => ({
      createClientScopeContext: async () => ({ permits: async () => true }),
    }));
    vi.doMock('@alga-psa/db', async importOriginal => ({
      ...await importOriginal<typeof import('@alga-psa/db')>(), createTenantKnex: async () => ({ knex: trx, tenant }),
    }));
    try {
      const { resolveAlgaPayReviewDiscrepancyAction } = await import('../../../../packages/billing/src/actions/algapayOperationsActions');
      expect(await resolveAlgaPayReviewDiscrepancyAction({
        discrepancyId: discrepancy_id, resolutionNote: 'Verified the payment against the invoice.',
      })).toMatchObject({ discrepancy: { status: 'resolved' } });
    } finally {
      vi.doUnmock('@alga-psa/auth');
      vi.doUnmock('@alga-psa/auth/rbac');
      vi.doUnmock('@alga-psa/core/server');
      vi.doUnmock('@alga-psa/authorization/clientScopeAuthorization');
      vi.doUnmock('@alga-psa/db');
      vi.resetModules();
    }
  }

  async function reconcileSnapshot(
    f: { tenant: string; ids: { connectionId: string } },
    records: Pick<import('@alga-psa/shared/lib/algapay').AlgaPayCompleteSnapshot, 'transactions' | 'reversals'>,
  ) {
    const { reconcileMoneyFromSnapshot } = await import('@alga-psa/billing/services/algapay/moneyPostingHandlers');
    const { createKnexAlgaPaySyncTx } = await import('@alga-psa/billing/services/algapay/syncStore');
    await reconcileMoneyFromSnapshot({
      tenant: f.tenant, connectionId: f.ids.connectionId, tx: createKnexAlgaPaySyncTx(trx), rootKnex: conn,
      clock: () => date, recordDiscrepancy: () => undefined,
      snapshot: {
        snapshot_id: randomUUID(), generated_at: date.toISOString(), high_water_cursor: '1', high_water_sequence: 1,
        page_count: 1, open_payment_requests: [], ...records,
      },
    });
  }

  it('blocks both invoices for an applied posting claiming another local payment ID', async () => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const quote = (f: typeof a) => f.quote(request('credit', 1000, 0, f.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    const posting = b.db.table('algapay_transaction_identities').where({ transaction_id: b.ids.transactionId });
    const { metadata } = await posting.clone().first();
    const claim = (alga_payment_id: string) => posting.clone().update({ metadata: { ...metadata, alga_payment_id } });
    await claim(a.ids.paymentId);
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    for (const other of [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)]) {
      const isolated = success(await quote(other));
      await claim(other.ids.paymentId);
      expect(success(await quote(other))).toEqual(isolated);
    }
    for (const unrelated of [a.ids.remotePaymentId, randomUUID()]) {
      await claim(unrelated);
      expect(success(await quote(a))).toEqual(beforeA);
    }
    await claim(b.ids.paymentId);
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
  });

  it.each(['payment', 'return billing'])('blocks both invoices when %s claims another refund payment ID', async via => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const quote = (f: typeof a) => f.quote(request('credit', 1000, 0, f.itemId));
    async function postRefund(f: typeof a) {
      const refund = await f.settle(3000, 'refund', f.ids);
      await f.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId });
      return refund.paymentId;
    }
    const refundPaymentId = await postRefund(a);
    if (via === 'return billing') {
      await reconcileSnapshot(b, { transactions: [], reversals: [{
        kind: 'return', amount: 4000, reversal_id: randomUUID(), currency, status: 'returned',
        transaction_id: randomUUID(), allocation_id: randomUUID(), original_transaction_id: b.ids.transactionId,
        payment_id: b.ids.remotePaymentId, request_id: randomUUID(), external_reference: b.ids.invoiceId,
        reason: 'Fixture reversal', occurred_at: date.toISOString(),
      }] });
    }
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(47000);
    expect(beforeB.capacity.payment.remaining).toBe(via === 'payment' ? 50000 : 46000);
    const row = via === 'payment'
      ? b.db.table('algapay_transaction_identities').where({ transaction_id: b.ids.transactionId })
      : b.db.table('transactions').where({ invoice_id: b.ids.invoiceId, type: 'payment_reversal', status: 'completed' });
    const field = via === 'payment' ? 'alga_payment_id' : 'algapay_original_payment_id';
    const { metadata } = await row.clone().first();
    const claim = (id: string) => row.clone().update({ metadata: { ...metadata, [field]: id } });
    await claim(refundPaymentId);
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));

    for (const other of [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)]) {
      const isolatedId = await postRefund(other);
      const isolated = success(await quote(other));
      await claim(isolatedId);
      expect(success(await quote(other))).toEqual(isolated);
      expect(success(await quote(a))).toEqual(beforeA);
    }
    await row.update({ metadata });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
  });

  async function snapshotReversal(b: Awaited<ReturnType<typeof fixture>>, kind: 'return' | 'dispute', amount = kind === 'return' ? 4000 : 5000) {
    const reversal_id = randomUUID();
    await reconcileSnapshot(b, { transactions: [], reversals: [{
      kind, amount, reversal_id, currency, status: kind === 'return' ? 'returned' : 'lost',
      transaction_id: randomUUID(), allocation_id: randomUUID(), original_transaction_id: b.ids.transactionId,
      payment_id: b.ids.remotePaymentId, request_id: randomUUID(), external_reference: b.ids.invoiceId,
      reason: 'Fixture reversal', occurred_at: date.toISOString(),
    }] });
    return { amount, reversal_id };
  }

  const billingCases = (['payment', 'return', 'dispute', 'legacy', 'cash'] as const).flatMap(kind => [
    'amount', 'status', 'currency_code', 'invoice_id', 'client_id', 'billing_profile_id', 'type', 'currency',
    'correction_kind', 'algapay_delegation_id',
    'algapay_payment_id', 'algapay_transaction_id', 'algapay_allocation_id',
    ...(kind === 'payment' ? ['gross_amount_minor'] : ['algapay_original_payment_id', 'algapay_original_transaction_id']),
    ...(kind === 'dispute' ? ['algapay_dispute_id', 'dispute_outcome'] : []),
    ...(kind === 'legacy' || kind === 'cash' ? ['algapay_refund_id'] : []),
  ].map(field => ({ kind, field })));

  it.each(billingCases)('isolated billing $kind rejects $field and restores the exact quote', async ({ kind, field }) => {
    const f = await fixture('snapshot');
    const payment = kind === 'payment';
    if (kind === 'return' || kind === 'dispute') {
      await snapshotReversal(f, kind, 4000);
    } else if (kind === 'legacy' || kind === 'cash') {
      const refund = await f.settle(4000, 'refund', f.ids);
      const command = await f.command(4000, 'succeeded', {
        remote_transaction_id: refund.transactionId, remote_refund_id: refund.refundId,
      });
      if (kind === 'cash') await linkRepayment(f, refund, 4000, command);
      else await recordRefundBillingTransaction(f, refund, f.ids, 4000);
    }
    const [otherProfile] = field === 'billing_profile_id'
      ? await f.db.table('client_billing_profiles').insert({
        tenant: f.tenant, client_id: f.clientId, name: 'Another profile for the same client',
      }).returning('billing_profile_id')
      : [];
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(payment ? 50000 : 46000);
    expect(before.capacity.invoice.remaining).toBe(kind === 'legacy' ? 46000 : 50000);
    const row = await f.db.table('transactions').where({
      invoice_id: f.ids.invoiceId, type: payment ? 'payment' : 'payment_reversal',
    }).first();
    expect(Number(row.amount)).toBe(payment ? 50000 : -4000);
    if (payment) expect(row.metadata.gross_amount_minor).toBe(50000);
    const billing = f.db.table('transactions').where({ transaction_id: row.transaction_id });
    const columns: Record<string, unknown> = {
      billing_profile_id: otherProfile?.billing_profile_id,
      invoice_id: field === 'invoice_id' ? (await addInvoiceOnConnection(f)).otherInvoice : undefined,
      client_id: field === 'client_id' ? await createClient(trx, f.tenant, 'Different client') : undefined,
      amount: payment ? 40000 : -2000, status: 'failed', currency_code: 'EUR',
      type: payment ? 'payment_reversal' : 'payment',
    };
    const metadata: Record<string, unknown> = {
      gross_amount_minor: 40000, currency: 'EUR', correction_kind: kind === 'return' ? 'refund' : 'payment_return',
      dispute_outcome: 'won',
    };
    const column = field in columns ? field : 'metadata';
    const value = columns[field] ?? { ...row.metadata, [field]: metadata[field] ?? randomUUID() };
    expect(await billing.clone().update({ [column]: value })).toBe(1);
    expectUnresolvedEvidence(await quote());
    if (field === 'billing_profile_id') {
      // Both an omitted historical profile and an explicit match are valid.
      await billing.clone().update({ billing_profile_id: row.billing_profile_id === null ? f.profile : null });
      expect(success(await quote())).toEqual(before);
    }
    await billing.update({ [column]: row[column] });
    expect(success(await quote())).toEqual(before);
  });

  it('distinguishes the posted allocation from the gross settlement on a partial payment', async () => {
    const f = await fixture('snapshot');
    await f.db.table('invoice_payments').where({ payment_id: f.ids.paymentId }).update({ amount: 40000 });
    await f.db.table('algapay_allocation_identities').where({ allocation_id: f.ids.allocationId }).update({ amount_minor: 40000 });
    const billing = f.db.table('transactions').where({ invoice_id: f.ids.invoiceId, type: 'payment' });
    await billing.clone().update({ amount: 40000 });
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(50000);
    expect(before.capacity.allocation.remaining).toBe(40000);
    await billing.clone().update({ amount: 50000 });
    expectUnresolvedEvidence(await quote());
    await billing.update({ amount: 40000 });
    expect(success(await quote())).toEqual(before);
  });

  it.each([
    ...(['payment', 'return', 'dispute', 'refund'] as const).flatMap(kind => [
      { kind, field: 'algapay_transaction_id', identity: 'transactionId' },
      { kind, field: 'algapay_allocation_id', identity: 'allocationId' },
    ] as const),
    { kind: 'payment', field: 'algapay_payment_id', identity: 'remotePaymentId' } as const,
  ])('rejects independent billing claims for $kind via $field', async ({ kind, field, identity }) => {
    const paid = kind === 'payment' ? 'snapshot' : 50000;
    const a = await fixture(paid);
    const b = await fixture(paid, false, a.ids.connectionId, a.tenant);
    let reversed = 0;
    if (kind === 'refund') {
      reversed = 3000;
      const refund = await b.settle(reversed, 'refund', b.ids);
      await b.command(reversed, 'succeeded', { remote_transaction_id: refund.transactionId });
      await recordRefundBillingTransaction(b, refund, b.ids, reversed);
    } else if (kind !== 'payment') {
      reversed = (await snapshotReversal(b, kind)).amount;
    }
    const billing = b.db.table('transactions').where({
      invoice_id: b.ids.invoiceId, type: kind === 'payment' ? 'payment' : 'payment_reversal', status: 'completed',
    });
    const { metadata } = await billing.clone().first();
    const quote = (f: typeof a) => f.quote(request('credit', 1000, 0, f.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(50000);
    expect(beforeB.capacity.payment.remaining).toBe(50000 - reversed);
    expect(beforeB.capacity.invoice.remaining).toBe(kind === 'refund' ? 50000 - reversed : 50000);
    const claim = (owner: typeof a) => billing.clone().update({ metadata: { ...metadata, [field]: owner.ids[identity] } });
    await claim(a);
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    for (const other of [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)]) {
      const isolated = success(await quote(other));
      await claim(other);
      expect(success(await quote(other))).toEqual(isolated);
      expect(success(await quote(a))).toEqual(beforeA);
      expectUnresolvedEvidence(await quote(b));
    }
    await billing.update({ metadata });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
  });

  it.each((['payment', 'return'] as const).flatMap(kind =>
    (['command transaction', 'won dispute allocation', 'both settlement IDs', 'all settlement IDs'] as const).map(claim => ({ kind, claim })),
  ))('checks completed $kind billing against $claim on another invoice', async ({ kind, claim }) => {
    const a = await fixture('snapshot');
    const b = await fixture('snapshot', false, a.ids.connectionId, a.tenant);
    async function evidence(owner: typeof a) {
      const transactionId = randomUUID();
      await owner.command(3000, 'succeeded', { remote_transaction_id: transactionId });
      const win = await recordResolution(owner, 'won', randomUUID(), {
        transactionId: randomUUID(), allocationId: randomUUID(),
      });
      if (claim === 'command transaction') return { algapay_transaction_id: transactionId };
      if (claim === 'won dispute allocation') return { algapay_allocation_id: win.allocationId };
      return {
        algapay_transaction_id: owner.ids.transactionId, algapay_allocation_id: owner.ids.allocationId,
        ...(claim === 'all settlement IDs' && { algapay_payment_id: owner.ids.remotePaymentId }),
      };
    }
    const collision = await evidence(a);
    if (kind === 'return') await snapshotReversal(b, 'return');
    const billing = b.db.table('transactions').where({
      invoice_id: b.ids.invoiceId, type: kind === 'payment' ? 'payment' : 'payment_reversal', status: 'completed',
    });
    const { metadata } = await billing.clone().first();
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(47000);
    expect(beforeB.capacity.payment.remaining).toBe(kind === 'return' ? 46000 : 50000);

    await billing.clone().update({ metadata: { ...metadata, ...collision } });
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await billing.clone().update({ metadata });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);

    for (const other of [await fixture('snapshot', false, undefined, a.tenant), await fixture('snapshot', false, a.ids.connectionId)]) {
      const unrelated = await evidence(other);
      const isolated = success(await quote(other));
      await billing.clone().update({ metadata: { ...metadata, ...unrelated } });
      expect(success(await quote(other))).toEqual(isolated);
      expect(success(await quote(a))).toEqual(beforeA);
      // With every payment link replaced there is no local owner. Otherwise
      // B still contradicts its own posting, even when the claimed ID is isolated.
      if (kind === 'payment' && claim === 'all settlement IDs') expect(success(await quote(b))).toEqual(beforeB);
      else expectUnresolvedEvidence(await quote(b));
    }
  });

  it.each([
    ['settlement', 'alga_payment_id'],
    ['reversal', 'alga_payment_id'],
    ['reversal', 'alga_reversal_payment_id'],
  ])('checks local payment history for a %s via %s', async (kind, field) => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    let local = a.ids.paymentId;
    if (kind !== 'settlement') {
      const refund = await a.settle(3000, 'refund', a.ids);
      await a.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId });
      local = refund.paymentId;
    }
    const quote = () => a.quote(request('credit', 1000, 0, a.itemId));
    const before = success(await quote());
    const reversalOnly = field === 'alga_reversal_payment_id';
    if (reversalOnly) expect(before.capacity.payment).toMatchObject({ original: 50000, reversed: 3000, remaining: 47000 });
    const history = (metadata: Record<string, string>) => JSON.stringify([{ action: 'detected', at: date, metadata }]);
    const issue = {
      connection_id: b.ids.connectionId, invoice_id: b.ids.invoiceId, dedupe_key: randomUUID(),
      conflict_kind: reversalOnly ? 'reversal_mismatch' : 'balance', detail: 'Posting mismatch', status: 'open', history: history({ [field]: local }),
    };
    const other = await fixture(50000, false, a.ids.connectionId);
    await other.db.table('algapay_reconciliation_discrepancies').insert({
      ...issue, tenant: other.tenant, invoice_id: other.ids.invoiceId,
    });
    expect(success(await quote())).toEqual(before);
    await b.db.table('algapay_reconciliation_discrepancies').insert({ ...issue, tenant: b.tenant });
    const row = b.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: issue.dedupe_key });
    expectUnresolvedEvidence(await quote());
    for (const change of [
      { status: 'resolved', resolved_at: date },
      { connection_id: await addUnappliedConnection(a) },
      { history: history({ [field]: b.ids.paymentId }) },
      { history: history({ [field]: a.ids.remotePaymentId, payment_id: local }) },
    ]) {
      await row.clone().update({ ...issue, resolved_at: null, ...change });
      expect(success(await quote())).toEqual(before);
    }
    await row.clone().update({ history: history({ [field]: local.toUpperCase() }) });
    expectUnresolvedEvidence(await quote());
    if (a.ids.remotePaymentId !== a.ids.remotePaymentId.toUpperCase()) {
      await row.clone().update({ history: history({ payment_id: a.ids.remotePaymentId.toUpperCase() }) });
      expect(success(await quote())).toEqual(before);
    }
    await row.update({ history: history({ payment_id: a.ids.remotePaymentId }) });
    expectUnresolvedEvidence(await quote());
  });

  it.each([
    ...(['payment', 'payment_return'] as const).flatMap(kind =>
      (['algapay_refund_id', 'refund_id', 'algapay_dispute_id', 'dispute_id'] as const)
        .map(field => [kind, field] as const)),
    ['completed', 'algapay_original_transaction_id'],
    ['reversed', 'algapay_refund_id'],
    ['reversed', 'algapay_dispute_id'],
    ['reversed', 'refund_id'],
  ] as const)('checks %s metadata via %s on both invoices', async (kind, field) => {
    const a = await fixture('snapshot');
    const b = await fixture('snapshot', false, a.ids.connectionId, a.tenant);
    async function identities(owner: typeof a) {
      const win = await recordResolution(owner, 'won', randomUUID(), {
        transactionId: randomUUID(), allocationId: randomUUID(),
      });
      const refund = await owner.settle(3000, 'refund', owner.ids);
      await owner.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId });
      return {
        algapay_original_transaction_id: owner.ids.transactionId,
        algapay_refund_id: refund.refundId,
        refund_id: ` ${refund.refundId}\t`,
        algapay_dispute_id: win.disputeId,
        dispute_id: win.disputeId,
      };
    }
    const claim = await identities(a);
    if (kind !== 'payment') await snapshotReversal(b, 'return');
    const row = kind === 'completed' || kind === 'reversed'
      ? b.db.table('invoice_payments').where({ invoice_id: b.ids.invoiceId, status: kind })
      : b.db.table('algapay_transaction_identities').where({
        connection_id: b.ids.connectionId, transaction_kind: kind,
        ...(kind === 'payment' ? { transaction_id: b.ids.transactionId } : { original_transaction_id: b.ids.transactionId }),
      }).whereNotNull('applied_at');
    const { metadata } = await row.clone().first();
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(47000);
    expect(beforeB.capacity.payment.remaining).toBe(kind === 'payment' ? 50000 : 46000);

    expect(await row.clone().update({ metadata: { ...metadata, [field]: claim[field] } })).toBe(1);
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await row.clone().update({ metadata });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);

    for (const other of [await fixture('snapshot', false, undefined, a.tenant), await fixture('snapshot', false, a.ids.connectionId)]) {
      const isolated = await identities(other);
      const beforeOther = success(await quote(other));
      await row.clone().update({ metadata: { ...metadata, [field]: isolated[field] } });
      expect(success(await quote(other))).toEqual(beforeOther);
      expect(success(await quote(a))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    }
  });

  it('limits applied refund failure metadata claims to refund IDs', async () => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const win = await recordResolution(a, 'won');
    const refund = await a.settle(3000, 'refund', a.ids);
    await a.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId });
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    const failure = randomUUID();
    const metadata = {
      status: 'failed', alga_payment_id: a.ids.paymentId, original_alga_payment_id: a.ids.paymentId,
      dispute_id: win.disputeId, algapay_dispute_id: win.disputeId,
    };
    await b.db.table('algapay_transaction_identities').insert({
      tenant: b.tenant, connection_id: b.ids.connectionId, transaction_id: failure,
      original_transaction_id: b.ids.transactionId, delegation_id: b.delegation,
      transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date, metadata,
    });
    const row = b.db.table('algapay_transaction_identities').where({ transaction_id: failure });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
    await row.clone().update({ metadata: { ...metadata, refund_id: refund.refundId } });
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await row.update({ metadata });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
  });

  it.each(['return', 'dispute'] as const)('checks completed billing ownership for a snapshot %s', async kind => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const { amount, reversal_id } = await snapshotReversal(b, kind);
    const billing = b.db.table('transactions').where({ invoice_id: b.ids.invoiceId, type: 'payment_reversal', status: 'completed' });
    const { metadata } = await billing.clone().first();
    expect(metadata).not.toHaveProperty('algapay_refund_id');
    const quote = (f: typeof a) => f.quote(request('credit', 1000, 0, f.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(50000);
    expect(beforeB.capacity.payment.remaining).toBe(50000 - amount);
    expect(beforeB.capacity.invoice.remaining).toBe(50000);
    const claims = [
      { algapay_original_transaction_id: a.ids.transactionId }, { algapay_payment_id: a.ids.remotePaymentId },
      { algapay_original_payment_id: a.ids.paymentId },
    ];
    for (const claim of claims) {
      await billing.clone().update({ metadata: { ...metadata, ...claim } });
      expectUnresolvedEvidence(await quote(a));
      expectUnresolvedEvidence(await quote(b));
      await billing.clone().update({ metadata });
      expect(success(await quote(a))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    }
    if (kind === 'dispute') {
      const win = await recordResolution(a, 'won', randomUUID());
      const withWin = success(await quote(a));
      expect(metadata.algapay_dispute_id).toBe(reversal_id);
      await billing.clone().update({ metadata: { ...metadata, algapay_dispute_id: win.disputeId } });
      expectUnresolvedEvidence(await quote(a));
      expectUnresolvedEvidence(await quote(b));
      await billing.clone().update({ metadata });
      expect(success(await quote(a))).toEqual(withWin);
      expect(success(await quote(b))).toEqual(beforeB);
    }
  });

  it.each(['original_alga_payment_id', 'algapay_original_payment_id'])(
    'checks %s ownership on verified postings before exclusion', async field => {
      const a = await fixture(25000);
      const sibling = await a.payment(25000);
      const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
      const quote = (f: typeof a) => f.quote(request('credit', 1000, 0, f.itemId));
      const before = success(await quote(a));
      const posting = field === 'original_alga_payment_id'
        ? a.db.table('algapay_transaction_identities').where({ transaction_id: a.ids.transactionId })
        : a.db.table('invoice_payments').where({ payment_id: a.ids.paymentId });
      const { metadata } = await posting.clone().first();
      await posting.clone().update({ metadata: { ...metadata, [field]: sibling.paymentId } });
      expectUnresolvedEvidence(await quote(a));
      await posting.clone().update({ metadata: { ...metadata, [field]: b.ids.paymentId } });
      expectUnresolvedEvidence(await quote(a));
      expectUnresolvedEvidence(await quote(b));
      await posting.update({ metadata });
      expect(success(await quote(a))).toEqual(before);
    },
  );

  it('releases a finalized draft snapshot only after matching staff resolution', async () => {
    const f = await fixture('draft snapshot');
    const invoice = f.db.table('invoices').where({ invoice_id: f.ids.invoiceId });
    const delegation = f.db.table('algapay_invoice_delegations').where({ delegation_id: f.delegation });
    const issue = f.db.table('algapay_reconciliation_discrepancies').where({ transaction_id: f.ids.transactionId });
    const row = await issue.clone().first();
    expect(row).toMatchObject({ conflict_kind: 'non_payable_invoice', status: 'open', event_id: null });
    const { coordination_state } = await delegation.clone().first();
    expect(coordination_state).toMatchObject({ reconciliation_required: true, blocked_reason: 'non_payable_invoice' });
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    expect(await quote()).toMatchObject({ code: 'ineligible_invoice' });
    await invoice.clone().update({ status: 'paid', finalized_at: date });
    expectUnresolvedEvidence(await quote());
    await resolveReview(f.tenant, row.discrepancy_id);
    expect(await delegation.clone().first()).toMatchObject({ coordination_state });
    const restored = success(await quote());
    expect(restored.capacity.payment.remaining).toBe(50000);
    await delegation.clone().update({ coordination_state: {
      ...coordination_state, reconciliation_required: false, blocked_reason: null, pending_action: null,
    } });
    expect(success(await quote())).toEqual(restored);
    await delegation.clone().update({ coordination_state });
    const { history } = await issue.clone().first();
    await issue.clone().update({ allocation_id: randomUUID() });
    expectUnresolvedEvidence(await quote());
    await issue.clone().update({ allocation_id: row.allocation_id, history: JSON.stringify(history.slice(0, -1)) });
    expectUnresolvedEvidence(await quote());
    await issue.clone().update({ history: JSON.stringify([]) });
    expectUnresolvedEvidence(await quote());
    const unrelated = history.map((entry: { action: string; metadata?: Record<string, unknown> }) => entry.action === 'detected'
      ? { ...entry, metadata: { ...entry.metadata, invoice_status: 'sent' } } : entry);
    await issue.clone().update({ history: JSON.stringify(unrelated) });
    expectUnresolvedEvidence(await quote());
    await issue.clone().update({ history: JSON.stringify(history), actual_amount_minor: 49999 });
    expectUnresolvedEvidence(await quote());
    await issue.clone().update({ actual_amount_minor: 50000 });
    const dedupe_key = randomUUID();
    await f.db.table('algapay_reconciliation_discrepancies').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, conflict_kind: 'balance',
      status: 'open', detail: 'Independent conflict', dedupe_key,
    });
    expectUnresolvedEvidence(await quote());
    await f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key }).delete();
    expect(success(await quote())).toEqual(restored);
    for (const change of [
      { blocked_reason: 'reversal_mismatch' }, { blocked_reason: 'unknown' }, { blocked_reason: 'balance' },
      { outside_settlement_mismatches: [{ code: 'outside_payment_overpayment' }] },
    ]) {
      await delegation.clone().update({ coordination_state: { ...coordination_state, ...change } });
      expectUnresolvedEvidence(await quote());
    }
    await delegation.clone().update({ coordination_state });
    expect(success(await quote())).toEqual(restored);
    await invoice.update({ status: 'draft', finalized_at: null });
    expect(await quote()).toMatchObject({ code: 'ineligible_invoice' });
  });

  async function snapshotHold(kind: 'currency' | 'overpayment' | 'balance') {
    const f = await fixture(kind === 'overpayment' ? 40000 : 50000);
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    const before = success(await quote());
    const transaction_id = randomUUID();
    const allocation_id = randomUUID();
    const amount = kind === 'currency' ? 5000 : 60000;
    const timestamp = date.toISOString();
    const payment_id = randomUUID();
    const request_id = randomUUID();
    const customer_reference = randomUUID();
    const replay = (paymentId = payment_id) => reconcileSnapshot(f, { reversals: [], transactions: [{
      transaction_id, allocation_id, payment_id: paymentId, external_reference: f.ids.invoiceId,
      request_id, customer_reference, revision: 1, status: 'succeeded', method: 'card',
      amount, net_amount: amount, fee_amount: 0, currency: kind === 'currency' ? 'EUR' : currency,
      created_at: timestamp, updated_at: timestamp, settled_at: timestamp, attempt_id: null, original_transaction_id: null,
      failure_code: null, failure_message: null, return_code: null, return_reason: null,
    }] });
    await replay();
    return { f, quote, before, transaction_id, allocation_id, amount, replay };
  }

  it.each(['currency', 'overpayment', 'balance'] as const)('accepts an identical snapshot after staff resolution of %s', async kind => {
    const { f, quote, before, transaction_id, replay } = await snapshotHold(kind);
    const issue = f.db.table('algapay_reconciliation_discrepancies').where({ transaction_id });
    const { discrepancy_id } = await issue.clone().first();
    expectUnresolvedEvidence(await quote());
    await resolveReview(f.tenant, discrepancy_id);
    const reviewed = success(await quote());
    if (kind === 'currency') expect(reviewed).toEqual(before);
    await replay();
    const row = await issue.clone().first();
    expect(row).toMatchObject({ discrepancy_id, status: 'resolved' });
    if (kind === 'currency') {
      expect(row.history).toMatchObject([
        { action: 'detected' }, { action: 'staff_resolved', actor_id: row.resolved_by }, { action: 'detected' },
      ]);
    }
    expect(success(await quote())).toEqual(reviewed);
  });

  it('blocks contradictory history even when an identical snapshot after staff resolution follows it', async () => {
    const { f, quote, before, transaction_id, replay } = await snapshotHold('currency');
    const issue = f.db.table('algapay_reconciliation_discrepancies').where({ transaction_id });
    const { discrepancy_id } = await issue.clone().first();
    await resolveReview(f.tenant, discrepancy_id);
    await replay();
    await replay();
    expect(success(await quote())).toEqual(before);

    const { history } = await issue.clone().first();
    const [detection, resolution, repeated] = history;
    for (const entries of [
      [detection, { ...resolution, actor_id: randomUUID() }, repeated],
      [resolution, repeated],
      [detection, resolution, { ...repeated, action: 'unknown' }],
      [detection, resolution, { ...repeated, metadata: { ...repeated.metadata, event_id: randomUUID() } }],
    ]) {
      await issue.clone().update({ history: JSON.stringify(entries) });
      expectUnresolvedEvidence(await quote());
    }
    await issue.clone().update({ history: JSON.stringify(history) });
    expect(success(await quote())).toEqual(before);

    await replay(randomUUID());
    expectUnresolvedEvidence(await quote());
    await replay();
    expect(await issue.clone().first()).toMatchObject({ discrepancy_id, status: 'resolved' });
    expectUnresolvedEvidence(await quote());
  });

  it.each(['currency', 'overpayment', 'balance'] as const)('requires matching staff resolution for a snapshot %s hold', async kind => {
    const { f, quote, before, transaction_id, allocation_id, amount } = await snapshotHold(kind);
    const delegation = f.db.table('algapay_invoice_delegations').where({ delegation_id: f.delegation });
    const { coordination_state } = await delegation.clone().first();
    expect(coordination_state).toMatchObject({
      reconciliation_required: true, blocked_reason: kind === 'currency' ? 'currency_mismatch' : kind,
    });
    const issue = f.db.table('algapay_reconciliation_discrepancies').where({ transaction_id });
    const row = await issue.clone().first();
    expect(row).toMatchObject({ conflict_kind: kind, status: 'open', event_id: null, allocation_id });
    expectUnresolvedEvidence(await quote());
    await resolveReview(f.tenant, row.discrepancy_id);
    const txn = f.db.table('algapay_transaction_identities').where({ transaction_id });
    const allocation = f.db.table('algapay_allocation_identities').where({ allocation_id });
    const posted = await txn.clone().first();
    const allocated = await allocation.clone().first();
    if (kind === 'currency') {
      expect(posted).toMatchObject({ transaction_kind: 'payment_quarantined', applied_at: null, first_event_id: null });
      expect(allocated).toMatchObject({ applied_at: null, alga_payment_id: null });
      expect(success(await quote())).toEqual(before);
    } else {
      // A rolled-back savepoint supplies a control with identical financial records.
      const control = await trx.transaction();
      let expected;
      try {
        await tenantDb(control, f.tenant).table('algapay_invoice_delegations').where({ delegation_id: f.delegation })
          .update({ coordination_state: {} });
        expected = success(await quoteAlgaPayAdjustment(control, f.tenant, f.ids, request('credit', 1000, 0, f.itemId)));
      } finally {
        await control.rollback();
      }
      expect(success(await quote())).toEqual(expected);
      const second = { ...f.ids, paymentId: allocated.alga_payment_id, allocationId: allocation_id, transactionId: transaction_id,
        remotePaymentId: posted.metadata.payment_id };
      const capped = success(await f.quote(request('credit', 50000, 0, f.itemId), second));
      expect(capped.capacity.invoice.remaining).toBe(50000);
      expect(capped.capacity.payment.remaining).toBe(amount);
      expect(capped.capacity.maximumGross).toBe(50000);
      // Reserve $10 on the first settlement so the invoice cap binds before the line limit.
      await f.command(1000);
      expect(success(await f.quote(request('credit', 49000, 0, f.itemId), second)).capacity.maximumGross).toBe(49000);
      expect(await f.quote(request('credit', 49001, 0, f.itemId), second)).toMatchObject({ code: 'capacity_exceeded' });
    }
    expect(await delegation.clone().first()).toMatchObject({ coordination_state });
    expect(await txn.first()).toEqual(posted);
    expect(await allocation.first()).toEqual(allocated);
    const restored = success(await quote());
    const { history } = await issue.clone().first();
    await issue.clone().update({ allocation_id: randomUUID() });
    expectUnresolvedEvidence(await quote());
    await issue.clone().update({ allocation_id: row.allocation_id, history: JSON.stringify(history.slice(0, -1)) });
    expectUnresolvedEvidence(await quote());
    await issue.clone().update({ history: JSON.stringify([]) });
    expectUnresolvedEvidence(await quote());
    await issue.clone().update({ history: JSON.stringify(history) });
    await issue.clone().update({ actual_amount_minor: amount + 1 });
    expectUnresolvedEvidence(await quote());
    await issue.clone().update({ actual_amount_minor: amount });
    expect(success(await quote())).toEqual(restored);
    await f.db.table('algapay_reconciliation_discrepancies').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, conflict_kind: 'balance',
      status: 'open', detail: 'Independent conflict', dedupe_key: randomUUID(),
    });
    expectUnresolvedEvidence(await quote());
  });

  it.each([false, true])('accepts snapshot replay of a reviewed inbox currency mismatch (processing first: %s)', async processingFirst => {
    const f = await fixture();
    const { tenant, ids: { connectionId, invoiceId } } = f;
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    const before = success(await quote());
    const { ALGAPAY_SCHEMA_VERSION } = await import('@alga-psa/shared/lib/algapay');
    const { registerAlgaPayMoneyPostingHandlers } = await import('@alga-psa/billing/services/algapay/moneyPostingHandlers');
    const { createAlgaPaySyncHandlerRegistry } = await import('@alga-psa/billing/services/algapay/syncRegistryCore');
    const { createKnexAlgaPaySyncTx } = await import('@alga-psa/billing/services/algapay/syncStore');
    const registry = registerAlgaPayMoneyPostingHandlers(createAlgaPaySyncHandlerRegistry());
    const timestamp = date.toISOString();
    const request_id = randomUUID();
    const successId = randomUUID();
    const payload = {
      payment_id: randomUUID(), transaction_id: randomUUID(), allocation_id: randomUUID(), attempt_id: randomUUID(),
      method: 'ach_debit', amount: 5000, net_amount: 5000, fee_amount: 0, currency: 'EUR', original_transaction_id: null,
    } as const;
    async function post(type: 'payment.processing' | 'payment.succeeded') {
      const processing = type === 'payment.processing';
      const event_id = processing ? randomUUID() : successId;
      const sequence = processing ? 1 : 2;
      const inbox = { tenant, connection_id: connectionId, event_id };
      await f.db.table('algapay_event_inbox').insert({
        ...inbox, event_type: type, status: 'received', sequence, schema_version: 1,
        occurred_at: date, external_reference: invoiceId, request_id, payload,
      });
      const outcome = await registry.resolveEventHandler(type)!({
        tenant, connectionId, tx: createKnexAlgaPaySyncTx(trx), clock: () => date, rootKnex: conn,
        event: { event_id, type, sequence, schema_version: ALGAPAY_SCHEMA_VERSION, occurred_at: timestamp,
          external_reference: invoiceId, request_id, revision: 1, payload },
      });
      expect(outcome).toMatchObject(processing ? { status: 'applied' }
        : { status: 'quarantined', discrepancyCode: 'currency_mismatch' });
      await f.db.table('algapay_event_inbox').where(inbox).update({ status: processing ? 'applied' : 'quarantined' });
    }
    if (processingFirst) await post('payment.processing');
    await post('payment.succeeded');
    const issue = f.db.table('algapay_reconciliation_discrepancies').where({ transaction_id: payload.transaction_id });
    const { discrepancy_id } = await issue.clone().first();
    expectUnresolvedEvidence(await quote());
    await resolveReview(tenant, discrepancy_id);
    expect(success(await quote())).toEqual(before);
    await reconcileSnapshot(f, { reversals: [], transactions: [{
      ...payload, external_reference: invoiceId, request_id, customer_reference: randomUUID(), revision: 1,
      status: 'succeeded', created_at: timestamp, updated_at: timestamp, settled_at: timestamp,
      failure_code: null, failure_message: null, return_code: null, return_reason: null,
    }] });
    const row = await issue.clone().first();
    expect(row).toMatchObject({
      discrepancy_id, status: 'resolved', event_id: successId,
      history: [
        { action: 'detected', metadata: { event_id: successId, payment_id: payload.payment_id } },
        { action: 'staff_resolved', actor_id: row.resolved_by },
        { action: 'detected', metadata: { event_id: null, payment_id: payload.payment_id } },
      ],
    });
    expect(success(await quote())).toEqual(before);

    const [detected, resolution, snapshot] = row.history;
    for (const entries of [
      [detected, resolution, { ...snapshot, metadata: { ...snapshot.metadata, payment_id: randomUUID() } }],
      [detected, resolution, { ...snapshot, metadata: { ...snapshot.metadata, event_id: randomUUID() } }],
      [detected, resolution, { ...snapshot, metadata: { payment_id: payload.payment_id } }],
      [detected, { ...resolution, actor_id: randomUUID() }, snapshot],
    ]) {
      await issue.clone().update({ history: JSON.stringify(entries) });
      expectUnresolvedEvidence(await quote());
    }
    await issue.clone().update({ history: JSON.stringify(row.history) });
    expect(success(await quote())).toEqual(before);
  });

  it.each([false, true])('releases only the staff-resolved currency quarantine (processing first: %s)', async processingFirst => {
    const f = await fixture();
    const quote = () => f.quote(request('credit', 50000, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(50000);
    const tenant = f.tenant;
    const connection = { tenant, connection_id: f.ids.connectionId };
    const event_id = randomUUID();
    const payment_id = randomUUID();
    const transaction_id = randomUUID();
    const allocation_id = randomUUID();
    const delegation_id = f.delegation;
    const invoice_id = f.ids.invoiceId;
    const payload = { payment_id, transaction_id, allocation_id, amount: 5000, currency: 'EUR' };
    const processingId = randomUUID();
    if (processingFirst) {
      await f.db.table('algapay_event_inbox').insert({
        ...connection, event_id: processingId, event_type: 'payment.processing', status: 'applied',
        sequence: 1, schema_version: 1, occurred_at: date, applied_at: date, external_reference: invoice_id, payload,
      });
    }
    const coordination_state = {
      reconciliation_required: true, blocked_reason: 'currency_mismatch', pending_payment: null,
      pending_action: 'reconciliation_required', last_reconciled_at: date.toISOString(),
    };
    const delegation = f.db.table('algapay_invoice_delegations').where({ delegation_id });
    await delegation.clone().update({ coordination_state });
    await f.db.table('algapay_event_inbox').insert({
      ...connection, event_id, event_type: 'payment.succeeded', status: 'quarantined',
      sequence: 2, schema_version: 1, occurred_at: date, external_reference: invoice_id, payload,
    });
    const identity = { ...connection, transaction_id, amount_minor: 5000, currency_code: 'EUR', applied_at: null };
    await f.db.table('algapay_transaction_identities').insert({
      ...identity, delegation_id, transaction_kind: 'payment_quarantined', first_event_id: processingFirst ? processingId : event_id,
      metadata: {
        payment_id, ...(processingFirst ? { method: 'ach', status: 'processing' } : { method: 'card' }),
        quarantine_reason: 'currency_mismatch',
      },
    });
    await f.db.table('algapay_allocation_identities').insert({ ...identity, allocation_id, invoice_id });
    const [{ discrepancy_id }] = await f.db.table('algapay_reconciliation_discrepancies').insert({
      ...connection, event_id, transaction_id, allocation_id, invoice_id, delegation_id,
      conflict_kind: 'currency', status: 'open', detail: 'Currency mismatch', dedupe_key: `currency:${transaction_id}`,
      expected_currency: currency, actual_currency: 'EUR', actual_amount_minor: 5000,
      history: JSON.stringify([{ action: 'detected', at: date, metadata: { event_id, payment_id } }]),
    }).returning('discrepancy_id');
    expectUnresolvedEvidence(await quote());

    await resolveReview(tenant, discrepancy_id);
    expect(await delegation.clone().first()).toMatchObject({ coordination_state });
    expect(await f.db.table('algapay_event_inbox').where({ event_id }).first()).toMatchObject({ status: 'quarantined' });
    expect(success(await quote())).toEqual(before);
    if (processingFirst) {
      const event = f.db.table('algapay_event_inbox').where({ event_id });
      for (const field of ['transaction_id', 'allocation_id', 'payment_id']) {
        await event.clone().update({ payload: { ...payload, [field]: randomUUID() } });
        expectUnresolvedEvidence(await quote());
      }
      await event.update({ payload });
      expect(success(await quote())).toEqual(before);
    }
    await quarantineRefund(tenant, f.ids.connectionId, invoice_id, 3);
    expectUnresolvedEvidence(await quote());
  });

  it.each(['transaction', 'negative payment'])('blocks both invoices for a return claiming another local payment on the %s', async store => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const reversal = await b.settle(4000, 'payment_return', b.ids);
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const transaction = b.db.table('algapay_transaction_identities').where({ transaction_id: reversal.transactionId });
    const payment = b.db.table('invoice_payments').where({ payment_id: reversal.paymentId });
    const setOwner = async (id: string) => {
      await transaction.clone().update({ metadata: trx.raw("metadata || jsonb_build_object('original_alga_payment_id', ?::text)",
        [store === 'transaction' ? id : b.ids.paymentId]) });
      await payment.clone().update({ metadata: trx.raw("metadata || jsonb_build_object('algapay_original_payment_id', ?::text)",
        [store === 'negative payment' ? id : b.ids.paymentId]) });
    };
    await setOwner(b.ids.paymentId);
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(50000);
    expect(beforeB.capacity.payment.remaining).toBe(46000);
    await setOwner(a.ids.paymentId);
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    for (const other of [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)]) {
      const isolated = success(await quote(other));
      await setOwner(other.ids.paymentId);
      expect(success(await quote(other))).toEqual(isolated);
    }
    await setOwner(a.ids.remotePaymentId);
    expect(success(await quote(a))).toEqual(beforeA);
    await setOwner(b.ids.paymentId);
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
  });

  it('checks partial billing against a command without using its refund ID for financial attribution', async () => {
    const f = await fixture();
    const refund = await f.settle(4000, 'refund', f.ids);
    await f.db.table('algapay_transaction_identities').where({ transaction_id: refund.transactionId })
      .update({ metadata: { payment_id: f.ids.remotePaymentId, alga_payment_id: refund.paymentId } });
    const command = await f.command(4000, 'succeeded', { remote_transaction_id: refund.transactionId });
    await f.command(4000, 'succeeded', { remote_refund_id: refund.refundId });
    const { transaction, metadata } = await recordRefundBillingTransaction(f, refund, f.ids, 4000);
    const billing = f.db.table('transactions').where({ transaction_id: transaction });
    const partial = { ...metadata, algapay_allocation_id: undefined };
    await billing.clone().update({ metadata: partial });
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    expect(success(await quote()).capacity.payment.legacyPending).toBe(4000);
    const outbox = f.db.table('algapay_command_outbox').where({ command_id: command });
    const { payload } = await outbox.clone().first();
    await outbox.update({ payload: { ...payload, remote_refund_id: refund.refundId } });
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(46000);
    await billing.clone().update({ metadata: { ...partial, algapay_refund_id: randomUUID() } });
    expectUnresolvedEvidence(await quote());
    await billing.update({ metadata: partial });
    expect(success(await quote())).toEqual(before);
  });

  it.each(['transaction first', 'refund first'])('counts a legacy billing-only refund once (%s)', async order => {
    const f = await fixture();
    const refund = await f.settle(3000, 'refund', f.ids);
    const posting = f.db.table('algapay_transaction_identities').where({ transaction_id: refund.transactionId });
    const metadata = { payment_id: f.ids.remotePaymentId, alga_payment_id: refund.paymentId };
    await posting.clone().update({ metadata });
    const txnOnly = { remote_transaction_id: refund.transactionId };
    const refundOnly = { remote_refund_id: refund.refundId };
    for (const remote of order === 'transaction first' ? [txnOnly, refundOnly] : [refundOnly, txnOnly]) {
      await f.command(3000, 'succeeded', remote);
    }
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    const unposted = success(await quote());
    expect(unposted.capacity.payment.legacyPending).toBe(3000);
    const billing = await recordRefundBillingTransaction(f, refund, f.ids, 3000);
    const row = f.db.table('transactions').where({ transaction_id: billing.transaction });
    for (const field of ['algapay_connection_id', 'algapay_transaction_id', 'algapay_allocation_id']) {
      await row.clone().update({ metadata: { ...billing.metadata, [field]: randomUUID() } });
      if (field === 'algapay_connection_id') expect(success(await quote())).toEqual(unposted);
      else expectUnresolvedEvidence(await quote());
    }
    await row.clone().update({ metadata: { ...billing.metadata, algapay_refund_id: ` ${refund.refundId}\t` } });
    const before = success(await quote());
    expect(before.capacity.payment).toMatchObject({
      original: 50000, reversed: 3000, successful: 3000, pending: 0, legacyPending: 0, remaining: 47000,
    });
    // An independent reference on the same posting makes a different billing ID contradictory.
    await posting.clone().update({ metadata: { ...metadata, refund_id: refund.refundId } });
    await row.clone().update({ metadata: { ...billing.metadata, algapay_refund_id: randomUUID() } });
    expectUnresolvedEvidence(await quote());
    await row.update({ metadata: billing.metadata });
    await posting.update({ metadata });
    expect(success(await quote())).toEqual(before);
  });

  it.each([
    { field: 'algapay_original_payment_id', identity: 'paymentId' },
    { field: 'algapay_original_transaction_id', identity: 'transactionId' },
    { field: 'algapay_payment_id', identity: 'remotePaymentId' },
  ] as const)('blocks both invoices when a legacy billing refund claims another settlement via $field', async ({ field, identity }) => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const refund = await b.settle(3000, 'refund', b.ids);
    await b.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId });
    const { transaction, metadata } = await recordRefundBillingTransaction(b, refund, b.ids, 3000);
    const billing = b.db.table('transactions').where({ transaction_id: transaction });
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(50000);
    expect(beforeB.capacity.payment.remaining).toBe(47000);

    const separate = [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)];
    for (const algapay_refund_id of [metadata.algapay_refund_id, undefined]) {
      const original = { ...metadata, algapay_refund_id };
      for (const algapay_allocation_id of [metadata.algapay_allocation_id, undefined]) {
        const consistent = { ...original, algapay_allocation_id };
        await billing.clone().update({ metadata: consistent });
        expect(success(await quote(a))).toEqual(beforeA);
        expect(success(await quote(b))).toEqual(beforeB);
        await billing.clone().update({ metadata: { ...consistent, [field]: a.ids[identity] } });
        expectUnresolvedEvidence(await quote(a));
        expectUnresolvedEvidence(await quote(b));
        await billing.clone().update({ metadata: consistent });
        expect(success(await quote(a))).toEqual(beforeA);
        expect(success(await quote(b))).toEqual(beforeB);
      }

      await billing.clone().update({ metadata: { ...original, algapay_allocation_id: randomUUID() } });
      expect(success(await quote(a))).toEqual(beforeA);
      expectUnresolvedEvidence(await quote(b));
      for (const other of separate) {
        const isolated = success(await quote(other));
        await billing.clone().update({ metadata: { ...original, algapay_allocation_id: randomUUID(), [field]: other.ids[identity] } });
        expect(success(await quote(other))).toEqual(isolated);
        expect(success(await quote(a))).toEqual(beforeA);
      }
      await billing.clone().update({ metadata: original });
      expect(success(await quote(a))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    }
  });

  it('checks a partial billing reversal against foreign failures, negative payments and disputes', async () => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const negative = await a.settle(1000, 'payment_return', a.ids);
    const win = await recordResolution(a, 'won');
    const failure = randomUUID();
    const refundId = randomUUID();
    await a.db.table('algapay_transaction_identities').insert({
      tenant: a.tenant, connection_id: a.ids.connectionId, delegation_id: a.delegation,
      transaction_id: failure, original_transaction_id: a.ids.transactionId, transaction_kind: 'refund_failed',
      amount_minor: 3000, currency_code: currency, applied_at: date, metadata: { refund_id: refundId, status: 'failed' },
    });
    const refund = await b.settle(3000, 'refund', b.ids);
    await b.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId });
    const { transaction, metadata } = await recordRefundBillingTransaction(b, refund, b.ids, 3000);
    const billing = b.db.table('transactions').where({ transaction_id: transaction });
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    for (const claim of [
      { original_alga_payment_id: negative.paymentId },
      { algapay_dispute_id: win.disputeId },
      { algapay_original_transaction_id: failure },
      { algapay_refund_id: ` ${refundId} ` },
    ]) {
      await billing.clone().update({ metadata: { ...metadata, algapay_allocation_id: undefined, ...claim } });
      expectUnresolvedEvidence(await quote(a));
      expectUnresolvedEvidence(await quote(b));
      await billing.clone().update({ metadata });
      expect(success(await quote(a))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    }
  });

  it('blocks sibling quotes when a partial billing reversal claims another negative payment or acknowledgment', async () => {
    const f = await fixture(25000);
    const b = await f.payment(25000);
    const aRefund = await f.settle(3000, 'refund', f.ids);
    const bRefund = await f.settle(3000, 'refund', b);
    await f.command(3000, 'succeeded', { remote_transaction_id: aRefund.transactionId });
    await f.command(3000, 'succeeded', { remote_transaction_id: bRefund.transactionId }, b);
    const remote = randomUUID();
    await f.command(1000, 'succeeded', { remote_refund_id: remote });
    const { transaction, metadata } = await recordRefundBillingTransaction(f, bRefund, b, 3000);
    const billing = f.db.table('transactions').where({ transaction_id: transaction });
    const quote = (source: FixtureSettlement) => f.quote(request('credit', 1000, 0, f.itemId), source);
    const beforeA = success(await quote(f.ids));
    const beforeB = success(await quote(b));
    for (const claim of [
      { algapay_original_payment_id: aRefund.paymentId },
      { original_alga_payment_id: aRefund.paymentId },
      { algapay_refund_id: remote },
      { algapay_original_transaction_id: f.ids.transactionId },
      { algapay_payment_id: f.ids.remotePaymentId },
    ]) {
      await billing.clone().update({ metadata: { ...metadata, algapay_allocation_id: undefined, ...claim } });
      expectUnresolvedEvidence(await quote(f.ids));
      expectUnresolvedEvidence(await quote(b));
      await billing.clone().update({ metadata });
      expect(success(await quote(f.ids))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    }
  });

  it('checks completed billing refund ownership independently of financial attribution', async () => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const refund = await b.settle(3000, 'refund', b.ids);
    await b.db.table('algapay_transaction_identities').where({ transaction_id: refund.transactionId })
      .update({ metadata: { payment_id: b.ids.remotePaymentId, alga_payment_id: refund.paymentId } });
    await b.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId });
    await a.command(3000, 'succeeded', { remote_refund_id: refund.refundId });
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    const { transaction, metadata } = await recordRefundBillingTransaction(b, refund, b.ids, 3000);
    const billing = b.db.table('transactions').where({ transaction_id: transaction });
    // A direct refund claim conflicts even if the billing row is failed.
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await billing.clone().update({ status: 'failed' });
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await billing.clone().update({ status: 'completed', metadata: { ...metadata, algapay_connection_id: randomUUID() } });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
    await billing.update({ metadata: { ...metadata, algapay_refund_id: randomUUID() } });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
  });

  it('keeps distinct case-sensitive transaction IDs when grouping legacy refunds', async () => {
    const f = await fixture();
    const req = request('credit', 1000, 0, f.itemId);
    await f.command(3000, 'succeeded', { remote_transaction_id: 'Refund-Txn' });
    await f.command(2000, 'succeeded', { remote_transaction_id: 'refund-txn' });
    expect(success(await f.quote(req)).capacity.payment).toMatchObject({
      reversed: 0, legacyPending: 5000, pending: 5000, remaining: 45000,
    });
  });

  it.each([
    { refundIdOn: 'transaction', commandRefundId: false },
    { refundIdOn: 'negative payment', commandRefundId: false },
    { refundIdOn: 'negative payment', commandRefundId: true },
  ])(
    'rejects conflicting refund outcomes (ID on $refundIdOn, command supplies ID: $commandRefundId)',
    async ({ refundIdOn, commandRefundId }) => {
      const f = await fixture();
      const refund = await f.settle(3000, 'refund', f.ids);
      const transactions = f.db.table('algapay_transaction_identities');
      if (refundIdOn === 'negative payment') {
        await transactions.clone().where({ transaction_id: refund.transactionId })
          .update({ metadata: { payment_id: f.ids.remotePaymentId, alga_payment_id: refund.paymentId } });
        await f.db.table('invoice_payments').where({ payment_id: refund.paymentId }).update({
          metadata: trx.raw("metadata || jsonb_build_object('algapay_refund_id', ?::text)", [refund.refundId]),
        });
      }
      await f.command(3000, 'succeeded', {
        remote_transaction_id: refund.transactionId,
        ...(commandRefundId ? { remote_refund_id: refund.refundId } : {}),
      });
      const req = request('credit', 1000, 0, f.itemId);
      const before = success(await f.quote(req));
      expect(before.capacity.payment).toMatchObject({ reversed: 3000, legacyPending: 0, pending: 0, remaining: 47000 });

      const failureId = randomUUID();
      const metadata = { payment_id: f.ids.remotePaymentId, status: 'failed', refund_id: refund.refundId };
      await transactions.clone().insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
        transaction_id: failureId, original_transaction_id: f.ids.transactionId,
        transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date, metadata,
      });
      const conflict = await f.quote(req);
      expect.soft(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
      expect.soft(conflict).not.toHaveProperty('quote');

      await transactions.where({ transaction_id: failureId }).update({ metadata: { ...metadata, refund_id: randomUUID() } });
      expect(success(await f.quote(req))).toEqual(before);
    },
  );

  it('groups padded legacy refund aliases and preserves case-sensitive refund IDs', async () => {
    const f = await fixture();
    const req = request('credit', 1000, 0, f.itemId);
    await f.command(3000, 'succeeded', { remote_refund_id: ' Refund-A ' });
    await f.command(3000, 'succeeded', { remote_refund_id: 'Refund-A' });
    await f.command(2000, 'succeeded', { remote_refund_id: 'refund-a' });
    expect(success(await f.quote(req)).capacity.payment).toEqual({
      original: 50000, reversed: 0, issuedCredit: 0, reserved: 0,
      legacyPending: 5000, successful: 0, pending: 5000, remaining: 45000,
    });
  });

  it('accepts the same refund ID with padding on either posting record', async () => {
    const f = await fixture();
    const refund = await f.settle(3000, 'refund', f.ids);
    await f.db.table('invoice_payments').where({ payment_id: refund.paymentId }).update({
      metadata: trx.raw("metadata || jsonb_build_object('refund_id', ?::text)", [` ${refund.refundId} `]),
    });
    await f.command(3000, 'succeeded', { remote_refund_id: refund.refundId });
    const quote = success(await f.quote(request('credit', 1000, 0, f.itemId)));
    expect(quote.capacity.payment).toEqual({
      original: 50000, reversed: 3000, issuedCredit: 0, reserved: 0,
      legacyPending: 0, successful: 3000, pending: 0, remaining: 47000,
    });
  });

  it('rejects different refund IDs on the transaction and negative payment', async () => {
    const f = await fixture();
    const refund = await f.settle(3000, 'refund', f.ids);
    await f.command(3000, 'succeeded', { remote_refund_id: refund.refundId });
    const req = request('credit', 1000, 0, f.itemId);
    const payment = f.db.table('invoice_payments').where({ payment_id: refund.paymentId });
    await payment.clone().update({
      metadata: trx.raw("metadata || jsonb_build_object('refund_id', ?::text)", [refund.refundId]),
    });
    expect(success(await f.quote(req)).capacity.payment).toMatchObject({ reversed: 3000, pending: 0, remaining: 47000 });

    await payment.update({
      metadata: trx.raw("metadata || jsonb_build_object('refund_id', ?::text)", [randomUUID()]),
    });
    const result = await f.quote(req);
    expect(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect(result).not.toHaveProperty('quote');
  });

  it('rejects a command-correlated refund whose negative payment names another settlement', async () => {
    const f = await fixture();
    const other = await f.payment(5000);
    const refund = await f.settle(3000, 'refund', f.ids);
    await f.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId, remote_refund_id: refund.refundId });
    const payment = f.db.table('invoice_payments').where({ payment_id: refund.paymentId });
    const { metadata } = await payment.clone().first();
    const req = request('credit', 1000, 0, f.itemId);

    expect(success(await f.quote(req)).capacity.payment).toMatchObject({ reversed: 3000, pending: 0, remaining: 47000 });
    await payment.update({ metadata: { ...metadata, algapay_payment_id: other.remotePaymentId } });
    expect(await f.quote(req)).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
  });

  it.each(['both', 'refund only', 'transaction only', 'distinct', 'other connection', 'other tenant'] as const)(
    'checks acknowledgment ownership against another invoice’s posted refund (%s)', async evidence => {
      const a = await fixture();
      const b = await fixture(50000, false, evidence === 'other connection' ? undefined : a.ids.connectionId,
        evidence === 'other tenant' ? undefined : a.tenant);
      const refund = await b.settle(3000, 'refund', b.ids);
      await linkRepayment(b, refund, 3000);
      const quoteA = () => a.quote(request('credit', 47000, 0, a.itemId));
      const quoteB = () => b.quote(request('credit', 47000, 0, b.itemId));
      const beforeB = success(await quoteB());
      expect(beforeB.capacity.payment).toMatchObject({ reversed: 3000, pending: 0, remaining: 47000 });
      const collision = ['both', 'refund only', 'transaction only'].includes(evidence);
      const refundId = evidence === 'distinct' ? randomUUID() : refund.refundId;
      const transactionId = evidence === 'distinct' ? randomUUID() : refund.transactionId;
      const commandId = await a.command(3000, 'succeeded', {
        remote_refund_id: collision ? refundId.toUpperCase() : refundId,
        remote_transaction_id: collision ? transactionId.toUpperCase() : transactionId,
      });
      const beforeA = success(await quoteA());
      expect(beforeA.capacity.payment).toMatchObject({ reversed: 0, pending: 3000, remaining: 47000 });
      expect(success(await quoteB())).toEqual(beforeB);

      const command = a.db.table('algapay_command_outbox').where({ command_id: commandId });
      const { payload } = await command.clone().first();
      await command.clone().update({ payload: {
        ...payload,
        remote_refund_id: evidence === 'transaction only' ? undefined : ` ${refundId}\t`,
        remote_transaction_id: evidence === 'refund only' ? undefined : ` ${transactionId}\t`,
      } });
      if (collision) {
        expectUnresolvedEvidence(await quoteA());
        expectUnresolvedEvidence(await quoteB());
        // A second, distinct reference cannot disprove the matching one.
        if (evidence !== 'both') {
          await command.clone().update({ payload: {
            ...payload,
            remote_refund_id: evidence === 'refund only' ? refundId : randomUUID(),
            remote_transaction_id: evidence === 'transaction only' ? transactionId : randomUUID(),
          } });
          expectUnresolvedEvidence(await quoteA());
          expectUnresolvedEvidence(await quoteB());
        }
        await command.update({ payload });
      }
      expect(success(await quoteA())).toEqual(beforeA);
      expect(success(await quoteB())).toEqual(beforeB);
    },
  );

  it.each(['remote_transaction_id', 'remote_refund_id'] as const)(
    'checks a %s-only claim for a different amount', async field => {
      const a = await fixture();
      const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
      const refund = await b.settle(3000, 'refund', b.ids);
      await linkRepayment(b, refund, 3000);
      const reference = field === 'remote_refund_id' ? refund.refundId : refund.transactionId;
      const commandId = await a.command(3100, 'succeeded', { [field]: reference.toUpperCase() });
      const command = a.db.table('algapay_command_outbox').where({ command_id: commandId });
      const { payload } = await command.clone().first();
      const quoteA = () => a.quote(request('credit', 46900, 0, a.itemId));
      const quoteB = () => b.quote(request('credit', 47000, 0, b.itemId));
      const beforeA = success(await quoteA());
      const beforeB = success(await quoteB());
      expect(beforeA.capacity.payment).toMatchObject({ original: 50000, reversed: 0, pending: 3100, remaining: 46900 });
      expect(beforeB.capacity.payment).toMatchObject({ original: 50000, reversed: 3000, pending: 0, remaining: 47000 });

      await command.clone().update({ payload: { ...payload, [field]: ` ${reference}\t` } });
      expectUnresolvedEvidence(await quoteA());
      expectUnresolvedEvidence(await quoteB());
      await command.update({ payload });
      expect(success(await quoteA())).toEqual(beforeA);
      expect(success(await quoteB())).toEqual(beforeB);

      for (const other of [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)]) {
        await other.command(3100, 'succeeded', { [field]: reference });
        await other.command(3100, 'succeeded', { [field]: payload[field] });
        expect(success(await quoteA())).toEqual(beforeA);
        expect(success(await quoteB())).toEqual(beforeB);
      }
    },
  );

  it.each(['remote_refund_id', 'remote_transaction_id'] as const)(
    'checks unposted acknowledgments sharing %s', async field => {
      const a = await fixture();
      const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
      const ids = { remote_refund_id: 'Refund-A', remote_transaction_id: 'Transaction-B' };
      await b.command(3000, 'succeeded', ids);
      const commandId = await a.command(3000, 'succeeded', {
        remote_refund_id: ids.remote_refund_id.toLowerCase(),
        remote_transaction_id: ids.remote_transaction_id.toLowerCase(),
      });
      const command = a.db.table('algapay_command_outbox').where({ command_id: commandId });
      const { payload } = await command.clone().first();
      const quoteA = () => a.quote(request('credit', 47000, 0, a.itemId));
      const quoteB = () => b.quote(request('credit', 47000, 0, b.itemId));
      const beforeA = success(await quoteA());
      const beforeB = success(await quoteB());
      for (const quote of [beforeA, beforeB]) {
        expect(quote.capacity.payment).toMatchObject({ original: 50000, reversed: 0, pending: 3000, remaining: 47000 });
      }

      // Equal text in opposite identifier fields does not establish shared ownership.
      await command.clone().update({ payload: {
        ...payload, remote_refund_id: ids.remote_transaction_id, remote_transaction_id: ids.remote_refund_id,
      } });
      expect(success(await quoteA()).capacity).toEqual(beforeA.capacity);
      expect(success(await quoteB())).toEqual(beforeB);

      await command.clone().update({ payload: { ...payload, [field]: `\u00a0${ids[field]}\t` } });
      expectUnresolvedEvidence(await quoteB());
      expectUnresolvedEvidence(await quoteA());
      await command.update({ payload });
      expect(success(await quoteA())).toEqual(beforeA);
      expect(success(await quoteB())).toEqual(beforeB);

      for (const other of [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)]) {
        await other.command(3000, 'succeeded', ids);
        await other.command(3000, 'succeeded', {
          remote_refund_id: payload.remote_refund_id, remote_transaction_id: payload.remote_transaction_id,
        });
        expect(success(await quoteA())).toEqual(beforeA);
        expect(success(await quoteB())).toEqual(beforeB);
      }
    },
  );

  it.each([
    'algapay_transaction_id', 'algapay_original_transaction_id', 'algapay_allocation_id',
    'loss transaction', 'loss payment',
  ] as const)('checks cross-invoice ownership on a reversal (%s)', async field => {
    const a = await fixture();
    const req = request('credit', 1000, 0, a.itemId);
    const dispute = field === 'loss transaction' || field === 'loss payment';
    const win = dispute ? await recordResolution(a, 'won') : undefined;
    const before = success(await a.quote(req));
    for (const isolated of [true, false]) {
      const b = await fixture(50000, false, isolated ? undefined : a.ids.connectionId, a.tenant);
      const reversal = dispute ? await recordResolution(b, 'lost', 'other-dispute')
        : await b.settle(4000, 'payment_return', b.ids);
      const quoteB = () => b.quote(request('credit', 1000, 0, b.itemId));
      const beforeB = success(await quoteB());
      expect(success(await a.quote(req))).toEqual(before);
      const transaction = b.db.table('algapay_transaction_identities')
        .where({ connection_id: b.ids.connectionId, transaction_id: reversal.transactionId });
      const posting = await transaction.clone().first();
      const target = field === 'loss transaction' ? transaction : b.db.table('invoice_payments')
        .where({ payment_id: posting.metadata.alga_payment_id });
      const { metadata } = await target.clone().first();
      const claim = win ? { algapay_dispute_id: win.disputeId }
        : { [field]: field === 'algapay_allocation_id' ? a.ids.allocationId : a.ids.transactionId };
      await target.clone().update({ metadata: { ...metadata, ...claim } });
      expectUnresolvedEvidence(await quoteB());
      if (isolated) expect(success(await a.quote(req))).toEqual(before);
      else expectUnresolvedEvidence(await a.quote(req));
      await target.update({ metadata });
      expect(success(await a.quote(req))).toEqual(before);
      expect(success(await quoteB())).toEqual(beforeB);
    }
  });

  it.each(['payment', 'return', 'win'])('checks a command claiming another invoice’s %s transaction', async kind => {
    const a = await fixture();
    const commandId = await a.command(3000, 'succeeded', { remote_transaction_id: randomUUID() });
    const command = a.db.table('algapay_command_outbox').where({ command_id: commandId });
    const { payload } = await command.clone().first();
    const quoteA = () => a.quote(request('credit', 47000, 0, a.itemId));
    const before = success(await quoteA());
    expect(before.capacity.payment.remaining).toBe(47000);
    for (const isolated of [true, false]) {
      const b = await fixture(50000, false, isolated ? undefined : a.ids.connectionId, a.tenant);
      const posting = kind === 'win' ? await recordResolution(b, 'won')
        : kind === 'return' ? await b.settle(4000, 'payment_return', b.ids) : b.ids;
      const quoteB = () => b.quote(request('credit', 1000, 0, b.itemId));
      const beforeB = success(await quoteB());
      await command.clone().update({ payload: { ...payload, remote_transaction_id: posting.transactionId } });
      if (isolated) {
        expect(success(await quoteA()).capacity.payment.remaining).toBe(47000);
        expect(success(await quoteB())).toEqual(beforeB);
      } else {
        expectUnresolvedEvidence(await quoteA());
        expectUnresolvedEvidence(await quoteB());
      }
      await command.clone().update({ payload });
      expect(success(await quoteA())).toEqual(before);
      expect(success(await quoteB())).toEqual(beforeB);
    }
  });

  it.each(['currency_code', 'payment_id', 'delegation_id'] as const)(
    'rejects a command-free applied refund failure with conflicting %s', async field => {
      const f = await fixture();
      const other = await fixture(50000, false, f.ids.connectionId, f.tenant);
      const quote = () => f.quote(request('credit', 50000, 0, f.itemId));
      const before = success(await quote());
      expect(before.capacity.payment.remaining).toBe(50000);

      const transactionId = randomUUID();
      const metadata = await applyRefundFailure(f, transactionId, randomUUID());
      const failure = f.db.table('algapay_transaction_identities')
        .where({ connection_id: f.ids.connectionId, transaction_id: transactionId });
      expect(success(await quote())).toEqual(before);

      const conflicts = {
        currency_code: { currency_code: 'EUR' },
        payment_id: { metadata: { ...metadata, payment_id: other.ids.remotePaymentId } },
        delegation_id: { delegation_id: other.delegation },
      };
      await failure.clone().update(conflicts[field]);
      expectUnresolvedEvidence(await quote());
      await failure.update({ currency_code: currency, metadata, delegation_id: f.delegation });
      expect(success(await quote())).toEqual(before);
    },
  );

  it('requires consistent status on a command-free applied refund failure', async () => {
    const f = await fixture();
    const req = request('credit', 50000, 0, f.itemId);
    const before = success(await f.quote(req));
    const transactionId = randomUUID();
    const metadata = await applyRefundFailure(f, transactionId);
    const failure = f.db.table('algapay_transaction_identities').where({ transaction_id: transactionId });
    await failure.clone().update({ delegation_id: null });
    expect(success(await f.quote(req))).toEqual(before);
    await failure.clone().update({ metadata: { ...metadata, status: 'succeeded' } });
    expectUnresolvedEvidence(await f.quote(req));
    await failure.clone().update({ metadata });
    expect(success(await f.quote(req))).toEqual(before);
    await failure.update({ metadata: {} });
    expect(success(await f.quote(req))).toEqual(before);
  });

  it.each(['request_id', 'payment_id'])('holds received events linked only by %s', async field => {
    const f = await fixture();
    const requestId = 'Request-' + randomUUID();
    await f.db.table('algapay_invoice_delegations').where({ delegation_id: f.delegation })
      .update({ remote_request_id: requestId });
    const quote = () => f.quote(request('credit', 50000, 0, f.itemId));
    const before = success(await quote());
    const eventId = randomUUID();
    const identity = field === 'request_id' ? requestId : f.ids.remotePaymentId;
    const claim = (id: string) => field === 'request_id' ? { request_id: id, payload: {} } : { payload: { payment_id: id } };
    await f.db.table('algapay_event_inbox').insert({
      tenant: f.tenant, connection_id: await addUnappliedConnection(f), event_id: eventId, event_type: 'refund.failed',
      status: 'received', sequence: 1, schema_version: 1, occurred_at: date, ...claim(identity),
    });
    const event = f.db.table('algapay_event_inbox').where({ event_id: eventId });
    expect(success(await quote())).toEqual(before);
    await event.clone().update({ connection_id: f.ids.connectionId, ...claim(randomUUID()) });
    expect(success(await quote())).toEqual(before);
    await event.clone().update(claim(identity));
    expectUnresolvedEvidence(await quote());
    await event.update({ status: 'applied' });
    expect(success(await quote())).toEqual(before);
  });

  for (const status of ['received', 'quarantined']) {
    it(`releases only the ${status} event with its own resolved discrepancy`, async () => {
      const f = await fixture();
      const quote = () => f.quote(request('credit', 50000, 0, f.itemId));
      const before = success(await quote());
      const eventId = randomUUID();
      const event = {
        tenant: f.tenant, connection_id: f.ids.connectionId, event_id: eventId, event_type: 'refund.failed',
        status, sequence: 1, schema_version: 1, occurred_at: date, payload: { transaction_id: f.ids.transactionId },
      };
      await f.db.table('algapay_event_inbox').insert(event);
      expectUnresolvedEvidence(await quote());

      // A resolution may identify the event without repeating its settlement identifiers.
      const resolution = {
        connection_id: f.ids.connectionId, event_id: eventId, dedupe_key: eventId, conflict_kind: 'identity',
        detail: 'Fixture event', status: 'resolved', resolved_at: date,
      };
      const other = await fixture(50000, false, f.ids.connectionId);
      await other.db.table('algapay_reconciliation_discrepancies').insert({ ...resolution, tenant: other.tenant });
      expectUnresolvedEvidence(await quote());
      await f.db.table('algapay_reconciliation_discrepancies').insert({
        ...resolution, tenant: f.tenant, connection_id: await addUnappliedConnection(f),
      });
      expectUnresolvedEvidence(await quote());
      const discrepancy = f.db.table('algapay_reconciliation_discrepancies')
        .where({ connection_id: f.ids.connectionId, dedupe_key: eventId });
      await f.db.table('algapay_reconciliation_discrepancies').insert({
        ...resolution, tenant: f.tenant, event_id: randomUUID(),
      });
      expectUnresolvedEvidence(await quote());
      await discrepancy.clone().update({ event_id: eventId, status: 'open', resolved_at: null });
      expectUnresolvedEvidence(await quote());
      await discrepancy.update({ status: 'resolved', resolved_at: date });
      expect(success(await quote())).toEqual(before);
      await f.db.table('algapay_event_inbox').insert({ ...event, event_id: randomUUID(), sequence: 2 });
      expectUnresolvedEvidence(await quote());
    });

    it.each([
      ['payment.processing', 'transaction_id'],
      ['payout.paid', 'transaction_id'],
      ['payout.failed', 'transaction_id'],
      ['refund.failed', 'payment_ids'],
      ['refund.failed', 'transaction_ids'],
      ['payout.paid', 'payment_ids'],
      ['payout.paid', 'transaction_ids'],
      ['payout.failed', 'payment_ids'],
      ['payout.failed', 'transaction_ids'],
    ])(`ignores ${status} %s linked only by %s`, async (eventType, field) => {
      const f = await fixture();
      const quote = () => f.quote(request('credit', 50000, 0, f.itemId));
      const before = success(await quote());
      const otherConnection = await addUnappliedConnection(f);
      const eventId = randomUUID();
      const identity = field === 'payment_ids' ? f.ids.remotePaymentId : f.ids.transactionId;
      const payload = (id: string) => field === 'transaction_id' ? { transaction_id: id } : {
        payment_ids: [f.ids.paymentId, field === 'payment_ids' ? id : randomUUID()],
        transaction_ids: [randomUUID(), field === 'transaction_ids' ? id : randomUUID()],
      };
      await f.db.table('algapay_event_inbox').insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, event_id: eventId, event_type: eventType,
        status, sequence: 1, schema_version: 1, occurred_at: date, payload: payload(identity),
      });
      const event = f.db.table('algapay_event_inbox').where({ event_id: eventId });
      expect(success(await quote())).toEqual(before);
      await event.clone().update({ payload: payload(randomUUID()) });
      expect(success(await quote())).toEqual(before);
      await event.clone().update({ connection_id: otherConnection, payload: payload(identity) });
      expect(success(await quote())).toEqual(before);
      await event.update({ connection_id: f.ids.connectionId, status: 'applied' });
      expect(success(await quote())).toEqual(before);
    });
  }

  async function recordWinWithOpening(f: Awaited<ReturnType<typeof fixture>>) {
    const win = await recordResolution(f, 'won', randomUUID(), { transactionId: randomUUID(), allocationId: randomUUID() });
    const opening = randomUUID();
    await recordDisputeIdentity(f, win.disputeId, 'opened', opening, win.amount);
    const dispute = f.db.table('algapay_disputes').where({ connection_id: f.ids.connectionId, dispute_id: win.disputeId });
    await dispute.clone().update({ transaction_id: opening, allocation_id: randomUUID(), opened_at: date });
    return { dispute, win };
  }

  it('withholds both invoices when a dispute names another verified win as its original transaction', async () => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const { win } = await recordWinWithOpening(a);
    const { dispute } = await recordWinWithOpening(b);
    const quote = (f: typeof a) => f.quote(request('credit', 50000, 0, f.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(50000);
    expect(beforeB.capacity.payment.remaining).toBe(50000);

    // Leave the applied opening and resolution pointing at B.
    await dispute.clone().update({ original_transaction_id: win.transactionId });
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await dispute.update({ original_transaction_id: b.ids.transactionId });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
  });

  it.each([
    ['transaction_id', 'transaction_id'],
    ['transaction_id', 'resolution_transaction_id'],
    ['resolution_transaction_id', 'transaction_id'],
    ['resolution_transaction_id', 'resolution_transaction_id'],
    ['allocation_id', 'resolution_allocation_id'],
    ['allocation_id', 'allocation_id'],
    ['resolution_allocation_id', 'allocation_id'],
    ['resolution_allocation_id', 'resolution_allocation_id'],
  ] as const)('withholds sibling quotes when a dispute claims %s from another win’s %s', async (field, claimed) => {
    const f = await fixture(25000);
    const sibling = await f.payment(25000);
    const a = await recordWinWithOpening(f);
    const b = await recordWinWithOpening({ ...f, ids: sibling });
    const quote = (source: FixtureSettlement) => f.quote(request('credit', 25000, 0, f.itemId), source);
    const beforeA = success(await quote(f.ids));
    const beforeB = success(await quote(sibling));
    expect(beforeA.capacity.payment.remaining).toBe(25000);
    expect(beforeB.capacity.payment.remaining).toBe(25000);

    const original = await b.dispute.clone().first(field);
    const owner = await a.dispute.first(claimed);
    await b.dispute.clone().update({ [field]: owner[claimed] });
    expectUnresolvedEvidence(await quote(f.ids));
    expectUnresolvedEvidence(await quote(sibling));
    await b.dispute.update(original);
    expect(success(await quote(f.ids))).toEqual(beforeA);
    expect(success(await quote(sibling))).toEqual(beforeB);
  });

  it.each(['applied failure', 'acknowledgment'])(
    'withholds both sibling quotes when a recorded opening claims a refund %s transaction', async kind => {
      const f = await fixture(25000);
      const sibling = await f.payment(25000);
      const refundTxn = 'Refund-Transaction';
      const pending = kind === 'acknowledgment' ? 3000 : 0;
      if (pending) {
        await f.command(pending, 'succeeded', { remote_transaction_id: ` ${refundTxn} ` });
      } else {
        await applyRefundFailure(f, refundTxn);
      }
      const win = await recordResolution({ ...f, ids: sibling }, 'won');
      const dispute = f.db.table('algapay_disputes')
        .where({ connection_id: f.ids.connectionId, dispute_id: win.disputeId });
      // The handler can record an opening without inserting a separate transaction.
      const opening = refundTxn.toLowerCase();
      await dispute.clone().update({ transaction_id: opening, allocation_id: randomUUID(), opened_at: date });
      const quoteA = () => f.quote(request('credit', 25000 - pending, 0, f.itemId));
      const quoteB = () => f.quote(request('credit', 25000, 0, f.itemId), sibling);
      const beforeA = success(await quoteA());
      const beforeB = success(await quoteB());
      expect(beforeA.capacity.payment).toMatchObject({ pending, remaining: 25000 - pending });
      expect(beforeB.capacity.payment).toMatchObject({ pending: 0, remaining: 25000 });

      await dispute.clone().update({ transaction_id: refundTxn });
      expectUnresolvedEvidence(await quoteA());
      expectUnresolvedEvidence(await quoteB());
      await dispute.update({ transaction_id: opening });
      expect(success(await quoteA())).toEqual(beforeA);
      expect(success(await quoteB())).toEqual(beforeB);
    },
  );

  it('checks verified late opening identities against other disputes on the invoice', async () => {
    const f = await fixture(25000);
    const sibling = await f.payment(25000);
    const a = await recordResolution(f, 'won');
    const opening = await recordLateOpening(f, a.disputeId, a.amount);
    const b = await recordWinWithOpening({ ...f, ids: sibling });
    const quote = (source: FixtureSettlement) => f.quote(request('credit', 25000, 0, f.itemId), source);
    const beforeA = success(await quote(f.ids));
    const beforeB = success(await quote(sibling));
    const late = f.db.table('algapay_reconciliation_discrepancies')
      .where({ connection_id: f.ids.connectionId, dedupe_key: `dispute:${a.disputeId}` });

    expect(beforeA.capacity.payment.remaining).toBe(25000);
    expect(beforeB.capacity.payment.remaining).toBe(25000);
    for (const allocationId of [b.win.allocationId, sibling.allocationId]) {
      await late.clone().update({ allocation_id: allocationId });
      expectUnresolvedEvidence(await quote(f.ids));
      expectUnresolvedEvidence(await quote(sibling));
      await late.clone().update({ allocation_id: opening.allocationId });
      expect(success(await quote(f.ids))).toEqual(beforeA);
      expect(success(await quote(sibling))).toEqual(beforeB);
    }

    // The late opening transaction belongs to A even though A retains its resolution IDs.
    const original = await b.dispute.clone().first('transaction_id');
    await b.dispute.clone().update({ transaction_id: opening.transactionId });
    expectUnresolvedEvidence(await quote(f.ids));
    expectUnresolvedEvidence(await quote(sibling));
    await b.dispute.update(original);
    expect(success(await quote(f.ids))).toEqual(beforeA);
    expect(success(await quote(sibling))).toEqual(beforeB);
  });

  it('allows resolution-first reuse and ignores unrelated or separately scoped dispute claims', async () => {
    const a = await fixture();
    const win = await recordResolution(a, 'won');
    const quote = () => a.quote(request('credit', 50000, 0, a.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(50000);
    await recordWinWithOpening(await fixture(50000, false, a.ids.connectionId, a.tenant));
    expect(success(await quote())).toEqual(before);
    for (const separate of [
      await fixture(50000, false, undefined, a.tenant),
      await fixture(50000, false, a.ids.connectionId),
    ]) {
      const { dispute } = await recordWinWithOpening(separate);
      await dispute.clone().update({ original_transaction_id: win.transactionId });
      expect(success(await quote())).toEqual(before);
      const original = await dispute.clone().first('transaction_id');
      await dispute.clone().update({ original_transaction_id: separate.ids.transactionId, transaction_id: win.transactionId });
      expect(success(await quote())).toEqual(before);
      await dispute.update({ ...original, allocation_id: win.allocationId });
      expect(success(await quote())).toEqual(before);
    }
  });

  const disputeIdentityFields = ['resolution_allocation_id', 'allocation_id', 'resolution_transaction_id', 'transaction_id'] as const;

  it.each(disputeIdentityFields)(
    'checks both settlements on one invoice when a verified win claims the other settlement via %s', async field => {
      const f = await fixture(25000);
      const a = await f.payment(25000);
      const b = f.ids;
      const { dispute } = await recordWinWithOpening(f);
      const original = await dispute.clone().first(field);
      const quote = (source: FixtureSettlement) => f.quote(request('credit', 25000, 0, f.itemId), source);
      const beforeA = success(await quote(a));
      const beforeB = success(await quote(b));
      expect(beforeA.capacity.payment.remaining).toBe(25000);
      expect(beforeB.capacity.payment.remaining).toBe(25000);

      await dispute.clone().update({ [field]: field.endsWith('transaction_id') ? a.transactionId : a.allocationId });
      expectUnresolvedEvidence(await quote(a));
      expectUnresolvedEvidence(await quote(b));
      await dispute.update(original);
      expect(success(await quote(a))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    },
  );

  it.each(disputeIdentityFields)(
    'checks both invoices when a verified win claims another settlement via %s', async field => {
      const a = await fixture();
      const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
      const { dispute } = await recordWinWithOpening(b);
      const quote = (f: typeof a) => f.quote(request('credit', 50000, 0, f.itemId));
      const beforeA = success(await quote(a));
      const beforeB = success(await quote(b));
      const original = await dispute.clone().first(field);
      expect(beforeB.capacity.payment.remaining).toBe(50000);

      const claim = (ids: FixtureSettlement) => field.endsWith('transaction_id') ? ids.transactionId : ids.allocationId;
      await dispute.clone().update({ [field]: claim(a.ids) });
      expectUnresolvedEvidence(await quote(a));
      expectUnresolvedEvidence(await quote(b));
      for (const separate of [
        await fixture(50000, false, undefined, a.tenant),
        await fixture(50000, false, a.ids.connectionId),
      ]) {
        const isolated = success(await quote(separate));
        await dispute.clone().update({ [field]: claim(separate.ids) });
        expect(success(await quote(separate))).toEqual(isolated);
        expect(success(await quote(a))).toEqual(beforeA);
        if (field.endsWith('allocation_id')) expect(success(await quote(b))).toEqual(beforeB);
      }
      await dispute.update(original);
      expect(success(await quote(a))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    },
  );

  it.each(['algapay_original_transaction_id', 'algapay_payment_id', 'algapay_transaction_id', 'algapay_allocation_id'])(
    'checks both invoices when a linked billing reversal claims another settlement via %s', async field => {
      const a = await fixture();
      const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
      const refund = await b.settle(3000, 'refund', b.ids);
      const { transaction, metadata } = await recordRefundBillingTransaction(b, refund, b.ids, 3000);
      await linkRepayment(b, refund, 3000, undefined, b.ids, transaction);
      const quote = (f: typeof a) => f.quote(request('credit', 1000, 0, f.itemId));
      const beforeA = success(await quote(a));
      const beforeB = success(await quote(b));
      expect(beforeA.capacity.payment.remaining).toBe(50000);
      expect(beforeB.capacity.payment.remaining).toBe(47000);

      const billing = b.db.table('transactions').where({ transaction_id: transaction });
      const claim = (ids: FixtureSettlement) => {
        if (field === 'algapay_payment_id') return ids.remotePaymentId;
        if (field === 'algapay_allocation_id') return ids.allocationId;
        return ids.transactionId;
      };
      await billing.clone().update({ metadata: { ...metadata, [field]: claim(a.ids) } });
      expectUnresolvedEvidence(await quote(a));
      expectUnresolvedEvidence(await quote(b));
      for (const separate of [
        await fixture(50000, false, undefined, a.tenant),
        await fixture(50000, false, a.ids.connectionId),
      ]) {
        const isolated = success(await quote(separate));
        await billing.clone().update({ metadata: { ...metadata, [field]: claim(separate.ids) } });
        expect(success(await quote(separate))).toEqual(isolated);
        expect(success(await quote(a))).toEqual(beforeA);
      }
      await billing.update({ metadata });
      expect(success(await quote(a))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    },
  );

  it('scopes invoice-only discrepancies to a settlement connection', async () => {
    const f = await fixture();
    const req = request('credit', 50000, 0, f.itemId);
    const before = success(await f.quote(req));
    const otherConnection = await addUnappliedConnection(f);
    await f.db.table('algapay_reconciliation_discrepancies').insert({
      tenant: f.tenant, connection_id: otherConnection, invoice_id: f.ids.invoiceId,
      dedupe_key: 'invoice-only', conflict_kind: 'identity', detail: 'Invoice mismatch', status: 'open',
    });
    expect(await f.quote(req)).toEqual({ kind: 'quoted', quote: before });
    const conflict = f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: 'invoice-only' });
    await conflict.clone().update({ connection_id: f.ids.connectionId });
    expectUnresolvedEvidence(await f.quote(req));
    await conflict.clone().update({ conflict_kind: 'payout_failed' });
    expect(success(await f.quote(req))).toEqual(before);
    await conflict.update({ conflict_kind: 'identity', status: 'resolved', resolved_at: date });
    expect(success(await f.quote(req))).toEqual(before);
  });

  async function applyRefundFailure(a: Awaited<ReturnType<typeof fixture>>, failureId: string, refundId?: string, source = a.ids) {
    const metadata = { payment_id: source.remotePaymentId, status: 'failed', refund_id: refundId };
    await a.db.table('algapay_transaction_identities').insert({
      tenant: a.tenant, connection_id: source.connectionId, delegation_id: a.delegation,
      transaction_id: failureId, original_transaction_id: source.transactionId,
      transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date, metadata,
    });
    return metadata;
  }

  it('blocks both settlements on one invoice when applied failures share a normalized refund ID', async () => {
    const f = await fixture(25000);
    const other = await f.payment(25000);
    const failureId = randomUUID();
    await applyRefundFailure(f, randomUUID(), 'refund-A');
    const metadata = await applyRefundFailure(f, failureId, 'refund-a', other);
    const req = request('credit', 25000, 0, f.itemId);
    const before = success(await f.quote(req));
    const otherBefore = success(await f.quote(req, other));
    for (const quote of [before, otherBefore]) {
      expect(quote.capacity.payment).toMatchObject({ reversed: 0, pending: 0, remaining: 25000 });
    }

    const failure = f.db.table('algapay_transaction_identities')
      .where({ connection_id: other.connectionId, transaction_id: failureId });
    await failure.clone().update({ metadata: { ...metadata, refund_id: '\u00a0refund-A\t' } });
    expectUnresolvedEvidence(await f.quote(req));
    expectUnresolvedEvidence(await f.quote(req, other));

    await failure.update({ metadata });
    expect(success(await f.quote(req))).toEqual(before);
    expect(success(await f.quote(req, other))).toEqual(otherBefore);
  });

  it.each([true, false])('blocks both invoices despite an earlier same-amount failure (owned: %s)', async owned => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const refund = await b.settle(3000, 'refund', b.ids);
    await linkRepayment(b, refund, 3000);
    const quoteA = () => a.quote(request('credit', 47000, 0, a.itemId));
    const quoteB = () => b.quote(request('credit', 47000, 0, b.itemId));
    const beforeA = success(await quoteA());
    const beforeB = success(await quoteB());
    expect(beforeB.capacity.payment).toMatchObject({ reversed: 3000, remaining: 47000 });

    const failureId = randomUUID();
    await applyRefundFailure(a, failureId);
    if (owned) {
      await a.command(3000, 'succeeded', {
        invoice_id: a.ids.invoiceId.toUpperCase(), remote_transaction_id: ` ${failureId}\t`, remote_refund_id: randomUUID(),
      });
    }
    expect(success(await quoteA())).toEqual(beforeA);
    expect(success(await quoteB())).toEqual(beforeB);

    const conflicting = await a.command(3000, 'succeeded', {
      remote_refund_id: refund.refundId, remote_transaction_id: randomUUID(),
    });
    expectUnresolvedEvidence(await quoteA());
    expectUnresolvedEvidence(await quoteB());
    await a.db.table('algapay_command_outbox').where({ command_id: conflicting }).delete();
    expect(success(await quoteA())).toEqual(beforeA);
    expect(success(await quoteB())).toEqual(beforeB);
  });

  it.each(['pending', 'reconciled'])('checks %s refund ID ownership against a command-free applied failure', async state => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const refundId = 'Refund-Pending';
    const distinctId = refundId.toLowerCase();
    await a.command(3000, 'succeeded', { remote_refund_id: `\u00a0${refundId}\t` });
    if (state === 'reconciled') await applyRefundFailure(a, randomUUID(), refundId);
    const pending = state === 'pending' ? 3000 : 0;
    const transactionId = randomUUID();
    const metadata = await applyRefundFailure(b, transactionId, distinctId);
    const quoteA = () => a.quote(request('credit', 50000 - pending, 0, a.itemId));
    const quoteB = () => b.quote(request('credit', 50000, 0, b.itemId));
    const beforeA = success(await quoteA());
    const beforeB = success(await quoteB());
    expect(beforeA.capacity.payment).toMatchObject({ pending, remaining: 50000 - pending });
    expect(beforeB.capacity.payment).toMatchObject({ pending: 0, remaining: 50000 });

    const failure = b.db.table('algapay_transaction_identities')
      .where({ connection_id: b.ids.connectionId, transaction_id: transactionId });
    await failure.clone().update({ metadata: { ...metadata, refund_id: refundId } });
    expectUnresolvedEvidence(await quoteA());
    expectUnresolvedEvidence(await quoteB());
    await failure.update({ metadata });
    expect(success(await quoteA())).toEqual(beforeA);
    expect(success(await quoteB())).toEqual(beforeB);

    for (const other of [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)]) {
      await applyRefundFailure(other, randomUUID(), refundId);
      await other.command(3000, 'succeeded', { remote_refund_id: distinctId });
      expect(success(await quoteA())).toEqual(beforeA);
      expect(success(await quoteB())).toEqual(beforeB);
    }

    // The same identifier on the original settlement reconciles the failure.
    await b.command(3000, 'succeeded', { remote_refund_id: distinctId });
    expect(success(await quoteA())).toEqual(beforeA);
    expect(success(await quoteB())).toEqual(beforeB);
  });

  it('checks pending transaction ownership against a command-free applied failure', async () => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const failureId = 'Failed-Transaction';
    const pendingId = failureId.toLowerCase();
    const commandId = await a.command(3000, 'succeeded', { remote_transaction_id: pendingId });
    await applyRefundFailure(b, failureId);
    const quoteA = () => a.quote(request('credit', 47000, 0, a.itemId));
    const quoteB = () => b.quote(request('credit', 50000, 0, b.itemId));
    const beforeA = success(await quoteA());
    const beforeB = success(await quoteB());
    expect(beforeA.capacity.payment).toMatchObject({ pending: 3000, remaining: 47000 });
    expect(beforeB.capacity.payment).toMatchObject({ pending: 0, remaining: 50000 });

    const command = a.db.table('algapay_command_outbox').where({ command_id: commandId });
    const { payload } = await command.clone().first();
    await command.clone().update({ payload: { ...payload, remote_transaction_id: `\u00a0${failureId}\t` } });
    expectUnresolvedEvidence(await quoteA());
    expectUnresolvedEvidence(await quoteB());
    await command.update({ payload });
    expect(success(await quoteA())).toEqual(beforeA);
    expect(success(await quoteB())).toEqual(beforeB);

    for (const other of [await fixture(50000, false, undefined, a.tenant), await fixture(50000, false, a.ids.connectionId)]) {
      await applyRefundFailure(other, pendingId);
      await other.command(3000, 'succeeded', { remote_transaction_id: failureId });
      expect(success(await quoteA())).toEqual(beforeA);
      expect(success(await quoteB())).toEqual(beforeB);
    }
  });

  it.each(['acknowledged', 'posted'])('preserves the complete %s quote for uppercase legacy invoice UUIDs', async stage => {
    const f = await fixture();
    const posted = stage === 'posted';
    const refund = posted ? await f.settle(3000, 'refund', f.ids) : undefined;
    const commandId = await f.command(3000, 'succeeded', {
      remote_refund_id: refund?.refundId ?? randomUUID(), remote_transaction_id: refund?.transactionId ?? randomUUID(),
    });
    const quote = () => f.quote(request('credit', 47000, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment).toMatchObject({
      pending: posted ? 0 : 3000, reversed: posted ? 3000 : 0, remaining: 47000,
    });
    const command = f.db.table('algapay_command_outbox').where({ command_id: commandId });
    const { payload } = await command.clone().first();
    for (const invoice_id of [randomUUID(), 'malformed', 42]) {
      await command.clone().update({ payload: { ...payload, invoice_id } });
      expectUnresolvedEvidence(await quote());
    }
    await command.update({ payload: { ...payload, invoice_id: f.ids.invoiceId.toUpperCase() } });
    expect(success(await quote())).toEqual(before);
  });

  it('discovers a conflicting command by uppercase invoice UUID alone', async () => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    await b.command(3000, 'succeeded', { invoice_id: a.ids.invoiceId.toUpperCase() });
    expectUnresolvedEvidence(await a.quote(request('credit', 1000, 0, a.itemId)));
    expectUnresolvedEvidence(await b.quote(request('credit', 1000, 0, b.itemId)));
  });

  it.each(['win', 'late opening'])('checks foreign payment claims on a dispute %s without a posting', async kind => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const separate = await fixture(50000, false, undefined, a.tenant);
    const quote = (f: typeof a) => f.quote(request('credit', 50000, 0, f.itemId));
    const beforeA = success(await quote(a));
    const isolated = success(await quote(separate));
    const win = await recordResolution(b, 'won');
    let target = win.transactionId;
    if (kind === 'late opening') {
      target = (await recordLateOpening(b, win.disputeId, win.amount)).transactionId;
    } else {
      const opening = randomUUID();
      await recordDisputeIdentity(b, win.disputeId, 'opened', opening, win.amount);
      await b.db.table('algapay_disputes').where({ connection_id: b.ids.connectionId, dispute_id: win.disputeId })
        .update({ transaction_id: opening, allocation_id: randomUUID(), opened_at: date });
    }
    const beforeB = success(await quote(b));
    expect(beforeB.capacity.payment.remaining).toBe(50000);
    expect(success(await quote(a))).toEqual(beforeA);
    const txn = b.db.table('algapay_transaction_identities').where({ connection_id: b.ids.connectionId, transaction_id: target });
    const { metadata } = await txn.clone().first();
    await txn.clone().update({ metadata: { ...metadata, payment_id: a.ids.remotePaymentId } });
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await txn.clone().update({ metadata: { ...metadata, payment_id: separate.ids.remotePaymentId } });
    expect(success(await quote(separate))).toEqual(isolated);
    expect(success(await quote(a))).toEqual(beforeA);
    await txn.update({ metadata });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);
  });

  async function setRemotePayment(
    owner: Awaited<ReturnType<typeof fixture>>, posting: FixtureSettlement, remoteId: string,
    evidence: 'both' | 'transaction' | 'invoice payment' = 'both',
  ) {
    if (evidence !== 'invoice payment') {
      const transaction = owner.db.table('algapay_transaction_identities')
        .where({ connection_id: posting.connectionId, transaction_id: posting.transactionId });
      const { metadata } = await transaction.clone().first();
      await transaction.update({ metadata: { ...metadata, payment_id: remoteId } });
    }
    if (evidence !== 'transaction') {
      const payment = owner.db.table('invoice_payments').where({ payment_id: posting.paymentId });
      const { metadata } = await payment.clone().first();
      await payment.update({ metadata: { ...metadata, algapay_payment_id: remoteId } });
    }
  }

  it.each([
    ['settlement', 'both'], ['settlement', 'transaction'], ['settlement', 'invoice payment'],
    ['return', 'both'], ['return', 'transaction'], ['return', 'invoice payment'],
  ] as const)('blocks both invoices when a %s claims the other remote payment via %s', async (kind, evidence) => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const posting = kind === 'return' ? await b.settle(4000, 'payment_return', b.ids) : b.ids;
    const quoteA = () => a.quote(request('credit', 50000, 0, a.itemId));
    const quoteB = () => b.quote(request('credit', 46000, 0, b.itemId));
    const beforeA = success(await quoteA());
    const beforeB = success(await quoteB());
    expect(beforeA.capacity.payment).toMatchObject({ reversed: 0, remaining: 50000 });
    expect(beforeB.capacity.payment).toMatchObject(kind === 'return'
      ? { reversed: 4000, remaining: 46000 } : { reversed: 0, remaining: 50000 });

    await setRemotePayment(b, posting, a.ids.remotePaymentId, evidence);
    for (const [side, result] of [['A', await quoteA()], ['B', await quoteB()]] as const) {
      expect.soft(result, side).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
      expect.soft(result, side).not.toHaveProperty('quote');
    }
    await setRemotePayment(b, posting, b.ids.remotePaymentId, evidence);
    expect(success(await quoteA())).toEqual(beforeA);
    expect(success(await quoteB())).toEqual(beforeB);
  });

  it.each(['connection', 'tenant'])('isolates settlement and return payment IDs by %s', async scope => {
    const a = await fixture();
    const b = scope === 'connection' ? await fixture(50000, false, undefined, a.tenant)
      : await fixture(50000, false, a.ids.connectionId);
    const quoteA = () => a.quote(request('credit', 50000, 0, a.itemId));
    const quoteB = () => b.quote(request('credit', 46000, 0, b.itemId));
    const beforeA = success(await quoteA());
    expect(beforeA.capacity.payment.remaining).toBe(50000);

    // Capture B's versions with A temporarily using an unrelated identity.
    await setRemotePayment(a, a.ids, randomUUID());
    const shared = { ...b.ids, remotePaymentId: a.ids.remotePaymentId };
    await setRemotePayment(b, b.ids, shared.remotePaymentId);
    for (const reversed of [0, 4000]) {
      if (reversed) await b.settle(4000, 'payment_return', shared);
      const beforeB = success(await quoteB());
      expect(beforeB.capacity.payment).toMatchObject({ reversed, remaining: 50000 - reversed });
      await setRemotePayment(a, a.ids, a.ids.remotePaymentId);
      expect(success(await quoteA())).toEqual(beforeA);
      expect(success(await quoteB())).toEqual(beforeB);
      await setRemotePayment(a, a.ids, randomUUID());
    }
  });

  it('rejects a ledger-linked refund whose transaction names another settlement without a command', async () => {
    const f = await fixture();
    const other = await f.payment(5000);
    const refund = await f.settle(3000, 'refund', f.ids);
    await linkRepayment(f, refund, 3000);
    const transaction = f.db.table('algapay_transaction_identities')
      .where({ connection_id: f.ids.connectionId, transaction_id: refund.transactionId });
    const { metadata } = await transaction.clone().first();
    const req = request('credit', 1000, 0, f.itemId);

    const before = success(await f.quote(req));
    expect(before.capacity.payment).toMatchObject({ original: 50000, reversed: 3000, pending: 0, remaining: 47000 });
    const failureId = randomUUID();
    const transactions = f.db.table('algapay_transaction_identities');
    const failureMetadata = { refund_id: ` ${refund.refundId} `, payment_id: f.ids.remotePaymentId, status: 'failed' };
    await transactions.clone().insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
      transaction_id: failureId, original_transaction_id: f.ids.transactionId,
      transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date,
      metadata: failureMetadata,
    });
    const conflict = await f.quote(req);
    expect.soft(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect.soft(conflict).not.toHaveProperty('quote');

    await transactions.where({ connection_id: f.ids.connectionId, transaction_id: failureId })
      .update({ metadata: { ...failureMetadata, refund_id: randomUUID() } });
    expect(success(await f.quote(req))).toEqual(before);
    await transaction.update({ metadata: { ...metadata, payment_id: other.remotePaymentId } });
    expect(await f.quote(req)).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
  });

  it.each((['posted refund ID', 'bridge first', 'refund-only first'] as const).flatMap(evidence => [
    { evidence, failureIdentity: 'metadata' },
    { evidence, failureIdentity: 'metadata and command' },
    { evidence, failureIdentity: 'command' },
    { evidence, failureIdentity: 'command with whitespace-only refund ID' },
  ]))(
    'rejects contradictory refund outcomes on both invoices ($evidence, failure command: $failureIdentity)',
    async ({ evidence, failureIdentity }) => {
      const f = await fixture();
      const refund = await f.settle(3000, 'refund', f.ids);
      let bridgeCommandId: string | undefined;
      let refundOnlyCommandId: string | undefined;
      if (evidence === 'posted refund ID') {
        await linkRepayment(f, refund, 3000);
      } else {
        await f.db.table('algapay_transaction_identities').where({ transaction_id: refund.transactionId })
          .update({ metadata: { payment_id: f.ids.remotePaymentId, alga_payment_id: refund.paymentId } });
        const bridge = { remote_transaction_id: refund.transactionId, remote_refund_id: ` ${refund.refundId}\t` };
        const refundOnly = { remote_refund_id: refund.refundId };
        for (const remote of evidence === 'bridge first' ? [bridge, refundOnly] : [refundOnly, bridge]) {
          const commandId = await f.command(3000, 'succeeded', remote);
          if (remote === bridge) bridgeCommandId = commandId;
          else refundOnlyCommandId = commandId;
        }
      }
      const req = request('credit', 47000, 0, f.itemId);
      const before = success(await f.quote(req));
      expect(before.capacity.payment).toMatchObject({ reversed: 3000, pending: 0, legacyPending: 0, remaining: 47000 });

      const otherInvoice = await fixture(50000, false, f.ids.connectionId, f.tenant);
      const failureReq = request('credit', 50000, 0, otherInvoice.itemId);
      const failureBefore = success(await otherInvoice.quote(failureReq));
      expect(failureBefore.capacity.payment).toMatchObject({ reversed: 0, pending: 0, remaining: 50000 });
      const otherTenant = await fixture(50000, false, f.ids.connectionId);
      const otherConnection = await fixture(50000, false, undefined, f.tenant);
      const storedRefundId = failureIdentity === 'command with whitespace-only refund ID' ? ' \t ' : undefined;
      const usesCommandAlias = failureIdentity === 'command' || storedRefundId !== undefined;
      async function recordFailure(owner: typeof f, refundId = refund.refundId) {
        const failureId = randomUUID();
        const metadata = { refund_id: ` ${refundId}\t`, payment_id: owner.ids.remotePaymentId, status: 'failed' };
        await owner.db.table('algapay_transaction_identities').insert({
          tenant: owner.tenant, connection_id: owner.ids.connectionId, delegation_id: owner.delegation,
          transaction_id: failureId, original_transaction_id: owner.ids.transactionId,
          transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date, metadata,
        });
        return { failureId, metadata };
      }

      for (const isolated of [otherTenant, otherConnection]) {
        const isolatedReq = request('credit', 50000, 0, isolated.itemId);
        const isolatedBefore = success(await isolated.quote(isolatedReq));
        const { failureId } = await recordFailure(isolated);
        if (usesCommandAlias) {
          await isolated.db.table('algapay_transaction_identities')
            .where({ connection_id: isolated.ids.connectionId, transaction_id: failureId })
            .update({ metadata: { payment_id: isolated.ids.remotePaymentId, status: 'failed', refund_id: storedRefundId } });
          await isolated.command(3000, 'succeeded', {
            remote_transaction_id: failureId, remote_refund_id: refund.refundId,
          });
        }
        expect(success(await isolated.quote(isolatedReq))).toEqual(isolatedBefore);
        expect(success(await f.quote(req))).toEqual(before);
      }
      const { failureId, metadata } = await recordFailure(otherInvoice, refund.refundId.toUpperCase());
      if (failureIdentity === 'metadata and command') {
        await otherInvoice.command(3000, 'succeeded', { remote_transaction_id: failureId });
      }
      expect(success(await f.quote(req))).toEqual(before);
      expect(success(await otherInvoice.quote(failureReq))).toEqual(failureBefore);

      const failure = f.db.table('algapay_transaction_identities')
        .where({ connection_id: f.ids.connectionId, transaction_id: failureId });
      let failureCommandId: string | undefined;
      if (usesCommandAlias) {
        await failure.clone().update({ metadata: { ...metadata, refund_id: storedRefundId } });
        failureCommandId = await otherInvoice.command(3000, 'succeeded', {
          remote_transaction_id: ` ${failureId}\t`, remote_refund_id: ` ${refund.refundId}\t`,
        });
      } else {
        await failure.clone().update({ metadata: { ...metadata, refund_id: ` ${refund.refundId}\t` } });
      }
      for (const [side, conflict] of [
        ['posted invoice', await f.quote(req)],
        ['failure invoice', await otherInvoice.quote(failureReq)],
      ] as const) {
        expect.soft(conflict, side).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
        expect.soft(conflict, side).not.toHaveProperty('quote');
      }

      if (bridgeCommandId && refundOnlyCommandId) {
        const bridgeCommand = f.db.table('algapay_command_outbox')
          .where({ connection_id: f.ids.connectionId, command_id: bridgeCommandId });
        const refundOnly = f.db.table('algapay_command_outbox')
          .where({ connection_id: f.ids.connectionId, command_id: refundOnlyCommandId });
        const { payload } = await bridgeCommand.clone().first();
        const { payload: independent } = await refundOnly.clone().first();
        for (const inconsistent of [
          { amount: 6000 },
          { payment_id: randomUUID() },
          { original_transaction_id: randomUUID() },
          { remote_transaction_id: randomUUID() },
        ]) {
          await bridgeCommand.clone().update({ payload: { ...payload, ...inconsistent } });
          // The refund-only acknowledgment still claims the failure ID on its own.
          expectUnresolvedEvidence(await otherInvoice.quote(failureReq));
          await refundOnly.clone().update({ payload: { ...independent, remote_refund_id: randomUUID() } });
          expectUnresolvedEvidence(await f.quote(req));
          expectUnresolvedEvidence(await otherInvoice.quote(failureReq));
          await refundOnly.clone().update({ payload: independent });
        }
        await bridgeCommand.update({ payload });
      }

      if (failureCommandId) {
        const command = f.db.table('algapay_command_outbox')
          .where({ connection_id: f.ids.connectionId, command_id: failureCommandId });
        const { payload } = await command.clone().first();
        for (const inconsistent of [
          { amount: 6000 },
          { payment_id: randomUUID() },
          { original_transaction_id: randomUUID() },
        ]) {
          await command.clone().update({ payload: { ...payload, ...inconsistent } });
          expectUnresolvedEvidence(await f.quote(req));
          expectUnresolvedEvidence(await otherInvoice.quote(failureReq));
        }
        // A fresh transaction cannot identify the failure. It still independently
        // claims the posted refund until the refund ID also changes.
        const pending = { ...payload, remote_transaction_id: randomUUID() };
        await command.clone().update({ payload: pending });
        expectUnresolvedEvidence(await f.quote(req));
        expectUnresolvedEvidence(await otherInvoice.quote(failureReq));
        await command.clone().update({ payload: { ...pending, remote_refund_id: refund.refundId.toUpperCase() } });
        expect(success(await f.quote(req))).toEqual(before);
        const pendingQuote = success(await otherInvoice.quote(request('credit', 47000, 0, otherInvoice.itemId)));
        expect(pendingQuote.capacity.payment).toMatchObject({ pending: 3000, remaining: 47000 });

        await command.update({ payload: { ...payload, remote_refund_id: refund.refundId.toUpperCase() } });
      } else {
        await failure.update({ metadata: { ...metadata, refund_id: randomUUID() } });
      }
      expect(success(await f.quote(req))).toEqual(before);
      expect(success(await otherInvoice.quote(failureReq))).toEqual(failureBefore);
    },
  );

  it.each(['AlgaPay transaction', 'negative payment', 'billing transaction'] as const)(
    'blocks both invoices when a matched failure contradicts a refund identified by the %s', async identityRecord => {
      const f = await fixture();
      const req = request('credit', 50000, 0, f.itemId);
      const before = success(await f.quote(req));
      expect(before.capacity.payment).toMatchObject({ reversed: 0, pending: 0, remaining: 50000 });

      const refundId = `Refund-${randomUUID()}`;
      const failureId = randomUUID();
      await f.db.table('algapay_transaction_identities').insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
        transaction_id: failureId, original_transaction_id: f.ids.transactionId,
        transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date,
        metadata: { refund_id: ` ${refundId}\t`, payment_id: f.ids.remotePaymentId, status: 'failed' },
      });
      await f.command(3000, 'succeeded', { remote_transaction_id: failureId });
      expect(success(await f.quote(req))).toEqual(before);

      async function postRefund(owner: typeof f, id: string) {
        const refund = { ...await owner.settle(3000, 'refund', owner.ids), refundId: id };
        const billing = await recordRefundBillingTransaction(owner, refund, owner.ids, 3000);
        await linkRepayment(owner, refund, 3000, undefined, owner.ids, billing.transaction);
        if (identityRecord !== 'billing transaction') {
          await owner.db.table('transactions').where({ transaction_id: billing.transaction })
            .update({ metadata: { ...billing.metadata, algapay_refund_id: undefined } });
        }
        const transaction = owner.db.table('algapay_transaction_identities')
          .where({ connection_id: owner.ids.connectionId, transaction_id: refund.transactionId });
        const { metadata } = await transaction.clone().first();
        await transaction.update({
          metadata: { ...metadata, algapay_refund_id: identityRecord === 'AlgaPay transaction' ? id : undefined },
        });
        const payment = owner.db.table('invoice_payments').where({ payment_id: refund.paymentId });
        const { metadata: paymentMetadata } = await payment.clone().first();
        if (identityRecord === 'negative payment') {
          await payment.update({ metadata: { ...paymentMetadata, algapay_refund_id: id } });
        }
        return refund;
      }

      const otherTenant = await fixture(50000, false, f.ids.connectionId);
      const otherConnection = await fixture(50000, false, undefined, f.tenant);
      await postRefund(otherTenant, refundId);
      await postRefund(otherConnection, refundId);
      expect(success(await f.quote(req))).toEqual(before);

      const other = await fixture(50000, false, f.ids.connectionId, f.tenant);
      const otherReq = request('credit', 47000, 0, other.itemId);
      await postRefund(other, ` ${refundId.toUpperCase()}\t`);
      const otherBefore = success(await other.quote(otherReq));
      expect(otherBefore.capacity.payment).toMatchObject({ reversed: 3000, pending: 0, remaining: 47000 });
      expect(success(await f.quote(req))).toEqual(before);

      const failure = f.db.table('algapay_transaction_identities')
        .where({ connection_id: f.ids.connectionId, transaction_id: failureId });
      const metadata = { payment_id: f.ids.remotePaymentId, status: 'failed' };
      await failure.clone().update({ metadata: { ...metadata, refund_id: refundId.toUpperCase() } });
      for (const conflict of [await f.quote(req), await other.quote(otherReq)]) {
        expect.soft(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
        expect.soft(conflict).not.toHaveProperty('quote');
      }
      await failure.update({ metadata: { ...metadata, refund_id: refundId } });
      expect(success(await f.quote(req))).toEqual(before);
      expect(success(await other.quote(otherReq))).toEqual(otherBefore);
    },
  );

  it.each(['stored', 'command alias', 'uppercase command alias'] as const)(
    'rejects a duplicate successful refund across invoices on the same connection (%s)', async identity => {
      const f = await fixture();
      const other = await fixture(50000, false, f.ids.connectionId, f.tenant);
      const separate = await fixture(50000, false, undefined, f.tenant);
      const refund = await f.settle(3000, 'refund', f.ids);
      await linkRepayment(f, refund, 3000);
      const otherRefund = await other.settle(3000, 'refund', other.ids);
      const separateRefund = await separate.settle(3000, 'refund', separate.ids);
      const otherBilling = await recordRefundBillingTransaction(other, otherRefund, other.ids, 3000);
      await linkRepayment(other, otherRefund, 3000, undefined, other.ids, otherBilling.transaction);
      const separatePosting = separate.db.table('algapay_transaction_identities').where({
        connection_id: separate.ids.connectionId, transaction_id: separateRefund.transactionId,
      });
      const { metadata: separateMetadata } = await separatePosting.clone().first();
      await separatePosting.update({ metadata: { ...separateMetadata, algapay_refund_id: refund.refundId } });
      await linkRepayment(separate, { ...separateRefund, refundId: refund.refundId }, 3000);

      const posting = other.db.table('algapay_transaction_identities').where({
        connection_id: other.ids.connectionId, transaction_id: otherRefund.transactionId,
      });
      const billing = other.db.table('transactions').where({ transaction_id: otherBilling.transaction });
      const { metadata } = await posting.clone().first();
      let setRefundId = async (id: string) => {
        await posting.clone().update({ metadata: { ...metadata, algapay_refund_id: id } });
        await billing.clone().update({ metadata: { ...otherBilling.metadata, algapay_refund_id: id } });
      };
      if (identity !== 'stored') {
        await posting.update({ metadata: { ...metadata, algapay_refund_id: undefined } });
        await billing.update({ metadata: { ...otherBilling.metadata, algapay_refund_id: undefined } });
        const commandId = await other.command(3000, 'succeeded', {
          invoice_id: identity === 'uppercase command alias' ? other.ids.invoiceId.toUpperCase() : other.ids.invoiceId,
          remote_transaction_id: otherRefund.transactionId, remote_refund_id: otherRefund.refundId,
        });
        const command = other.db.table('algapay_command_outbox').where({ command_id: commandId });
        const { payload } = await command.clone().first();
        setRefundId = async id => { await command.clone().update({ payload: { ...payload, remote_refund_id: id } }); };
      }

      const req = request('credit', 47000, 0, f.itemId);
      const otherReq = request('credit', 47000, 0, other.itemId);
      const separateReq = request('credit', 47000, 0, separate.itemId);
      const before = success(await f.quote(req));
      const otherBefore = success(await other.quote(otherReq));
      const separateBefore = success(await separate.quote(separateReq));
      for (const quote of [before, otherBefore, separateBefore]) {
        expect(quote.capacity.payment).toMatchObject({ reversed: 3000, remaining: 47000 });
      }

      await setRefundId(` ${refund.refundId}\t`);
      for (const conflict of [await f.quote(req), await other.quote(otherReq)]) {
        expect.soft(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
        expect.soft(conflict).not.toHaveProperty('quote');
      }
      expect(success(await separate.quote(separateReq))).toEqual(separateBefore);
      await setRefundId(otherRefund.refundId);
      expect(success(await f.quote(req))).toEqual(before);
      expect(success(await other.quote(otherReq))).toEqual(otherBefore);
    },
  );

  it.each(['conflicting billing ID', 'refund-only command', 'applied failure', 'duplicate posting'] as const)(
    'reconciles linked billing refund identity evidence (%s)', async evidence => {
      const f = await fixture();
      const refund = await f.settle(3000, 'refund', f.ids);
      const billing = await recordRefundBillingTransaction(f, refund, f.ids, 3000);
      await linkRepayment(f, refund, 3000, undefined, f.ids, billing.transaction);
      const req = request('credit', 1000, 0, f.itemId);
      const before = success(await f.quote(req));
      expect(before.capacity.payment).toMatchObject({ reversed: 3000, pending: 0, legacyPending: 0, remaining: 47000 });

      const billingRow = f.db.table('transactions').where({ transaction_id: billing.transaction });
      if (evidence === 'conflicting billing ID') {
        await billingRow.clone().update({ metadata: { ...billing.metadata, algapay_refund_id: randomUUID() } });
      } else {
        const txn = f.db.table('algapay_transaction_identities')
          .where({ connection_id: f.ids.connectionId, transaction_id: refund.transactionId });
        const { metadata } = await txn.clone().first();
        await txn.update({ metadata: { ...metadata, algapay_refund_id: undefined } });
        await billingRow.clone().update({ metadata: { ...billing.metadata, algapay_refund_id: ` ${refund.refundId}\t` } });
        expect(success(await f.quote(req))).toEqual(before);

        if (evidence === 'refund-only command') {
          await f.command(3000, 'succeeded', { remote_refund_id: refund.refundId });
          expect(success(await f.quote(req))).toEqual(before);
          return;
        }
        if (evidence === 'applied failure') {
          const failures = f.db.table('algapay_transaction_identities');
          const failureId = randomUUID();
          const failureMetadata = { payment_id: f.ids.remotePaymentId, status: 'failed' };
          await failures.clone().insert({
            tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
            transaction_id: failureId, original_transaction_id: f.ids.transactionId,
            transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date,
            metadata: { ...failureMetadata, refund_id: randomUUID() },
          });
          expect(success(await f.quote(req))).toEqual(before);
          await failures.where({ connection_id: f.ids.connectionId, transaction_id: failureId })
            .update({ metadata: { ...failureMetadata, refund_id: refund.refundId } });
        } else {
          const duplicate = await f.settle(3000, 'refund', f.ids);
          const posting = await recordRefundBillingTransaction(f, duplicate, f.ids, 3000);
          await linkRepayment(f, duplicate, 3000, undefined, f.ids, posting.transaction);
          await f.db.table('transactions').where({ transaction_id: posting.transaction })
            .update({ metadata: { ...posting.metadata, algapay_refund_id: refund.refundId } });
          await f.db.table('algapay_transaction_identities')
            .where({ connection_id: f.ids.connectionId, transaction_id: duplicate.transactionId })
            .update({ metadata: { payment_id: f.ids.remotePaymentId, alga_payment_id: duplicate.paymentId } });
        }
      }
      const conflict = await f.quote(req);
      expect(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
      expect(conflict).not.toHaveProperty('quote');
      if (evidence === 'conflicting billing ID') {
        await billingRow.update({ metadata: billing.metadata });
        expect(success(await f.quote(req))).toEqual(before);
      }
    },
  );

  it.each(['payment_id', 'original_transaction_id'] as const)(
    'scopes pending refund command %s to the originating connection', async field => {
      const f = await fixture();
      const otherConnection = await addUnappliedConnection(f);
      const other = await fixture(50000, false, otherConnection, f.tenant);
      const req = request('credit', 1000, 0, f.itemId);
      const before = success(await f.quote(req));
      const remote = field === 'payment_id' ? f.ids.remotePaymentId : f.ids.transactionId;
      await other.command(3000, 'pending', { [field]: remote });
      expect.soft(await f.quote(req)).toEqual({ kind: 'quoted', quote: before });

      const contradictory = await f.command(3000, 'pending', { [field]: remote, invoice_id: other.ids.invoiceId });
      const conflict = await f.quote(req);
      expect(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
      expect(conflict).not.toHaveProperty('quote');
      await f.db.table('algapay_command_outbox').where({ command_id: contradictory }).delete();
      expect(success(await f.quote(req))).toEqual(before);

      await f.command(3000);
      const pending = success(await f.quote(req));
      expect(pending.capacity.payment).toMatchObject({ reversed: 0, legacyPending: 3000, remaining: 47000 });
      expect(pending.version).not.toBe(before.version);
    },
  );

  it.each([
    'reversal transaction', 'reversal original transaction', 'dispute',
    'discrepancy transaction', 'discrepancy original transaction', 'discrepancy allocation',
  ] as const)('scopes %s evidence to the originating connection', async evidence => {
    const f = await fixture();
    const otherConnection = await addUnappliedConnection(f);
    const other = await fixture(50000, false, otherConnection, f.tenant);
    const req = request('credit', 1000, 0, f.itemId);
    const before = success(await f.quote(req));

    if (evidence === 'reversal original transaction') {
      // The reversal FK requires the colliding original to exist on B.
      await f.db.table('algapay_transaction_identities').insert({
        tenant: f.tenant, connection_id: otherConnection, delegation_id: other.delegation,
        transaction_id: f.ids.transactionId, transaction_kind: 'payment', amount_minor: 50000, currency_code: currency,
      });
    }

    async function insertEvidence(connectionId: string, id: string, invoiceId: string, delegationId: string) {
      const owner = { tenant: f.tenant, connection_id: connectionId, delegation_id: delegationId };
      if (evidence === 'reversal transaction' || evidence === 'reversal original transaction') {
        const originalId = connectionId === otherConnection ? other.ids.transactionId : f.ids.transactionId;
        await f.db.table('algapay_transaction_identities').insert({
          ...owner, transaction_id: evidence === 'reversal transaction' ? f.ids.transactionId : id,
          original_transaction_id: evidence === 'reversal original transaction' ? f.ids.transactionId : originalId,
          transaction_kind: 'refund', amount_minor: 3000, currency_code: currency,
        });
      } else if (evidence === 'dispute') {
        await f.db.table('algapay_disputes').insert({
          ...owner, invoice_id: invoiceId, dispute_id: id, payment_id: f.ids.remotePaymentId,
          transaction_id: id, allocation_id: id, original_transaction_id: f.ids.transactionId,
          status: 'won', amount_minor: 3000, currency_code: currency, reason: 'Fixture dispute',
        });
      } else {
        const collision = evidence === 'discrepancy allocation'
          ? { allocation_id: f.ids.allocationId }
          : evidence === 'discrepancy transaction'
            ? { transaction_id: f.ids.transactionId }
            : { original_transaction_id: f.ids.transactionId };
        await f.db.table('algapay_reconciliation_discrepancies').insert({
          ...owner, invoice_id: invoiceId, ...collision,
          dedupe_key: id, conflict_kind: 'identity', detail: 'Fixture discrepancy', status: 'open',
        });
      }
    }

    await insertEvidence(otherConnection, randomUUID(), other.ids.invoiceId, other.delegation);
    expect.soft(await f.quote(req)).toEqual({ kind: 'quoted', quote: before });

    if (evidence === 'reversal transaction') {
      await f.settle(3000, 'payment_return', f.ids);
      const reversed = success(await f.quote(req));
      expect(reversed.capacity.payment).toMatchObject({ reversed: 3000, remaining: 47000 });
      expect(reversed.version).not.toBe(before.version);
      return;
    }
    const neighbor = await addInvoiceOnConnection(f);
    await insertEvidence(f.ids.connectionId, randomUUID(), neighbor.otherInvoice, neighbor.otherDelegation);
    const conflict = await f.quote(req);
    expect(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect(conflict).not.toHaveProperty('quote');
  });

  async function sharedDelegationFixture() {
    const f = await fixture();
    // The unapplied allocation brings B into the invoice's connection filter.
    // B's delegation and settled payment still belong to a different invoice.
    const otherConnection = await addUnappliedConnection(f);
    const other = await fixture(50000, false, otherConnection, f.tenant, f.delegation);
    const req = request('credit', 1000, 0, f.itemId);
    const quote = () => f.quote(req);
    const before = success(await quote());
    return { f, other, quote, before };
  }

  it('scopes open discrepancies to the connection owning the shared delegation ID', async () => {
    const { f, other, quote, before } = await sharedDelegationFixture();
    async function insertDiscrepancy(connectionId: string) {
      await f.db.table('algapay_reconciliation_discrepancies').insert({
        tenant: f.tenant, connection_id: connectionId, delegation_id: f.delegation,
        dedupe_key: randomUUID(), conflict_kind: 'identity', detail: 'Fixture discrepancy', status: 'open',
      });
    }

    await insertDiscrepancy(other.ids.connectionId);
    expect.soft(await quote()).toEqual({ kind: 'quoted', quote: before });

    await insertDiscrepancy(f.ids.connectionId);
    expect(await quote()).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
  });

  it('scopes open disputes to the connection owning the shared delegation ID', async () => {
    const { f, other, quote, before } = await sharedDelegationFixture();
    async function insertDispute(connectionId: string) {
      await f.db.table('algapay_disputes').insert({
        tenant: f.tenant, connection_id: connectionId, delegation_id: f.delegation, dispute_id: randomUUID(),
        payment_id: other.ids.remotePaymentId, original_transaction_id: other.ids.transactionId,
        transaction_id: randomUUID(), allocation_id: randomUUID(), status: 'opened',
        amount_minor: 3000, currency_code: currency, reason: 'Fixture dispute',
      });
    }

    await insertDispute(other.ids.connectionId);
    expect.soft(await quote()).toEqual({ kind: 'quoted', quote: before });

    await insertDispute(f.ids.connectionId);
    expect(await quote()).toMatchObject({ kind: 'unavailable', code: 'open_dispute' });
  });

  it('scopes transaction evidence to the connection owning the shared delegation ID', async () => {
    const { f, other, quote, before } = await sharedDelegationFixture();
    await other.settle(3000, 'refund', other.ids);
    expect.soft(await quote()).toEqual({ kind: 'quoted', quote: before });

    // An uncorrelated reversal on A is still evidence via its delegation.
    await f.db.table('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
      transaction_id: randomUUID(), transaction_kind: 'refund', amount_minor: 3000, currency_code: currency,
    });
    expect(await quote()).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
  });

  it('scopes pending refund commands to the connection owning the shared delegation ID', async () => {
    const { f, other, quote, before } = await sharedDelegationFixture();
    const otherCommand = await other.command(3000);
    expect.soft(await quote()).toEqual({ kind: 'quoted', quote: before });
    await f.db.table('algapay_command_outbox').where({ connection_id: other.ids.connectionId, command_id: otherCommand }).delete();

    // The malformed command is visible through A's delegation alone.
    const uncorrelated = await f.command(3000, 'pending', {
      invoice_id: other.ids.invoiceId, payment_id: other.ids.remotePaymentId, original_transaction_id: other.ids.transactionId,
    });
    expect(await quote()).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    await f.db.table('algapay_command_outbox').where({ connection_id: f.ids.connectionId, command_id: uncorrelated }).delete();

    await f.command(3000);
    const pending = success(await quote());
    expect(pending.capacity.payment).toMatchObject({ legacyPending: 3000, remaining: 47000 });
    expect(pending.version).not.toBe(before.version);
  });

  it.each([
    ['posted refund', 'original_transaction_id', 'refund.failed', 47000],
    ['refund acknowledgment', 'original_transaction_id', 'refund.failed', 47000],
    ['won dispute', 'original_transaction_id', 'dispute.resolved', 50000],
    ['posted refund', 'refund_id', 'refund.failed', 47000],
    ['won dispute', 'dispute_id', 'dispute.resolved', 50000],
    ['settlement', 'transaction_id', 'payment.succeeded', 50000],
    ['settlement', 'allocation_id', 'payment.succeeded', 50000],
    ['posted refund', 'allocation_id', 'refund.failed', 47000],
    ['settlement', 'transaction_id', 'payment.failed', 50000],
    ['won dispute', 'transaction_id', 'dispute.resolved', 50000],
    ['dispute opening', 'transaction_id', 'dispute.opened', 50000],
    ['dispute opening', 'allocation_id', 'dispute.opened', 50000],
    ['won dispute', 'allocation_id', 'dispute.resolved', 50000],
    ['ACH return', 'transaction_id', 'payment.returned', 36000],
    ['refund acknowledgment', 'refund_id', 'refund.failed', 47000],
    ['refund acknowledgment', 'transaction_id', 'refund.failed', 47000],
    ['applied refund failure', 'refund_id', 'refund.succeeded', 50000],
    ['applied refund failure', 'transaction_id', 'refund.succeeded', 50000],
  ] as const)('scopes inbox evidence for a %s by %s (%s)', async (history, field, eventType, remaining) => {
    const f = await fixture(history === 'ACH return' ? 40000 : 50000);
    const otherConnection = await addUnappliedConnection(f);
    const req = request('credit', 1000, 0, f.itemId);
    const failureTransactionId = randomUUID();
    let identity: string;
    if (history === 'refund acknowledgment') {
      const refundId = randomUUID();
      const transactionId = randomUUID();
      await f.command(3000, 'succeeded', {
        remote_refund_id: ` ${refundId} `,
        remote_transaction_id: ` ${transactionId} `,
      });
      identity = field === 'refund_id' ? refundId : transactionId;
    } else if (history === 'applied refund failure') {
      const beforeFailure = success(await f.quote(req));
      const refundId = `Refund-${randomUUID()}`;
      await f.db.table('algapay_transaction_identities').insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
        transaction_id: failureTransactionId, original_transaction_id: f.ids.transactionId,
        transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date,
        metadata: { refund_id: ` ${refundId}\t`, payment_id: f.ids.remotePaymentId, status: 'failed' },
      });
      identity = field === 'refund_id' ? refundId : failureTransactionId;
      expect(success(await f.quote(req))).toEqual(beforeFailure);
    } else if (history === 'posted refund') {
      const refund = await f.settle(3000, 'refund', f.ids);
      await linkRepayment(f, refund, 3000);
      identity = field === 'allocation_id' ? refund.allocationId : field === 'refund_id' ? refund.refundId : refund.transactionId;
    } else if (history === 'settlement') {
      identity = field === 'allocation_id' ? f.ids.allocationId : f.ids.transactionId;
    } else if (history === 'won dispute' || history === 'dispute opening') {
      const { disputeId, transactionId, amount } = await recordResolution(f, 'won');
      const openingTransactionId = randomUUID();
      const openingAllocationId = randomUUID();
      await recordDisputeIdentity(f, disputeId, 'opened', openingTransactionId, amount);
      const dispute = f.db.table('algapay_disputes').where({ connection_id: f.ids.connectionId, dispute_id: disputeId });
      await dispute.clone().update({ transaction_id: openingTransactionId, allocation_id: openingAllocationId, opened_at: date });
      if (history === 'dispute opening') {
        identity = field === 'allocation_id' ? openingAllocationId : openingTransactionId;
      } else if (field === 'allocation_id') {
        ({ resolution_allocation_id: identity } = await dispute.first());
      } else {
        identity = field === 'dispute_id' ? disputeId : transactionId;
      }
    } else {
      ({ transactionId: identity } = await f.settle(4000, 'payment_return', f.ids));
    }

    const before = success(await f.quote(req));
    expect(before.capacity.payment.remaining).toBe(remaining);
    if (history === 'refund acknowledgment') {
      expect(before.capacity.payment).toMatchObject({ reversed: 0, pending: 3000 });
    }
    async function quarantine(connectionId: string, value: string, sequence: number) {
      const eventId = randomUUID();
      await f.db.table('algapay_event_inbox').insert({
        tenant: f.tenant, connection_id: connectionId, event_id: eventId, event_type: eventType,
        status: 'quarantined', sequence, schema_version: 1, occurred_at: date,
        request_id: null, external_reference: null, payload: {
          [field]: value,
          ...(eventType === 'payment.failed' && value !== identity ? { payment_id: randomUUID() } : {}),
        },
      });
      return eventId;
    }

    const unrelatedId = field === 'allocation_id'
      ? (await fixture(50000, false, f.ids.connectionId, f.tenant)).ids.allocationId
      : randomUUID();
    await quarantine(f.ids.connectionId, unrelatedId, 1);
    expect(success(await f.quote(req))).toEqual(before);
    await quarantine(otherConnection, identity, 1);
    expect(success(await f.quote(req))).toEqual(before);
    if (history === 'applied refund failure' && field === 'refund_id') {
      await quarantine(f.ids.connectionId, identity.toLowerCase(), 2);
      expect(success(await f.quote(req))).toEqual(before);
    }
    const eventId = await quarantine(f.ids.connectionId, field === 'refund_id' ? ` ${identity}\t` : identity, 3);
    if (history === 'applied refund failure') {
      const other = await fixture(50000, false, f.ids.connectionId, f.tenant);
      const failure = f.db.table('algapay_transaction_identities')
        .where({ connection_id: f.ids.connectionId, transaction_id: failureTransactionId });
      // Keep the local delegation in scope while the original transaction names another settlement.
      await failure.clone().update({ original_transaction_id: other.ids.transactionId });
      expect(success(await f.quote(req))).toEqual(before);
      await failure.clone().update({ original_transaction_id: f.ids.transactionId, applied_at: null });
      expect(success(await f.quote(req))).toEqual(before);
      await failure.update({ applied_at: date });
    }
    const conflict = await f.quote(req);
    expect.soft(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect.soft(conflict).not.toHaveProperty('quote');

    if (field !== 'allocation_id' && eventType !== 'payment.failed') {
      await f.db.table('algapay_reconciliation_discrepancies').insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, delegation_id: f.delegation,
        event_id: eventId, dedupe_key: eventId, conflict_kind: 'identity', detail: 'Resolved fixture event',
        status: 'resolved', resolved_at: date,
      });
      expect(success(await f.quote(req))).toEqual(before);
    }
    await f.db.table('algapay_event_inbox').where({ event_id: eventId }).update({ status: 'applied' });
    expect(success(await f.quote(req))).toEqual(before);
  });

  it.each([
    ['refund', 'dispute_lost', 3000, 47000],
    ['payment_return', 'refund', 4000, 36000],
    ['dispute_lost', 'payment_return', 5000, 45000],
  ] as const)('validates a supplied negative-payment correction kind for %s', async (kind, wrongKind, amount, remaining) => {
    const f = await fixture(kind === 'payment_return' ? 40000 : 50000);
    const { transactionId } = kind === 'dispute_lost'
      ? await recordResolution(f, 'lost') : await f.settle(amount, kind, f.ids);
    if (kind === 'refund') await f.command(amount, 'succeeded', { remote_transaction_id: transactionId });
    const { alga_payment_id: paymentId } = await f.db.table('algapay_allocation_identities')
      .where({ connection_id: f.ids.connectionId, transaction_id: transactionId }).first();
    const payment = f.db.table('invoice_payments').where({ payment_id: paymentId });
    const { metadata } = await payment.clone().first();
    const req = request('credit', 1000, 0, f.itemId);
    const historical = success(await f.quote(req));
    expect(historical.capacity.payment.remaining).toBe(remaining);
    await payment.clone().update({ metadata: { ...metadata, correction_kind: kind } });
    expect(success(await f.quote(req))).toEqual(historical);
    await payment.clone().update({ metadata: { ...metadata, correction_kind: wrongKind } });
    const conflict = await f.quote(req);
    expect.soft(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect.soft(conflict).not.toHaveProperty('quote');
    await payment.clone().update({ metadata });
    expect(success(await f.quote(req))).toEqual(historical);
  });

  it.each([
    'other settlement', 'failed transaction', 'transaction ID', 'allocation ID', 'connection ID',
    'algapay_original_transaction_id', 'algapay_original_payment_id', 'algapay_payment_id',
    'algapay_delegation_id', 'correction_kind', 'historical omissions',
  ] as const)(
    'validates cash effect billing evidence with %s', async conflict => {
      const f = await fixture(25000);
      const other = await f.payment(25000);
      const refund = await f.settle(3000, 'refund', f.ids);
      const otherRefund = await f.settle(3000, 'refund', other);
      const posting = await recordRefundBillingTransaction(f, refund, f.ids, 3000);
      const otherPosting = await recordRefundBillingTransaction(f, otherRefund, other, 3000);
      const { leg } = await linkRepayment(f, refund, 3000, undefined, f.ids, posting.transaction);
      const otherCommand = await f.command(3000, 'succeeded', { remote_transaction_id: otherRefund.transactionId }, other);

      const req = request('credit', 22000, 0, f.itemId);
      const before = success(await f.quote(req));
      expect(before.capacity.payment).toMatchObject({ original: 25000, reversed: 3000, remaining: 22000 });
      const otherBefore = success(await f.quote(req, other));
      expect(otherBefore.capacity.payment).toMatchObject({ reversed: 3000, remaining: 22000 });
      expect(before.current.netPaid).toBe(44000);

      const effects = f.db.table('algapay_adjustment_effects').where({ leg_id: leg, effect_kind: 'cash_reversal' });
      const billing = f.db.table('transactions').where({ transaction_id: posting.transaction });
      if (conflict === 'other settlement') {
        await effects.clone().update({ transaction_id: otherPosting.transaction });
      } else if (conflict === 'failed transaction') {
        await billing.clone().update({ status: 'failed' });
      } else if (conflict === 'transaction ID') {
        await billing.clone().update({ metadata: { ...posting.metadata, algapay_transaction_id: otherRefund.transactionId } });
      } else if (conflict === 'allocation ID') {
        await billing.clone().update({ metadata: { ...posting.metadata, algapay_allocation_id: otherRefund.allocationId } });
      } else if (conflict === 'connection ID') {
        await billing.clone().update({ metadata: { ...posting.metadata, algapay_connection_id: randomUUID() } });
      } else {
        const ownership = {
          algapay_original_transaction_id: other.transactionId,
          algapay_original_payment_id: other.paymentId,
          algapay_payment_id: other.remotePaymentId,
          algapay_delegation_id: (await addInvoiceOnConnection(f)).otherDelegation,
          correction_kind: 'payment_return',
        };
        const overrides = conflict === 'historical omissions'
          ? Object.fromEntries(Object.keys(ownership).map(key => [key, undefined]))
          : { [conflict]: ownership[conflict] };
        await billing.clone().update({ metadata: { ...posting.metadata, ...overrides } });
      }

      if (conflict === 'historical omissions') {
        expect(success(await f.quote(req))).toEqual(before);
      } else {
        for (const result of [await f.quote(req), await f.quote(req, other)]) {
          expect.soft(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
          expect.soft(result).not.toHaveProperty('quote');
        }
      }
      await effects.clone().update({ transaction_id: posting.transaction });
      await billing.clone().update({ status: 'completed', metadata: posting.metadata });
      expect(success(await f.quote(req))).toEqual(before);
      expect(success(await f.quote(req, other))).toEqual(otherBefore);

      await linkRepayment(f, otherRefund, 3000, otherCommand, other, otherPosting.transaction);
      const linked = success(await f.quote(req));
      expect(linked.capacity.payment).toEqual(before.capacity.payment);
      expect(linked.current.netPaid).toBe(44000);
      expect(success(await f.quote(req, other)).capacity.payment).toMatchObject({
        original: 25000, reversed: 3000, pending: 0, remaining: 22000,
      });
    },
  );

  it('holds an unidentified refund acknowledgment until a matching failure is ingested', async () => {
    const f = await fixture();
    const { otherDelegation } = await addInvoiceOnConnection(f);
    const commandId = await f.command(3000, 'succeeded');
    const req = request('credit', 47000, 0, f.itemId);
    const payload = {
      invoice_id: f.ids.invoiceId, payment_id: f.ids.remotePaymentId, original_transaction_id: f.ids.transactionId,
      amount: 3000, currency, remote_transaction_id: 'failed-refund-txn',
    };
    const metadata = { refund_id: 'failed-refund', payment_id: f.ids.remotePaymentId };
    await f.db.table('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
      transaction_id: payload.remote_transaction_id, original_transaction_id: f.ids.transactionId,
      transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date,
      metadata: { ...metadata, status: 'failed' },
    });
    expect(success(await f.quote(req)).capacity.payment).toMatchObject({ reversed: 0, pending: 3000, remaining: 47000 });
    await f.db.table('algapay_command_outbox').where({ command_id: commandId }).update({ payload });
    const released = success(await f.quote(req));
    expect(released.capacity.payment).toMatchObject({ reversed: 0, pending: 0, remaining: 50000 });
    const failure = f.db.table('algapay_transaction_identities')
      .where({ connection_id: f.ids.connectionId, transaction_id: payload.remote_transaction_id });
    await failure.clone().update({ metadata: { ...metadata, status: 'succeeded' } });
    const conflict = await f.quote(req);
    expect.soft(conflict).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect.soft(conflict).not.toHaveProperty('quote');
    await failure.clone().update({ metadata: { ...metadata, status: 'failed' } });
    expect(success(await f.quote(req))).toEqual(released);
    await failure.clone().update({ metadata });
    expect(success(await f.quote(req))).toEqual(released);
    await failure.clone().update({ delegation_id: null });
    expect(success(await f.quote(req))).toEqual(released);
    await failure.update({ delegation_id: otherDelegation });
    const result = await f.quote(req);
    expect.soft(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect.soft(result).not.toHaveProperty('quote');
  });

  it('caps an adjustment at the allocated portion of a settlement after prior and pending refunds', async () => {
    const f = await fixture(40000);
    await f.db.table('algapay_transaction_identities').where({ transaction_id: f.ids.transactionId })
      .update({ amount_minor: 45000 });
    const refund = await f.settle(3000, 'refund', f.ids);
    await f.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId });
    await f.command(2000);
    const result = success(await f.quote(request('credit', 35000, 0, f.itemId)));
    expect(result.capacity.payment).toMatchObject({ original: 45000, reversed: 3000, pending: 2000, remaining: 40000 });
    expect(result.capacity.allocation).toMatchObject({ original: 40000, reversed: 3000, pending: 2000, remaining: 35000 });
    expect(result.capacity.invoice.remaining).toBe(45000);
    expect(await f.quote(request('credit', 35001, 0, f.itemId))).toMatchObject({ code: 'capacity_exceeded' });
  });

  it.each(['amount', 'source'] as const)('rejects conflicting refund %s across the bridge', async conflict => {
    const f = await fixture();
    const refund = await f.settle(3000, 'refund', f.ids);
    await f.db.table('algapay_transaction_identities').where({ transaction_id: refund.transactionId })
      .update({ metadata: { payment_id: f.ids.remotePaymentId, alga_payment_id: refund.paymentId } });
    await f.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId, remote_refund_id: refund.refundId });
    const source = conflict === 'source' ? await f.payment(10000) : f.ids;
    await f.command(conflict === 'amount' ? 3100 : 3000, 'succeeded', { remote_refund_id: refund.refundId }, source);
    expect(await f.quote(request('credit', 1000, 0, f.itemId))).toMatchObject({ code: 'unresolved_evidence' });
  });

  it.each(['missing dispute', 'missing reversal', 'wrong dispute identity', 'verified'] as const)(
    'requires matching loss evidence in both directions (%s)', async history => {
      const f = await fixture();
      const lost = history === 'missing reversal' ? undefined : await f.settle(5000, 'dispute_lost', f.ids);
      if (lost) {
        await f.db.table('algapay_transaction_identities').where({ transaction_id: lost.transactionId }).update({
          metadata: {
            payment_id: f.ids.remotePaymentId, alga_payment_id: lost.paymentId,
            algapay_dispute_id: history === 'wrong dispute identity' ? 'other-dispute' : 'lost', dispute_outcome: 'lost',
          },
        });
      }
      if (history !== 'missing dispute') {
        await f.db.table('algapay_disputes').insert({ tenant: f.tenant,
          connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, delegation_id: f.delegation,
          dispute_id: 'lost', transaction_id: lost?.transactionId ?? 'missing-loss',
          allocation_id: lost?.allocationId ?? 'missing-allocation', original_transaction_id: f.ids.transactionId,
          payment_id: f.ids.remotePaymentId, status: 'lost', amount_minor: 5000, currency_code: currency,
          reason: 'fixture', resolved_at: date, resolution_transaction_id: lost?.transactionId ?? 'missing-loss',
          resolution_allocation_id: lost?.allocationId ?? 'missing-allocation',
        });
      }
      const result = await f.quote(request('credit', 45000, 0, f.itemId));
      if (history === 'verified') {
        expect(success(result).capacity.payment).toMatchObject({ reversed: 5000, remaining: 45000 });
      } else {
        expect(result).toMatchObject({ code: 'unresolved_evidence' });
      }
    },
  );

  it('accounts for returns, lost disputes, and pending or reconciled commands', async () => {
    const f = await fixture();
    const refund = await f.settle(3000, 'refund', f.ids);
    await f.command(3000, 'succeeded', { remote_transaction_id: refund.transactionId, remote_refund_id: refund.refundId });
    await f.settle(4000, 'payment_return', f.ids);
    await recordDisputeIdentity(f, 'lost', 'opened', 'dispute-open', 5000);
    const lost = await f.settle(5000, 'dispute_lost', f.ids);
    await f.db.table('algapay_transaction_identities').where({ transaction_id: lost.transactionId }).update({
      metadata: {
        payment_id: f.ids.remotePaymentId, alga_payment_id: lost.paymentId,
        original_alga_payment_id: f.ids.paymentId, algapay_dispute_id: 'lost', dispute_outcome: 'lost',
      },
    });
    await f.db.table('algapay_disputes').insert({ tenant: f.tenant,
      connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, delegation_id: f.delegation,
      dispute_id: 'lost', transaction_id: 'dispute-open', allocation_id: 'dispute-allocation', original_transaction_id: f.ids.transactionId, payment_id: f.ids.remotePaymentId,
      status: 'lost', amount_minor: 5000, currency_code: currency, reason: 'fixture', opened_at: date, resolved_at: date,
      resolution_transaction_id: lost.transactionId, resolution_allocation_id: lost.allocationId,
    });
    await f.db.table('algapay_reconciliation_discrepancies').insert({ tenant: f.tenant,
      connection_id: f.ids.connectionId, original_transaction_id: f.ids.transactionId,
      dedupe_key: 'dispute:lost', conflict_kind: 'dispute_opened', detail: 'Dispute recorded before loss', status: 'open',
    });
    await f.db.table('algapay_invoice_delegations').where({ delegation_id: f.delegation }).update({
      coordination_state: { reconciliation_required: true, pending_action: 'reconciliation_required', last_dispute_outcome: 'lost' },
    });
    await f.command(1100);
    await f.command(2000, 'in_flight');
    await f.command(1000, 'succeeded', { remote_refund_id: 'awaiting-event' });
    await f.command(1000, 'succeeded', { remote_transaction_id: 'awaiting-transaction' });
    await f.command(1000, 'succeeded', { remote_refund_id: 'awaiting-event', remote_transaction_id: 'awaiting-transaction' });
    await f.command(400, 'succeeded');
    const exact = request('credit', 33500, 0, f.itemId);
    const beforeResolution = success(await f.quote(exact));
    await f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: 'dispute:lost' })
      .update({ status: 'resolved', resolved_at: date });
    const result = success(await f.quote(exact));
    expect(result).toEqual(beforeResolution);
    expect(result.capacity.payment).toMatchObject({ reversed: 12000, legacyPending: 4500, remaining: 33500 });
    expect(result.capacity.invoice).toMatchObject({ reversed: 3000, legacyPending: 4500, remaining: 42500 });
    expect(result.current).toMatchObject({ netPaid: 38000, amountDue: 12000 });
    expect(await f.quote(request('credit', 33501, 0, f.itemId))).toMatchObject({ code: 'capacity_exceeded' });
    await f.db.table('algapay_disputes').where({ dispute_id: 'lost' })
      .update({ resolution_transaction_id: 'unverified-loss' });
    expect(await f.quote(exact)).toMatchObject({ code: 'unresolved_evidence' });
  });

  it.each(['matched', 'cross-settlement', 'conflicting identities', 'missing identity', 'wrong local owner'] as const)(
    'checks posted ACH return ownership (%s)', async history => {
      const f = await fixture(40000);
      const returned = await f.settle(4000, 'payment_return', f.ids);
      const other = await f.payment(10000);
      const remoteId = history === 'cross-settlement' || history === 'conflicting identities'
        ? other.remotePaymentId : f.ids.remotePaymentId;
      await f.db.table('algapay_transaction_identities').where({ transaction_id: returned.transactionId }).update({
        metadata: {
          payment_id: history === 'missing identity' ? undefined : remoteId,
          alga_payment_id: returned.paymentId, algapay_method: 'ach',
          original_alga_payment_id: history === 'wrong local owner' ? other.paymentId : f.ids.paymentId,
        },
      });
      await f.db.table('invoice_payments').where({ payment_id: returned.paymentId }).update({
        metadata: {
          algapay_connection_id: f.ids.connectionId, algapay_delegation_id: f.delegation,
          algapay_transaction_id: returned.transactionId, algapay_allocation_id: returned.allocationId,
          algapay_original_transaction_id: f.ids.transactionId, algapay_original_payment_id: f.ids.paymentId,
          algapay_payment_id: history === 'cross-settlement' ? other.remotePaymentId : f.ids.remotePaymentId,
          correction_kind: 'payment_return', algapay_method: 'ach',
        },
      });
      await f.db.table('algapay_invoice_delegations').where({ delegation_id: f.delegation }).update({
        coordination_state: { reconciliation_required: true, pending_action: 'reconciliation_required' },
      });
      const result = await f.quote(request('credit', 36000, 0, f.itemId));
      if (history === 'matched') {
        expect(success(result).capacity.payment).toMatchObject({ original: 40000, reversed: 4000, pending: 0, remaining: 36000 });
      } else {
        expect(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
        expect(result).not.toHaveProperty('quote');
      }
    },
  );

  it.each([
    ['refund', 3000, 47000], ['dispute_lost', 5000, 45000],
  ] as const)('checks the original local payment on a posted %s transaction', async (kind, amount, remaining) => {
    const f = await fixture();
    const other = await f.payment(5000);
    let transactionId: string;
    if (kind === 'refund') {
      const refund = await f.settle(amount, kind, f.ids);
      await f.command(amount, 'succeeded', { remote_transaction_id: refund.transactionId, remote_refund_id: refund.refundId });
      transactionId = refund.transactionId;
    } else {
      ({ transactionId } = await recordResolution(f, 'lost'));
    }
    const transaction = f.db.table('algapay_transaction_identities')
      .where({ connection_id: f.ids.connectionId, transaction_id: transactionId });
    const { metadata } = await transaction.clone().first();
    const req = request('credit', 1000, 0, f.itemId);
    const capacity = { reversed: amount, pending: 0, remaining };

    expect(success(await f.quote(req)).capacity.payment).toMatchObject(capacity);
    await transaction.clone().update({ metadata: { ...metadata, original_alga_payment_id: f.ids.paymentId } });
    expect(success(await f.quote(req)).capacity.payment).toMatchObject(capacity);
    await transaction.update({ metadata: { ...metadata, original_alga_payment_id: other.paymentId } });
    const result = await f.quote(req);
    expect(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect(result).not.toHaveProperty('quote');
  });

  it('rejects a posted dispute loss whose negative payment names another settlement', async () => {
    const f = await fixture();
    const other = await f.payment(5000);
    const { transactionId } = await recordResolution(f, 'lost');
    const allocation = await f.db.table('algapay_allocation_identities')
      .where({ connection_id: f.ids.connectionId, transaction_id: transactionId }).first();
    const payment = f.db.table('invoice_payments').where({ payment_id: allocation.alga_payment_id });
    const { metadata } = await payment.clone().first();
    const req = request('credit', 45000, 0, f.itemId);

    expect(success(await f.quote(req)).capacity.payment).toMatchObject({ original: 50000, reversed: 5000, remaining: 45000 });
    await payment.update({ metadata: { ...metadata, algapay_payment_id: other.remotePaymentId } });
    expect(await f.quote(req)).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
  });

  it.each([
    ['algapay_dispute_id', 'another-dispute'],
    ['dispute_outcome', 'won'],
  ] as const)('rejects conflicting %s on the negative payment for a posted dispute loss', async (field, value) => {
    const f = await fixture();
    const { disputeId, transactionId } = await recordResolution(f, 'lost');
    const allocation = await f.db.table('algapay_allocation_identities')
      .where({ connection_id: f.ids.connectionId, transaction_id: transactionId }).first();
    const payment = f.db.table('invoice_payments').where({ payment_id: allocation.alga_payment_id });
    const { metadata } = await payment.clone().first();
    const req = request('credit', 45000, 0, f.itemId);
    const consistentMetadata = { ...metadata, algapay_dispute_id: disputeId, dispute_outcome: 'lost' };
    await payment.clone().update({ metadata: consistentMetadata });
    const before = success(await f.quote(req));
    expect(before.capacity.payment).toMatchObject({ original: 50000, reversed: 5000, remaining: 45000 });

    await payment.clone().update({ metadata: { ...consistentMetadata, [field]: value } });
    const result = await f.quote(req);
    expect.soft(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect.soft(result).not.toHaveProperty('quote');

    await payment.update({ metadata });
    expect(success(await f.quote(req))).toEqual(before);
  });

  it.each([
    ['refund', 'transaction', 50000, 3000],
    ['payment_return', 'transaction', 40000, 4000],
    ['refund', 'negative payment', 50000, 3000],
    ['payment_return', 'negative payment', 40000, 4000],
    ['dispute_lost', 'negative payment', 50000, 5000],
  ] as const)('verifies %s delegation ownership on the %s', async (kind, field, original, amount) => {
    const f = await fixture(original);
    const { otherDelegation } = await addInvoiceOnConnection(f);
    const { transactionId } = kind === 'dispute_lost' ? await recordResolution(f, 'lost') : await f.settle(amount, kind, f.ids);
    if (kind === 'refund') await f.command(amount, 'succeeded', { remote_transaction_id: transactionId });
    const transaction = f.db.table('algapay_transaction_identities')
      .where({ connection_id: f.ids.connectionId, transaction_id: transactionId });
    const { metadata: { alga_payment_id: paymentId } } = await transaction.clone().first();
    const payment = f.db.table('invoice_payments').where({ payment_id: paymentId });
    const { metadata } = await payment.clone().first();
    const req = request('credit', 1000, 0, f.itemId);
    const before = success(await f.quote(req));
    expect(before.capacity.payment).toMatchObject({ original, reversed: amount, pending: 0, remaining: original - amount });

    if (field === 'transaction') {
      await transaction.clone().update({ delegation_id: null });
      expect(success(await f.quote(req))).toEqual(before);
      await transaction.update({ delegation_id: otherDelegation });
    } else {
      await payment.clone().update({ metadata: trx.raw("metadata - 'algapay_delegation_id'") });
      expect(success(await f.quote(req))).toEqual(before);
      await payment.update({ metadata: { ...metadata, algapay_delegation_id: otherDelegation } });
    }
    const result = await f.quote(req);
    expect(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect(result).not.toHaveProperty('quote');
  });

  it.each(['opened', 'won', 'lost'] as const)('rejects a cross-settlement dispute %s', async status => {
    const f = await fixture(40000);
    const other = await f.payment(10000);
    const { disputeId, transactionId, amount } = await recordResolution(f, status === 'lost' ? 'lost' : 'won');
    const changedTxn = status === 'opened' ? 'late-opening' : transactionId;
    if (status === 'opened') {
      await recordDisputeIdentity(f, disputeId, 'opened', changedTxn, amount);
    }
    const txns = f.db.table('algapay_transaction_identities');
    const { metadata } = await txns.clone().where({ transaction_id: changedTxn }).first();
    await txns.where({ transaction_id: changedTxn }).update({ metadata: { ...metadata, payment_id: other.remotePaymentId } });
    expect(await f.quote(request('credit', 1000, 0, f.itemId))).toMatchObject({
      kind: 'unavailable', code: 'unresolved_evidence',
    });
  });

  it.each([
    ['won', 'matched'], ['won', 'amount'], ['won', 'status'],
    ['lost', 'matched'], ['lost', 'amount'], ['lost', 'status'],
  ] as const)('checks a late opening after a recorded %s (%s)', async (outcome, evidence) => {
    const f = await fixture();
    const { disputeId, amount } = await recordResolution(f, outcome);
    const openingTxn = 'late-opening';
    const openingAmount = evidence === 'amount' ? amount + 100 : amount;
    await recordDisputeIdentity(f, disputeId, 'opened', openingTxn, openingAmount);
    if (evidence === 'status') {
      await f.db.table('algapay_transaction_identities').where({ transaction_id: openingTxn }).update({
        metadata: { dispute_id: disputeId, payment_id: f.ids.remotePaymentId, status: outcome },
      });
    }
    const req = request('credit', 1000, 0, f.itemId);
    const result = await f.quote(req);
    if (evidence === 'matched') {
      const reversed = outcome === 'lost' ? amount : 0;
      expect(success(result).capacity.payment).toMatchObject({ reversed, pending: 0, remaining: 50000 - reversed });
      // A late opening may create a discrepancy even after the dispute was won.
      await f.db.table('algapay_reconciliation_discrepancies').insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, original_transaction_id: f.ids.transactionId,
        transaction_id: openingTxn, allocation_id: 'late-opening-allocation',
        dedupe_key: `dispute:${disputeId}`, conflict_kind: 'dispute_opened', detail: 'Late opening', status: 'open',
        actual_amount_minor: amount, actual_currency: currency,
      });
      expect(await f.quote(req)).toEqual(result);
      await f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: `dispute:${disputeId}` })
        .update({ status: 'resolved', resolved_at: date });
      expect(await f.quote(req)).toEqual(result);
    } else {
      expect(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    }
  });

  it('blocks a snapshot currency mismatch linked only by payment ID in discrepancy history', async () => {
    const f = await fixture();
    const { otherInvoice, otherDelegation } = await addInvoiceOnConnection(f);
    const otherConnection = await addUnappliedConnection(f);
    const quote = () => f.quote(request('credit', 50000, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(50000);

    const transactionId = randomUUID();
    const allocationId = randomUUID();
    const identity = {
      tenant: f.tenant, connection_id: f.ids.connectionId, transaction_id: transactionId,
      amount_minor: 5000, currency_code: 'EUR', applied_at: null,
    };
    await f.db.table('algapay_transaction_identities').insert({
      ...identity, delegation_id: otherDelegation, transaction_kind: 'payment_quarantined', first_event_id: null,
      metadata: { payment_id: f.ids.remotePaymentId, quarantine_reason: 'currency_mismatch' },
    });
    await f.db.table('algapay_allocation_identities').insert({
      ...identity, allocation_id: allocationId, invoice_id: otherInvoice,
    });
    expect(success(await quote())).toEqual(before);

    const history = (paymentId: string) => JSON.stringify([{
      action: 'detected', at: date, actor_id: null, note: 'Currency mismatch',
      metadata: { event_id: null, payment_id: paymentId },
    }]);
    const dedupeKey = `currency:${transactionId}`;
    await f.db.table('algapay_reconciliation_discrepancies').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: otherInvoice, delegation_id: otherDelegation,
      event_id: null, transaction_id: transactionId, allocation_id: allocationId, actual_amount_minor: 5000,
      expected_currency: currency, actual_currency: 'EUR', history: history(f.ids.remotePaymentId),
      dedupe_key: dedupeKey, conflict_kind: 'currency', detail: 'Currency mismatch', status: 'open',
    });
    expectUnresolvedEvidence(await quote());
    const conflict = f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: dedupeKey });
    await conflict.clone().update({ status: 'resolved', resolved_at: date });
    expect(success(await quote())).toEqual(before);
    await conflict.clone().update({ status: 'open', resolved_at: null, history: history(randomUUID()) });
    expect(success(await quote())).toEqual(before);
    await conflict.update({ connection_id: otherConnection, delegation_id: null, history: history(f.ids.remotePaymentId) });
    expect(success(await quote())).toEqual(before);
  });

  it.each(['refund', 'dispute'])('blocks snapshot conflicts linked only by %s ID in discrepancy history', async kind => {
    const f = await fixture();
    const otherConnection = await addUnappliedConnection(f);
    const refund = kind === 'refund' ? await f.settle(3000, 'refund', f.ids) : null;
    if (refund) await linkRepayment(f, refund, 3000);
    const id = refund ? refund.refundId : (await recordResolution(f, 'won')).disputeId;
    const remaining = refund ? 47000 : 50000;
    const quote = () => f.quote(request('credit', remaining, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(remaining);

    const transactionId = randomUUID();
    const dedupeKey = `missing_original:${transactionId}`;
    const history = (reference: string) => JSON.stringify([{
      action: 'detected', at: date, actor_id: null, note: 'Original transaction missing',
      metadata: refund ? { refund_id: `\u00a0${reference}\t`, event_id: null }
        : { dispute_id: reference, outcome: 'lost', event_id: null },
    }]);
    await f.db.table('algapay_reconciliation_discrepancies').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: null, delegation_id: null, event_id: null,
      transaction_id: transactionId, allocation_id: randomUUID(), original_transaction_id: randomUUID(),
      actual_amount_minor: refund ? 3000 : 5000, actual_currency: currency, history: history(id),
      dedupe_key: dedupeKey, conflict_kind: 'identity', detail: 'Original transaction missing', status: 'open',
    });
    expectUnresolvedEvidence(await quote());
    const conflict = f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: dedupeKey });
    await conflict.clone().update({ status: 'resolved', resolved_at: date });
    expect(success(await quote())).toEqual(before);
    await conflict.clone().update({ status: 'open', resolved_at: null, history: history(`${id}-other`) });
    expect(success(await quote())).toEqual(before);
    await conflict.update({ connection_id: otherConnection, history: history(id) });
    expect(success(await quote())).toEqual(before);
  });

  function expectUnresolvedEvidence(result: AdjustmentQuoteResult) {
    expect.soft(result.kind).toBe('unavailable');
    expect.soft(result).toHaveProperty('code', 'unresolved_evidence');
    expect.soft(result).not.toHaveProperty('quote');
  }

  it('blocks both invoices when an open dispute names another settlement by remote payment ID', async () => {
    const a = await fixture();
    const b = await fixture(50000, false, a.ids.connectionId, a.tenant);
    const otherConnection = await addUnappliedConnection(a);
    const quoteA = () => a.quote(request('credit', 1000, 0, a.itemId));
    const quoteB = () => b.quote(request('credit', 1000, 0, b.itemId));
    const beforeA = success(await quoteA());
    const beforeB = success(await quoteB());
    expect(beforeB.capacity.payment.remaining).toBe(50000);
    const disputeId = randomUUID();
    const dispute = {
      tenant: b.tenant, connection_id: b.ids.connectionId, invoice_id: b.ids.invoiceId, delegation_id: b.delegation,
      dispute_id: disputeId, payment_id: a.ids.remotePaymentId, original_transaction_id: b.ids.transactionId,
      transaction_id: randomUUID(), allocation_id: randomUUID(), status: 'opened',
      amount_minor: 3000, currency_code: currency, reason: 'Fixture dispute',
    };
    await b.db.table('algapay_disputes').insert(dispute);
    function expectBlocked(result: AdjustmentQuoteResult) {
      expect.soft(result).toMatchObject({ kind: 'unavailable', code: 'open_dispute' });
      expect.soft(result).not.toHaveProperty('quote');
    }
    expectBlocked(await quoteA());
    expectBlocked(await quoteB());

    await b.db.table('algapay_disputes').where({ connection_id: b.ids.connectionId, dispute_id: disputeId })
      .update({ payment_id: b.ids.remotePaymentId });
    expect(success(await quoteA())).toEqual(beforeA);
    expectBlocked(await quoteB());

    await b.db.table('algapay_disputes').insert({
      ...dispute, connection_id: otherConnection, delegation_id: null, invoice_id: null,
    });
    expect(success(await quoteA())).toEqual(beforeA);
  });

  it.each(['acknowledgment', 'applied failure'] as const)(
    'blocks a discrepancy identified only by the refund transaction from an %s', async state => {
      const f = await fixture();
      const other = await fixture(50000, false, f.ids.connectionId, f.tenant);
      const otherConnection = await addUnappliedConnection(f);
      const transactionId = randomUUID();
      const refundId = randomUUID();
      const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
      const unrelatedQuote = () => other.quote(request('credit', 1000, 0, other.itemId));
      const unrelatedBefore = success(await unrelatedQuote());
      if (state === 'applied failure') {
        // Only the failure supplies the transaction ID. The command matches by refund ID.
        await f.command(3000, 'succeeded', { remote_refund_id: refundId });
        expect(success(await quote()).capacity.payment.remaining).toBe(47000);
        await f.db.table('algapay_transaction_identities').insert({
          tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
          transaction_id: transactionId, original_transaction_id: f.ids.transactionId,
          transaction_kind: 'refund_failed', amount_minor: 3000, currency_code: currency, applied_at: date,
          metadata: { refund_id: refundId, payment_id: f.ids.remotePaymentId, status: 'failed' },
        });
      } else {
        await f.command(3000, 'succeeded', { remote_transaction_id: transactionId });
      }
      const before = success(await quote());
      expect(before.capacity.payment.remaining).toBe(state === 'applied failure' ? 50000 : 47000);
      expect(await f.db.table('algapay_event_inbox').first()).toBeUndefined();
      const key = randomUUID();
      const discrepancy = f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: key });
      await f.db.table('algapay_reconciliation_discrepancies').insert({
        tenant: f.tenant, connection_id: otherConnection, transaction_id: transactionId,
        original_transaction_id: randomUUID(), dedupe_key: key, conflict_kind: 'identity',
        detail: 'Unknown original transaction', status: 'open',
      });
      expect(success(await quote())).toEqual(before);
      await discrepancy.clone().update({ connection_id: f.ids.connectionId, transaction_id: randomUUID() });
      expect(success(await quote())).toEqual(before);
      await discrepancy.clone().update({ transaction_id: transactionId });
      expectUnresolvedEvidence(await quote());
      expect(success(await unrelatedQuote())).toEqual(unrelatedBefore);
      await discrepancy.update({ status: 'resolved', resolved_at: date });
      expect(success(await quote())).toEqual(before);
    },
  );

  async function recordLateOpening(
    f: Awaited<ReturnType<typeof fixture>>, disputeId: string, amount: number,
  ) {
    const transactionId = randomUUID();
    const allocationId = randomUUID();
    await recordDisputeIdentity(f, disputeId, 'opened', transactionId, amount);
    await f.db.table('algapay_reconciliation_discrepancies').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, original_transaction_id: f.ids.transactionId,
      transaction_id: transactionId, allocation_id: allocationId, actual_amount_minor: amount, actual_currency: currency,
      dedupe_key: `dispute:${disputeId}`, conflict_kind: 'dispute_opened', detail: 'Late opening', status: 'resolved', resolved_at: date,
    });
    return { transactionId, allocationId };
  }

  it('blocks both invoices when a verified late opening claims an applied payment allocation', async () => {
    const a = await fixture('snapshot');
    const b = await fixture('snapshot', false, a.ids.connectionId, a.tenant);
    const win = await recordResolution(a, 'won', randomUUID(), {
      transactionId: randomUUID(), allocationId: randomUUID(),
    });
    const late = await recordLateOpening(a, win.disputeId, win.amount);
    const issue = a.db.table('algapay_reconciliation_discrepancies')
      .where({ connection_id: a.ids.connectionId, dedupe_key: `dispute:${win.disputeId}` });
    await issue.clone().update({ status: 'open', resolved_at: null });
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(50000);
    expect(beforeB.capacity.payment.remaining).toBe(50000);

    await issue.clone().update({ allocation_id: b.ids.allocationId });
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await issue.clone().update({ status: 'resolved', resolved_at: date });
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await issue.clone().update({ allocation_id: late.allocationId });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);

    for (const other of [await fixture('snapshot', false, undefined, a.tenant), await fixture('snapshot', false, a.ids.connectionId)]) {
      const isolated = success(await quote(other));
      await issue.clone().update({ allocation_id: other.ids.allocationId });
      expect(success(await quote(other))).toEqual(isolated);
      expect(success(await quote(a))).toEqual(beforeA);
      expect(success(await quote(b))).toEqual(beforeB);
    }
  });

  it.each(['payment', 'return'])('checks %s billing against a verified foreign late-opening allocation', async kind => {
    const a = await fixture('snapshot');
    const b = await fixture('snapshot', false, a.ids.connectionId, a.tenant);
    async function lateWin(owner: typeof a) {
      const win = await recordResolution(owner, 'won', randomUUID(), {
        transactionId: randomUUID(), allocationId: randomUUID(),
      });
      const late = await recordLateOpening(owner, win.disputeId, win.amount);
      const issue = owner.db.table('algapay_reconciliation_discrepancies')
        .where({ connection_id: owner.ids.connectionId, dedupe_key: `dispute:${win.disputeId}` });
      await issue.clone().update({ status: 'open', resolved_at: null });
      return { ...late, issue, amount: win.amount };
    }
    await a.command(3000, 'succeeded', { remote_transaction_id: randomUUID() });
    const late = await lateWin(a);
    if (kind === 'return') await snapshotReversal(b, 'return');
    const billing = b.db.table('transactions').where({
      invoice_id: b.ids.invoiceId, type: kind === 'payment' ? 'payment' : 'payment_reversal', status: 'completed',
    });
    const { metadata } = await billing.clone().first();
    const claim = (algapay_allocation_id: string) => billing.clone().update({ metadata: { ...metadata, algapay_allocation_id } });
    const quote = (owner: typeof a) => owner.quote(request('credit', 1000, 0, owner.itemId));
    const beforeA = success(await quote(a));
    const beforeB = success(await quote(b));
    expect(beforeA.capacity.payment.remaining).toBe(47000);
    expect(beforeB.capacity.payment.remaining).toBe(kind === 'return' ? 46000 : 50000);

    await claim(late.allocationId);
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    // Resolution clears the review hold but does not erase verified ownership.
    await late.issue.clone().update({ status: 'resolved', resolved_at: date });
    expectUnresolvedEvidence(await quote(a));
    expectUnresolvedEvidence(await quote(b));
    await late.issue.clone().update({ actual_amount_minor: late.amount + 1 });
    expect(success(await quote(a))).toEqual(beforeA);
    expectUnresolvedEvidence(await quote(b));
    await late.issue.update({ actual_amount_minor: late.amount, status: 'open', resolved_at: null });
    await billing.clone().update({ metadata });
    expect(success(await quote(a))).toEqual(beforeA);
    expect(success(await quote(b))).toEqual(beforeB);

    for (const other of [await fixture('snapshot', false, undefined, a.tenant), await fixture('snapshot', false, a.ids.connectionId)]) {
      const opening = await lateWin(other);
      const isolated = success(await quote(other));
      await claim(opening.allocationId);
      expect(success(await quote(other))).toEqual(isolated);
      expect(success(await quote(a))).toEqual(beforeA);
      expectUnresolvedEvidence(await quote(b));
    }
  });

  it.each(['won', 'lost'] as const)('matches quarantined events solely by late-opening allocation after %s', async outcome => {
    const f = await fixture();
    const otherConnection = await addUnappliedConnection(f);
    const { disputeId, amount } = await recordResolution(f, outcome);
    const { allocationId } = await recordLateOpening(f, disputeId, amount);
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(outcome === 'won' ? 50000 : 45000);

    const eventId = randomUUID();
    await f.db.table('algapay_event_inbox').insert({
      tenant: f.tenant, connection_id: otherConnection, event_id: eventId, event_type: 'dispute.opened',
      status: 'quarantined', sequence: 1, schema_version: 1, occurred_at: date,
      request_id: null, external_reference: null, payload: { allocation_id: allocationId },
    });
    expect(success(await quote())).toEqual(before);
    const event = f.db.table('algapay_event_inbox').where({ event_id: eventId });
    await event.clone().update({ connection_id: f.ids.connectionId });
    expectUnresolvedEvidence(await quote());
    // A resolved opening still identifies the allocation for a separate inbox event.
    const opening = f.db.table('algapay_reconciliation_discrepancies')
      .where({ connection_id: f.ids.connectionId, dedupe_key: `dispute:${disputeId}` });

    await opening.clone().update({ actual_amount_minor: amount + 1 });
    expect(success(await quote())).toEqual(before);
    await opening.update({ actual_amount_minor: amount });
    await event.update({ status: 'applied' });
    expect(success(await quote())).toEqual(before);
  });

  it.each([
    'opening transaction', 'win transaction', 'opening allocation', 'win allocation',
    'late opening allocation', 'late opening transaction',
  ] as const)('blocks an identity discrepancy matching only the %s', async identity => {
    const f = await fixture();
    const otherConnection = await addUnappliedConnection(f);
    const win = await recordResolution(f, 'won');
    const opening = identity.startsWith('late')
      ? await recordLateOpening(f, win.disputeId, win.amount)
      : { transactionId: randomUUID(), allocationId: randomUUID() };
    if (!identity.startsWith('late')) {
      await recordDisputeIdentity(f, win.disputeId, 'opened', opening.transactionId, win.amount);
      await f.db.table('algapay_disputes').where({ connection_id: f.ids.connectionId, dispute_id: win.disputeId })
        .update({ transaction_id: opening.transactionId, allocation_id: opening.allocationId, opened_at: date });
    }
    const quote = () => f.quote(request('credit', 1000, 0, f.itemId));
    const before = success(await quote());
    expect(before.capacity.payment.remaining).toBe(50000);

    const matching = identity.startsWith('win') ? win : opening;
    const transactionId = identity.endsWith('transaction') ? matching.transactionId : randomUUID();
    const allocationId = identity.endsWith('allocation') ? matching.allocationId : randomUUID();
    const dedupeKey = `reversal_identity_conflict:${transactionId}`;
    await f.db.table('algapay_reconciliation_discrepancies').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: null, delegation_id: null,
      transaction_id: transactionId, allocation_id: allocationId, original_transaction_id: randomUUID(),
      dedupe_key: dedupeKey, conflict_kind: 'identity', detail: 'Conflicting original transaction', status: 'open',
    });
    expectUnresolvedEvidence(await quote());
    const conflict = f.db.table('algapay_reconciliation_discrepancies').where({ dedupe_key: dedupeKey });
    await conflict.clone().update({ status: 'resolved', resolved_at: date });
    expect(success(await quote())).toEqual(before);
    await conflict.clone().update({ status: 'open', resolved_at: null, connection_id: otherConnection });
    expect(success(await quote())).toEqual(before);
    await conflict.update({ connection_id: f.ids.connectionId, transaction_id: randomUUID(), allocation_id: randomUUID() });
    expect(success(await quote())).toEqual(before);
  });

  it.each(['won', 'lost'] as const)('checks the delegation of a %s resolution transaction', async outcome => {
    const f = await fixture();
    const { otherDelegation } = await addInvoiceOnConnection(f);
    const { transactionId, amount } = await recordResolution(f, outcome);
    const req = request('credit', 1000, 0, f.itemId);
    const reversed = outcome === 'lost' ? amount : 0;
    const capacity = { reversed, pending: 0, remaining: 50000 - reversed };
    expect(success(await f.quote(req)).capacity.payment).toMatchObject(capacity);

    const resolution = f.db.table('algapay_transaction_identities')
      .where({ connection_id: f.ids.connectionId, transaction_id: transactionId });
    await resolution.clone().update({ delegation_id: null });
    expect(success(await f.quote(req)).capacity.payment).toMatchObject(capacity);

    await resolution.update({ delegation_id: otherDelegation });
    const result = await f.quote(req);
    expect(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    expect(result).not.toHaveProperty('quote');
  });

  it.each(['discrepancy invoice', 'discrepancy delegation', 'opening delegation'] as const)(
    'checks late-opening ownership after a win (%s)', async evidence => {
      const f = await fixture();
      const { otherInvoice, otherDelegation } = await addInvoiceOnConnection(f);

      const { disputeId, amount } = await recordResolution(f, 'won');
      const openingTxn = 'late-opening';
      await recordDisputeIdentity(f, disputeId, 'opened', openingTxn, amount);
      const dedupeKey = `dispute:${disputeId}`;
      const discrepancies = f.db.table('algapay_reconciliation_discrepancies');
      await discrepancies.clone().insert({
        tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, delegation_id: f.delegation,
        original_transaction_id: f.ids.transactionId, transaction_id: openingTxn, allocation_id: 'late-opening-allocation',
        dedupe_key: dedupeKey, conflict_kind: 'dispute_opened', detail: 'Late opening', status: 'open',
        actual_amount_minor: amount, actual_currency: currency,
      });
      const req = request('credit', 50000, 0, f.itemId);
      expect(success(await f.quote(req)).capacity.payment).toMatchObject({ reversed: 0, pending: 0, remaining: 50000 });

      // The matching original transaction keeps both rows in scope if their ownership fields change.
      if (evidence === 'opening delegation') {
        await f.db.table('algapay_transaction_identities').where({ connection_id: f.ids.connectionId, transaction_id: openingTxn })
          .update({ delegation_id: otherDelegation });
      } else {
        await discrepancies.where({ connection_id: f.ids.connectionId, dedupe_key: dedupeKey })
          .update(evidence === 'discrepancy invoice' ? { invoice_id: otherInvoice } : { delegation_id: otherDelegation });
      }
      const result = await f.quote(req);
      expect(result).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
      expect(result).not.toHaveProperty('quote');
    },
  );

  const discrepancyFields = ['actual_amount_minor', 'actual_currency', 'original_transaction_id'] as const;
  it.each((['separate opening', 'reused loss ID'] as const).flatMap(history =>
    ([...discrepancyFields, 'optional fields absent', 'transaction_id'] as const).map(field => ({ history, field })),
  ))('checks late-opening discrepancy evidence after a loss ($history, $field)', async ({ history, field }) => {
    const f = await fixture();
    const other = await f.payment(5000);
    const { disputeId, transactionId, amount } = await recordResolution(f, 'lost');
    const identities = f.db.table('algapay_transaction_identities').where({ connection_id: f.ids.connectionId });
    const openingTxn = history === 'separate opening' ? 'late-opening' : transactionId;
    if (history === 'separate opening') {
      await recordDisputeIdentity(f, disputeId, 'opened', openingTxn, amount);
    } else {
      expect(await identities.clone().where({ transaction_kind: 'dispute_opened' })).toEqual([]);
    }
    const dedupeKey = `dispute:${disputeId}`;
    const discrepancies = f.db.table('algapay_reconciliation_discrepancies');
    await discrepancies.clone().insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, invoice_id: f.ids.invoiceId, delegation_id: f.delegation,
      dedupe_key: dedupeKey, conflict_kind: 'dispute_opened', detail: 'Late opening', status: 'open',
      transaction_id: openingTxn, allocation_id: 'late-opening-allocation', original_transaction_id: f.ids.transactionId,
      actual_amount_minor: amount, actual_currency: currency,
    });
    const req = request('credit', 1000, 0, f.itemId);
    const expectedCapacity = { reversed: 5000, pending: 0, remaining: 45000 };
    const before = success(await f.quote(req));
    expect(before.capacity.payment).toMatchObject(expectedCapacity);

    const discrepancy = discrepancies.where({ connection_id: f.ids.connectionId, dedupe_key: dedupeKey });
    if (field === 'optional fields absent') {
      await discrepancy.update({ actual_amount_minor: null, actual_currency: null, original_transaction_id: null });
      expect(success(await f.quote(req))).toEqual(before);
      await discrepancy.clone().update({ status: 'resolved', resolved_at: date });
      expect(success(await f.quote(req))).toEqual(before);
    } else {
      const contradictions = {
        actual_amount_minor: amount + 100, actual_currency: 'CAD',
        original_transaction_id: other.transactionId, transaction_id: other.transactionId,
      };
      await discrepancy.update({ [field]: contradictions[field] });
      expect(await f.quote(req)).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    }
  });

  it.each(['opening allocation', 'unrelated applied allocation', 'missing allocation'] as const)(
    'rejects a posted loss with %s as its resolution allocation', async evidence => {
      const f = await fixture();
      const { disputeId, amount } = await recordResolution(f, 'lost');
      const openingTxn = 'dispute-open';
      const openingAllocation = 'opening-allocation';
      await recordDisputeIdentity(f, disputeId, 'opened', openingTxn, amount);
      const unrelated = await f.settle(1000, 'payment_return', f.ids);
      const row = f.db.table('algapay_disputes').where({ dispute_id: disputeId });
      // The opening was recorded before the loss. Its identifiers are retained.
      await row.clone().update({ transaction_id: openingTxn, allocation_id: openingAllocation, opened_at: date });
      const req = request('credit', 1000, 0, f.itemId);
      expect(success(await f.quote(req)).capacity.payment).toMatchObject({ reversed: 6000, remaining: 44000 });
      const allocationId = evidence === 'opening allocation' ? openingAllocation
        : evidence === 'unrelated applied allocation' ? unrelated.allocationId : null;
      await row.update({ resolution_allocation_id: allocationId });
      expect(await f.quote(req)).toMatchObject({ kind: 'unavailable', code: 'unresolved_evidence' });
    },
  );

  it('T007 counts spent credit, consumed offsets and outstanding replacement entitlements once across settlements', async () => {
    const f = await fixture(29000);
    await f.db.table('algapay_transaction_identities').where({
      connection_id: f.ids.connectionId, transaction_id: f.ids.transactionId,
    }).update({ amount_minor: 31000 });
    const other = await f.payment(24000);
    await f.settle(3000, 'payment_return', f.ids);
    await f.command(2000);
    const ledger = algapayAdjustmentTables(trx, f.tenant);
    const actor = randomUUID();
    await f.db.table('users').insert({ tenant: f.tenant,
      user_id: actor, username: actor, email: `${actor}@example.test`, hashed_password: 'disabled', user_type: 'internal',
    });
    const adjustment = randomUUID();
    const cashLeg = randomUUID();
    const creditLeg = randomUUID();
    const original = randomUUID();
    const replacement = randomUUID();
    const attempts = [randomUUID(), randomUUID(), randomUUID()];
    const reservedAdjustment = randomUUID();
    const reversal = await f.settle(10000, 'refund', other);
    const command = await f.command(10000, 'succeeded', { remote_refund_id: reversal.refundId }, other);
    const intent = {
      connection_id: f.ids.connectionId, source_invoice_id: f.ids.invoiceId, source_payment_id: other.paymentId,
      source_transaction_id: other.transactionId, source_allocation_id: other.allocationId,
      client_id: f.clientId, billing_profile_id: f.profile, currency_code: currency, reason: 'fixture',
      actor_user_id: actor, quote_version: 'v1', payload_fingerprint: 'fixture', discount_minor: 0, tax_minor: 0,
    };
    const leg = { connection_id: f.ids.connectionId, billing_profile_id: f.profile };
    await ledger.adjustments().insert([
      { ...intent, adjustment_id: adjustment, mode: 'split', gross_minor: 15000, discounted_base_minor: 15000,
        cash_minor: 10000, credit_minor: 5000, submission_key: adjustment },
      { ...intent, adjustment_id: reservedAdjustment, mode: 'refund', gross_minor: 9000, discounted_base_minor: 9000,
        cash_minor: 9000, credit_minor: 0, submission_key: reservedAdjustment },
    ]);
    await ledger.legs().insert([
      { ...leg, adjustment_id: adjustment, leg_id: cashLeg, kind: 'cash', state: 'succeeded', reserved_minor: 10000 },
      { ...leg, adjustment_id: adjustment, leg_id: creditLeg, kind: 'credit', state: 'succeeded', reserved_minor: 5000 },
      { ...leg, adjustment_id: reservedAdjustment, leg_id: original, kind: 'cash', state: 'replaced', reserved_minor: 9000 },
      { ...leg, adjustment_id: reservedAdjustment, leg_id: replacement, kind: 'credit', state: 'failed',
        reserved_minor: 9000, replaces_leg_id: original, resolved_at: date },
    ]);
    await ledger.attempts().insert([
      { adjustment_id: adjustment, leg_id: cashLeg, connection_id: f.ids.connectionId,
        attempt_id: attempts[0], attempt_number: 1, state: 'succeeded', command_id: command },
      { adjustment_id: adjustment, leg_id: creditLeg, connection_id: f.ids.connectionId,
        attempt_id: attempts[1], attempt_number: 1, state: 'succeeded' },
      { adjustment_id: reservedAdjustment, leg_id: replacement, connection_id: f.ids.connectionId,
        attempt_id: attempts[2], attempt_number: 1, state: 'failed', resolved_at: date },
      { adjustment_id: reservedAdjustment, leg_id: replacement, connection_id: f.ids.connectionId,
        attempt_id: randomUUID(), attempt_number: 2, supersedes_attempt_number: 1, state: 'failed', resolved_at: date },
    ]);
    const components = { tax_minor: 0, discount_minor: 0, tax_components: [], accounting_dimensions: {} };
    const splitComponent = randomUUID();
    const heldComponent = randomUUID();
    await ledger.components().insert([
      { ...components, adjustment_id: adjustment, component_id: splitComponent, source_item_id: f.itemId,
        source_invoice_id: f.ids.invoiceId, quantity: '1.125', discounted_base_minor: 15000, gross_minor: 15000 },
      { ...components, adjustment_id: reservedAdjustment, component_id: heldComponent, source_item_id: f.itemId,
        source_invoice_id: f.ids.invoiceId, quantity: '1', discounted_base_minor: 9000, gross_minor: 9000 },
    ]);
    await ledger.componentAllocations().insert([
      { ...components, adjustment_id: adjustment, component_id: splitComponent, leg_id: cashLeg,
        discounted_base_minor: 10000, gross_minor: 10000 },
      { ...components, adjustment_id: adjustment, component_id: splitComponent, leg_id: creditLeg,
        discounted_base_minor: 5000, gross_minor: 5000 },
      { ...components, adjustment_id: reservedAdjustment, component_id: heldComponent, leg_id: original,
        discounted_base_minor: 9000, gross_minor: 9000 },
    ]);
    const note = randomUUID();
    await ledger.creditOrigins().insert({ credit_origin_id: creditLeg, billing_profile_id: f.profile });
    await f.db.table('invoices').insert({ tenant: f.tenant,
      invoice_id: note, client_id: f.clientId, billing_profile_id: f.profile, invoice_number: note,
      invoice_date: date, due_date: date, finalized_at: date, total_amount: -5000, status: 'sent',
      currency_code: currency, invoice_type: 'credit_note', refund_origin_leg_id: creditLeg,
    });
    const transaction = async (type: string, amount: number, invoice = f.ids.invoiceId) => {
      const id = randomUUID();
      await f.db.table('transactions').insert({ tenant: f.tenant,
        transaction_id: id, type, amount, invoice_id: invoice, client_id: f.clientId, currency_code: currency,
        billing_profile_id: f.profile, status: 'completed',
        refund_origin_leg_id: invoice === note ? creditLeg : null,
      });
      return id;
    };
    const { transaction: cash } = await recordRefundBillingTransaction(f, reversal, other, 10000);
    const offset = await transaction('credit_application', -10000);
    const issuance = await transaction('credit_issuance_from_negative_invoice', 5000, note);
    const creditId = randomUUID();
    const applied = randomUUID();
    await f.db.table('credit_tracking').insert({ tenant: f.tenant,
      credit_id: creditId, transaction_id: issuance, client_id: f.clientId, currency_code: currency,
      billing_profile_id: f.profile, refund_origin_leg_id: creditLeg, amount: 5000, remaining_amount: 0, is_expired: false,
    });
    await f.db.table('credit_allocations').insert({ tenant: f.tenant,
      allocation_id: applied, transaction_id: offset, invoice_id: f.ids.invoiceId,
      billing_profile_id: f.profile, amount: 10000,
    });
    await f.db.table('invoices').where({ invoice_id: f.ids.invoiceId }).update({ credit_applied: 10000 });
    await ledger.effects().insert([
      { adjustment_id: adjustment, leg_id: cashLeg, attempt_id: attempts[0], effect_kind: 'cash_reversal',
        source_effect_key: cash, transaction_id: cash, amount_minor: 10000, reversal_payment_id: reversal.paymentId },
      { adjustment_id: adjustment, leg_id: cashLeg, attempt_id: attempts[0], effect_kind: 'consumed_adjustment',
        source_effect_key: offset, transaction_id: offset, amount_minor: 10000, credit_allocation_id: applied },
      { adjustment_id: adjustment, leg_id: creditLeg, attempt_id: attempts[1], effect_kind: 'credit_issuance',
        source_effect_key: issuance, transaction_id: issuance, amount_minor: 5000,
        credit_tracking_id: creditId, credit_note_invoice_id: note },
    ]);
    const req = request('credit', 24000, 0, f.itemId);
    const quote = success(await f.quote(req));
    expect(quote.capacity.payment).toMatchObject({ original: 31000, reversed: 3000, legacyPending: 2000, remaining: 26000 });
    expect(quote.capacity.allocation).toMatchObject({ original: 29000, reversed: 3000, legacyPending: 2000, remaining: 24000 });
    expect(await readAlgaPayLegacyRefundCapacity(trx, f.tenant, f.ids)).toMatchObject({ remaining: 24000 });
    expect(quote.capacity.invoice).toMatchObject({
      reversed: 10000, issuedCredit: 5000, legacyPending: 2000, reserved: 9000, remaining: 24000,
    });
    expect(quote.lineLimits[0]).toMatchObject({ gross: 26000, quantity: '3' });
    expect(quote.current).toMatchObject({ netPaid: 40000, amountDue: 0, availableFutureCredit: 0 });
    expect(await f.quote(request('credit', 1, 0, f.itemId), other)).toMatchObject({ code: 'capacity_exceeded' });

    const whole: AdjustmentQuoteRequest = {
      ...req, mode: 'credit', selection: { kind: 'lines', lines: [{ lineId: f.itemId, kind: 'quantity', quantity: '3.000001' }] },
    };
    expect(await f.quote(whole)).toMatchObject({ kind: 'invalid', field: 'quantity' });
    expect(await f.quote({ ...whole, gross: 26000, futureCredit: 26000,
      selection: { kind: 'lines', lines: [{ lineId: f.itemId, kind: 'whole' }] },
    })).toMatchObject({ code: 'capacity_exceeded' });
    expect(quote.projectedLineLimits).toMatchObject([{ gross: 2000 }]);
  });

  it('preserves sale lines after fulfilled repayment and quotes a replacement settlement', async () => {
    const f = await fixture();
    const repayment = await f.settle(7500, 'refund', f.ids);
    const command = await f.command(7500, 'in_flight');
    await linkRepayment(f, repayment, 7500, command);

    const req = request('credit', 7500, 0, f.itemId);
    const afterRepayment = success(await f.quote(req));
    expect(afterRepayment.capacity.payment).toMatchObject({ reversed: 7500, pending: 0, remaining: 42500 });
    expect(afterRepayment.capacity.invoice.remaining).toBe(50000);
    expect(afterRepayment.lineLimits[0]).toMatchObject({ gross: 50000, quantity: '5.125' });
    expect(afterRepayment.current).toMatchObject({ netPaid: 42500, amountDue: 7500 });
    const replacement = await f.payment(7500);
    const afterReplacement = success(await f.quote(req, replacement));
    expect(afterReplacement.capacity.payment.remaining).toBe(7500);
    expect(afterReplacement.capacity.invoice.remaining).toBe(50000);
    expect(afterReplacement.current).toMatchObject({ netPaid: 50000, amountDue: 0 });

    const failureId = 'conflicting-repayment-failure';
    await f.db.table('algapay_transaction_identities').insert({
      tenant: f.tenant, connection_id: f.ids.connectionId, delegation_id: f.delegation,
      transaction_id: failureId, original_transaction_id: f.ids.transactionId,
      transaction_kind: 'refund_failed', amount_minor: 7500, currency_code: currency, applied_at: date,
      metadata: { payment_id: f.ids.remotePaymentId, status: 'failed' },
    });
    await f.db.table('algapay_command_outbox').where({ command_id: command }).update({
      payload: {
        invoice_id: f.ids.invoiceId, payment_id: f.ids.remotePaymentId, original_transaction_id: f.ids.transactionId,
        amount: 7500, currency, remote_transaction_id: failureId,
      },
    });
    expect(await f.quote(req)).toMatchObject({ code: 'unresolved_evidence' });
  });

  it.each(['return', 'two returns', 'dispute loss', 'posted return', 'posted dispute loss'] as const)(
    'quotes the full invoice on a replacement after a %s', async history => {
      // Posted histories run the reversal and the replacement through the real
      // posting code, including the delegation state that a return leaves behind.
      const posted = history.startsWith('posted');
      const f = await fixture(posted ? 'snapshot' : 50000);
      const replace = () => posted ? f.snapshotPayment() : f.payment(50000);
      const returned = [f.ids];
      if (history === 'two returns') {
        await f.settle(50000, 'payment_return', f.ids);
        returned.push(await f.payment(50000));
        await f.settle(50000, 'payment_return', returned[1] as FixtureSettlement);
      } else if (history === 'dispute loss') {
        await recordResolution(f, 'lost', undefined, undefined, 50000);
      } else if (history === 'return') {
        await f.settle(50000, 'payment_return', f.ids);
      } else {
        await snapshotReversal(f, history === 'posted return' ? 'return' : 'dispute', 50000);
      }
      const replacement = await replace();

      for (const [mode, cash] of [['credit', 0], ['refund', 50000], ['split', 30000]] as const) {
        const result = await f.quote(request(mode, 50000, cash, f.itemId), replacement);
        expect.soft(result, mode).toMatchObject({ kind: 'quoted', quote: { capacity: {
          payment: { remaining: 50000 }, allocation: { remaining: 50000 },
          invoice: { reversed: 0, remaining: 50000 }, maximumGross: 50000,
        } } });
      }
      // The invoice cap is open, so only the returned source can refuse this.
      for (const source of returned) {
        expect.soft(await f.quote(request('credit', 1, 0, f.itemId), source)).toMatchObject({ code: 'capacity_exceeded' });
      }
    },
  );

  it('keeps invoice capacity after a partial return', async () => {
    const f = await fixture();
    await f.settle(4000, 'payment_return', f.ids);

    const { capacity } = success(await f.quote(request('credit', 46000, 0, f.itemId)));
    expect(capacity.payment).toMatchObject({ reversed: 4000, remaining: 46000 });
    expect(capacity.maximumGross).toBe(46000);
    expect(capacity.invoice).toMatchObject({ reversed: 0, remaining: 50000 });
  });

  it('counts an unlinked refund but not a return against a replacement settlement', async () => {
    const f = await fixture();
    const refund = await f.settle(10000, 'refund', f.ids);
    await f.command(10000, 'succeeded', { remote_transaction_id: refund.transactionId });
    await f.settle(40000, 'payment_return', f.ids);
    const replacement = await f.payment(50000);

    const { capacity } = success(await f.quote(request('credit', 40000, 0, f.itemId), replacement));
    expect(capacity.payment.remaining).toBe(50000);
    expect(capacity.invoice).toMatchObject({ reversed: 10000, remaining: 40000 });
    expect(capacity.maximumGross).toBe(40000);
    expect(await f.quote(request('credit', 40001, 0, f.itemId), replacement)).toMatchObject({ code: 'capacity_exceeded' });
  });

  it('uses effective policy and stable versions and only reads financial state', async () => {
    const f = await fixture();
    const req = request('split', 15000, 10000, f.itemId);
    const queries: string[] = [];
    const onQuery = ({ sql }: { sql: string }) => queries.push(sql);
    trx.on('query', onQuery);
    const first = success(await f.quote(req));
    const repeated = success(await f.quote(req));
    trx.removeListener('query', onQuery);
    expect(first.version).toEqual(repeated.version);
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every(sql => /^select\b/i.test(sql))).toBe(true);
    expect(first.policy).toMatchObject({ autoApplyEnabled: true });
    await f.db.table('default_billing_settings').insert({ tenant: f.tenant,
      credit_auto_apply_enabled: false, credit_application_order: 'newest_first',
    });
    const inherited = success(await f.quote(req));
    expect(inherited.policy).toMatchObject({ autoApplyEnabled: false, applicationOrder: 'newest_first' });
    expect(inherited.version).not.toBe(first.version);
    await f.db.table('client_billing_settings').insert({ tenant: f.tenant,
      client_id: f.clientId, zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false,
      credit_auto_apply_enabled: true, credit_application_order: 'oldest_first',
      credit_service_type_restriction_mode: 'restricted', credit_eligible_service_type_ids: JSON.stringify([randomUUID()]),
    });
    const override = success(await f.quote(req));
    expect(override.policy).toMatchObject({
      autoApplyEnabled: true, applicationOrder: 'oldest_first', serviceTypeRestrictionMode: 'restricted',
      eligibleServiceTypeIds: [expect.any(String)],
    });
    expect(override.version).not.toBe(inherited.version);
    await f.command(1500);
    expect(success(await f.quote(req)).version).not.toBe(override.version);
  });
});
