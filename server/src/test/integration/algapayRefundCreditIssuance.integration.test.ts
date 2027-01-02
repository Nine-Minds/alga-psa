import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '../../../test-utils/nextApiMock';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createTenant } from '../../../test-utils/testDataFactory';
import { algapayAdjustmentTables, runWithTenant, tenantDb, type ServiceContext } from '@alga-psa/db';
import { computeBalanceDue } from '@alga-psa/billing/lib/balanceDue';
import { getAvailableCredit, getAvailableCreditByProfile, getProfileCreditsByCurrency, getInvoiceAvailableCredit, getUnattributedCredit } from '@alga-psa/billing/lib/creditBalance';
import { issueRefundCredit } from '@alga-psa/billing/services/algapay/issueRefundCredit';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/services/creditApplicationService';
import { applyCreditToInvoice, listClientCredits, manuallyExpireCredit, transferCredit, updateCreditExpiration } from '@alga-psa/billing/actions/creditActions';
import { expiredCreditsHandler } from '@alga-psa/jobs/handlers/expiredCreditsHandler';
import { expiringCreditsNotificationHandler } from '@alga-psa/jobs/handlers/expiringCreditsNotificationHandler';
import { resolveCreditDrawdownPolicy } from '@alga-psa/shared/billingClients/billingSettings';
import { reverseCreditApplicationsForInvoice } from '@alga-psa/billing/lib/creditReversal';
import { voidInvoice } from '@alga-psa/billing/actions/voidInvoiceActions';
import { deleteInvoiceWithKnex, finalizeInvoiceWithKnex, unfinalizeInvoice } from '@alga-psa/billing/actions/invoiceModification';
import { FinancialService } from '../../lib/api/services/FinancialService';
import { InvoiceService } from '../../lib/api/services/InvoiceService';
import { handleApiError } from '../../lib/api/middleware/apiMiddleware';
import { ApiFinancialController } from '../../lib/api/controllers/ApiFinancialController';
import {
  bulkApplyCredit, expectRecordRefundRefused, expectRefundNoteProtected, expectReopenRefused, expectTransactionEditsRefused, expectVoidRefused,
  linkedRecordServices,
  setStatusByWebhook, tenantBooks,
} from '../../../test-utils/algapayLinkedRecords';
import { recordExternalPayment, reverseExternalPayment } from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { applyCreditToInvoiceSchema, creditListQuerySchema } from '../../lib/api/schemas/financialSchemas';

const context = vi.hoisted(() => ({ db: null as unknown as Knex, tenant: '', actor: '' }));
const allowCreditUpdate = vi.hoisted(() => ({ value: true }));
const publishEvent = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<object>(),
  publishEvent,
  publishWorkflowEvent: vi.fn(),
  publishNonCatalogWorkflowEvent: vi.fn(),
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getConnection: async () => context.db,
  createTenantKnex: async () => ({ knex: context.db, tenant: context.tenant }),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getSession: async () => ({ user: { id: context.actor, user_id: context.actor, tenant: context.tenant } }),
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action({ user_id: context.actor, tenant: context.tenant, user_type: 'internal' }, { tenant: context.tenant }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...await importOriginal<object>(),
  hasPermission: async (_user: unknown, resource: string, action: string) =>
    resource !== 'credit' || action !== 'update' || allowCreditUpdate.value,
}));

// The REST services use the same credit permission fixture as the actions.
vi.mock('../../lib/auth/rbac', async (importOriginal) => ({
  ...await importOriginal<object>(),
  hasPermission: (await import('@alga-psa/auth/rbac')).hasPermission,
}));

const date = '2026-01-01T12:00:00Z';
const currency = 'CAD';
const transactionRef = 'settled-transaction';
const allocationRef = 'settled-allocation';

async function fixture({ legacy = false, amount = 15000, switchDefault = true, sourceCurrency = currency } = {}) {
  const tenant = await createTenant(context.db, 'Refund credit issuance');
  const db = tenantDb(context.db, tenant);
  const [client] = await db.table('clients').insert({
    tenant, client_name: 'Refund credit client', billing_cycle: 'monthly', default_currency_code: sourceCurrency,
  }).returning('client_id');
  const [originalProfile, newDefault] = await db.table('client_billing_profiles').insert([
    { tenant, client_id: client.client_id, name: 'Original profile', is_default: true },
    { tenant, client_id: client.client_id, name: 'New default', is_default: false },
  ]).returning('billing_profile_id');
  const actor = randomUUID();
  await db.table('users').insert({
    tenant, user_id: actor, email: `${actor}@example.test`, username: actor,
    hashed_password: 'synthetic-disabled-account', user_type: 'internal',
  });
  await db.table('default_billing_settings').insert({
    tenant, enable_credit_expiration: true, credit_expiration_days: 30, credit_expiration_notification_days: [7],
  });
  await db.table('client_billing_settings').insert({
    tenant, client_id: client.client_id, enable_credit_expiration: true, credit_expiration_days: 60,
    zero_dollar_invoice_handling: 'normal', suppress_zero_dollar_invoices: false,
  });
  const [invoice] = await db.table('invoices').insert({
    tenant, client_id: client.client_id, billing_profile_id: legacy ? null : originalProfile.billing_profile_id,
    invoice_number: 'INV-000001', invoice_date: date, due_date: date, finalized_at: date,
    subtotal: 45000, tax: 5000, total_amount: 50000, currency_code: sourceCurrency, status: 'paid',
  }).returning('*');
  const [item] = await db.table('invoice_charges').insert({
    tenant, invoice_id: invoice.invoice_id, description: 'Settled service',
    quantity: 1, unit_price: 45000, net_amount: 45000, tax_amount: 5000, total_price: 50000,
  }).returning('item_id');
  const [payment] = await db.table('invoice_payments').insert({
    tenant, invoice_id: invoice.invoice_id, amount: 50000, payment_method: 'algapay', status: 'completed',
  }).returning('*');

  const connection_id = randomUUID();
  await db.table('algapay_connections').insert({
    tenant, connection_id, installation_ref: tenant, tenant_ref: tenant,
  });
  const [mapping] = await db.table('algapay_merchant_mappings').insert({
    tenant, connection_id, merchant_ref: 'merchant', provider: 'stripe',
  }).returning('mapping_id');
  const [delegation] = await db.table('algapay_invoice_delegations').insert({
    tenant, connection_id, ...mapping, invoice_id: invoice.invoice_id, merchant_ref: 'merchant', provider: 'stripe',
  }).returning('delegation_id');
  const addHistoricalProfile = (profile: string) => db.table('algapay_command_outbox').insert({
    tenant, connection_id, ...delegation, operation: 'payment_request.publish', status: 'succeeded',
    idempotency_key: randomUUID(),
    payload: { invoice_id: invoice.invoice_id, client_id: client.client_id, currency: sourceCurrency, billing_profile_id: profile },
  });
  await db.table('algapay_transaction_identities').insert({
    tenant, connection_id, ...delegation, transaction_id: transactionRef,
    transaction_kind: 'payment', amount_minor: 50000, currency_code: sourceCurrency, applied_at: date,
  });
  const [allocation] = await db.table('algapay_allocation_identities').insert({
    tenant, connection_id, allocation_id: allocationRef,
    transaction_id: transactionRef, invoice_id: invoice.invoice_id, alga_payment_id: payment.payment_id,
    amount_minor: 50000, currency_code: sourceCurrency, applied_at: date,
  }).returning('*');

  const ledger = algapayAdjustmentTables(context.db, tenant);
  const components = {
    gross_minor: amount, discounted_base_minor: amount * 0.9, discount_minor: 0, tax_minor: amount * 0.1,
  };
  const [adjustment] = await ledger.adjustments().insert({
    connection_id, source_invoice_id: invoice.invoice_id, source_payment_id: payment.payment_id,
    source_transaction_id: transactionRef, source_allocation_id: allocationRef,
    client_id: client.client_id, billing_profile_id: originalProfile.billing_profile_id, currency_code: sourceCurrency,
    mode: 'credit', reason: 'Service correction', actor_user_id: actor, ...components,
    credit_minor: amount, cash_minor: 0,
    quote_version: 'v1', submission_key: 'submission', payload_fingerprint: 'fixture',
  });
  const { adjustment_id, billing_profile_id } = adjustment;
  const [leg] = await ledger.legs().insert({
    adjustment_id, connection_id, billing_profile_id, kind: 'credit', reserved_minor: amount,
  });
  const attemptIds = await ledger.attempts().insert([1, 2].map(attempt_number => ({
    adjustment_id, connection_id, leg_id: leg.leg_id, attempt_number,
  })));
  const [component] = await ledger.components().insert({
    adjustment_id, source_invoice_id: invoice.invoice_id, source_item_id: item.item_id, quantity: String(amount / 50000),
    ...components,
    tax_components: [{ code: 'sales-tax', amount_minor: components.tax_minor }], accounting_dimensions: {},
  });
  await ledger.componentAllocations().insert({
    adjustment_id, component_id: component.component_id, leg_id: leg.leg_id,
    ...components,
    tax_components: [{ code: 'sales-tax', amount_minor: components.tax_minor }], accounting_dimensions: {},
  });

  const changeDefault = () => context.db.transaction(async trx => {
    const tenantTx = tenantDb(trx, tenant);
    await tenantTx.table('client_billing_profiles').where(originalProfile).update({ is_default: false });
    await tenantTx.table('client_billing_profiles').where(newDefault).update({ is_default: true });
    await tenantTx.table('clients').where(client).update({ default_currency_code: 'USD' });
  });
  if (switchDefault) await changeDefault();
  context.tenant = tenant;
  context.actor = actor;
  return {
    db, ledger, tenant, invoice, payment, allocation, client, actor, originalProfile, newDefault, addHistoricalProfile, changeDefault,
    secondAttemptId: attemptIds[1].attempt_id,
    request: { tenant, adjustmentId: adjustment_id, legId: leg.leg_id, attemptId: attemptIds[0].attempt_id },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function postingCounts({ db, request, ledger }: Fixture) {
  const origin = { refund_origin_leg_id: request.legId };
  return Promise.all([
    db.table('invoices').where(origin).then(rows => rows.length),
    db.table('transactions').where(origin).then(rows => rows.length),
    db.table('credit_tracking').where(origin).then(rows => rows.length),
    ledger.effects().findMany({ leg_id: request.legId, effect_kind: 'credit_issuance' }).then(rows => rows.length),
    ledger.creditOrigins().findMany({ credit_origin_id: request.legId }).then(rows => rows.length),
  ]);
}

/** Schema owner of the isolated suite database, for faults the app role cannot plant. */
async function adminConnection() {
  const { rows: [{ name }] } = await context.db.raw('select current_database() as name');
  return knex({
    client: 'pg',
    connection: {
      host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: name,
      user: process.env.DB_USER_ADMIN || 'postgres', password: process.env.DB_PASSWORD_ADMIN,
    },
  });
}

describe('T010 AlgaPay refund credit issuance and permanence', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    context.db = await createTestDbConnection({ runSeeds: false });
  }, 240_000);

  afterAll(async () => {
    await context.db?.destroy();
  });

  it('issues one numbered permanent credit from a paid invoice and recovers it across concurrent and sequential attempts', async () => {
    const f = await fixture();
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected processor call'));
    try {
      const [result, concurrent] = await Promise.all([
        issueRefundCredit(context.db, f.request),
        issueRefundCredit(context.db, { ...f.request, attemptId: f.secondAttemptId }),
      ]);
      expect(concurrent).toEqual(result);
      expect(await issueRefundCredit(context.db, f.request)).toEqual(result);
      expect(await issueRefundCredit(context.db, { ...f.request, attemptId: f.secondAttemptId })).toEqual(result);
      expect(fetch).not.toHaveBeenCalled();
      expect(await f.db.table('algapay_command_outbox')).toEqual([]);
      expect(await postingCounts(f)).toEqual([1, 1, 1, 1, 1]);
      expect(await f.ledger.legs().findOne({ leg_id: f.request.legId })).toMatchObject({ state: 'succeeded' });
      expect(await f.ledger.attempts().findOne({ attempt_id: result.attemptId })).toMatchObject({ state: 'succeeded' });
      await expect(issueRefundCredit(context.db, { ...f.request, tenant: randomUUID() })).rejects.toThrow('not found');

      const [note] = await f.db.table('invoices').where({ invoice_id: result.creditNoteInvoiceId });
      const [transaction] = await f.db.table('transactions').where({ transaction_id: result.transactionId });
      const [tracking] = await f.db.table('credit_tracking').where({ credit_id: result.creditTrackingId });
      expect(note).toMatchObject({
        invoice_type: 'credit_note', status: 'sent', credit_expiration_date: null, finalized_at: expect.any(Date),
      });
      expect(note.invoice_number).toMatch(/^CM/);
      expect(Number(note.total_amount)).toBe(-15000);
      expect(Number(note.tax)).toBe(-1500);
      expect(transaction).toMatchObject({
        type: 'credit_issuance_from_negative_invoice', invoice_id: note.invoice_id, expiration_date: null,
      });
      expect(tracking).toMatchObject({ transaction_id: transaction.transaction_id, expiration_date: null, is_expired: false });
      expect(Number(transaction.amount)).toBe(15000);
      expect(Number(tracking.amount)).toBe(15000);
      expect(Number(tracking.remaining_amount)).toBe(15000);
      expect(await getAvailableCredit(context.db, f.tenant, f.client.client_id, currency, f.originalProfile.billing_profile_id)).toBe(15000);
      expect(await getAvailableCredit(context.db, f.tenant, f.client.client_id, currency, f.newDefault.billing_profile_id)).toBe(0);
      for (const record of [note, transaction, tracking]) {
        expect(record).toMatchObject({
          billing_profile_id: f.originalProfile.billing_profile_id,
          refund_origin_leg_id: f.request.legId,
          currency_code: currency,
        });
      }
      expect(await f.db.table('invoices').where({ invoice_id: f.invoice.invoice_id }).first()).toEqual(f.invoice);
      expect(await f.db.table('invoice_payments')).toEqual([f.payment]);
      expect(await f.db.table('algapay_allocation_identities')).toEqual([f.allocation]);
      expect(await f.db.table('credit_allocations')).toEqual([]);
      expect(computeBalanceDue({
        totalAmount: Number(f.invoice.total_amount),
        creditApplied: Number(f.invoice.credit_applied ?? 0),
        totalPaid: Number(f.payment.amount),
      })).toBe(0);
    } finally {
      fetch.mockRestore();
    }
  });

  it('rolls back all financial writes and numbering when the issuance effect insert fails', async () => {
    const f = await fixture();
    // An isolated migrated database lets us fail the final financial write
    // without mocking the ledger helper or transaction implementation.
    const admin = await adminConnection();
    try {
      await admin.raw(`ALTER TABLE algapay_adjustment_effects
        ADD CONSTRAINT t010_fail_issuance CHECK (effect_kind <> 'credit_issuance') NOT VALID`);
      try {
        await expect(issueRefundCredit(context.db, f.request)).rejects.toThrow('t010_fail_issuance');
        expect(await postingCounts(f)).toEqual([0, 0, 0, 0, 0]);
        expect(await f.db.table('invoice_charges')).toHaveLength(1);
        expect(await f.db.table('next_number').where({ entity_type: 'CREDIT_NOTE' })).toEqual([]);
        expect(await f.ledger.legs().findOne({ leg_id: f.request.legId })).toMatchObject({ state: 'reserved' });
      } finally {
        await admin.raw('ALTER TABLE algapay_adjustment_effects DROP CONSTRAINT t010_fail_issuance');
      }
    } finally {
      await admin.destroy();
    }
    const result = await issueRefundCredit(context.db, f.request);
    expect(await issueRefundCredit(context.db, f.request)).toEqual(result);
    expect(await postingCounts(f)).toEqual([1, 1, 1, 1, 1]);
  });

  it('rejects a conflicting settlement currency and an attempt from a different leg', async () => {
    const f = await fixture();
    const other = await fixture();
    await expect(issueRefundCredit(context.db, { ...f.request, attemptId: other.request.attemptId }))
      .rejects.toThrow('attempt does not belong to the leg');
    await f.db.table('algapay_transaction_identities').where({ transaction_id: transactionRef }).update({ currency_code: 'USD' });
    await expect(issueRefundCredit(context.db, f.request)).rejects.toThrow('does not match a settled AlgaPay transaction');
    expect(await postingCounts(f)).toEqual([0, 0, 0, 0, 0]);
  });

  it('uses unique historical evidence for a legacy invoice and rejects missing or ambiguous evidence', async () => {
    const f = await fixture({ legacy: true });
    await expect(issueRefundCredit(context.db, f.request)).rejects.toThrow('Cannot resolve the original billing profile');
    await f.addHistoricalProfile(f.originalProfile.billing_profile_id);
    const [conflict] = await f.addHistoricalProfile(f.newDefault.billing_profile_id).returning('command_id');
    await expect(issueRefundCredit(context.db, f.request)).rejects.toThrow('Cannot resolve the original billing profile');
    expect(await postingCounts(f)).toEqual([0, 0, 0, 0, 0]);
    await f.db.table('algapay_command_outbox').where(conflict).del();
    const result = await issueRefundCredit(context.db, f.request);
    expect(await f.db.table('invoices').where({ invoice_id: result.creditNoteInvoiceId }).first())
      .toMatchObject({ billing_profile_id: f.originalProfile.billing_profile_id });
  });

  it('guards manual operations and both jobs by provenance while ordinary credit still expires', async () => {
    const f = await fixture();
    const result = await issueRefundCredit(context.db, f.request);
    const tracking = f.db.table('credit_tracking').where({ credit_id: result.creditTrackingId });
    const original = await tracking.clone().first();
    const initialTransactions = await f.db.table('transactions');
    const [target] = await f.db.table('clients').insert({
      tenant: f.tenant, client_name: 'Target', billing_cycle: 'monthly', default_currency_code: currency,
    }).returning('client_id');
    await f.db.table('client_billing_profiles').insert({
      tenant: f.tenant, client_id: target.client_id, name: 'Target default', is_default: true,
    });
    expect(await updateCreditExpiration(result.creditTrackingId, date, f.actor)).toMatchObject({ actionError: 'Refund credits do not expire' });
    expect(await manuallyExpireCredit(result.creditTrackingId, f.actor)).toMatchObject({ actionError: 'Refund credits do not expire' });
    expect(await transferCredit(result.creditTrackingId, target.client_id, 100, f.actor))
      .toMatchObject({ actionError: 'Refund credits cannot be transferred' });
    expect(await tracking.clone().first()).toEqual(original);
    expect(await f.db.table('transactions')).toEqual(initialTransactions);

    const expires = '2090-02-10T12:00:00Z';
    const [ordinaryTransaction] = await f.db.table('transactions').insert({
      tenant: f.tenant, client_id: f.client.client_id, type: 'credit_issuance', status: 'completed',
      currency_code: currency, amount: 2600,
    }).returning('transaction_id');
    const [ordinary] = await f.db.table('credit_tracking').insert({
      tenant: f.tenant, client_id: f.client.client_id, ...ordinaryTransaction,
      currency_code: currency, amount: 2600, remaining_amount: 2600, is_expired: false,
    }).returning('credit_id');
    expect(await updateCreditExpiration(ordinary.credit_id, expires, f.actor)).toMatchObject({ credit_id: ordinary.credit_id });
    const transferred = await transferCredit(ordinary.credit_id, target.client_id, 100, f.actor);
    expect(transferred).toMatchObject({ credit_id: expect.any(String), client_id: target.client_id });
    if (!('credit_id' in transferred)) throw new Error('Ordinary credit transfer failed');
    expect(await manuallyExpireCredit(transferred.credit_id, f.actor)).toMatchObject({ is_expired: true });
    // Simulate a bad legacy date on a protected row. Both jobs must filter it
    // even when its date matches an ordinary credit's date.
    await expect(tracking.clone().update({ expiration_date: expires }))
      .rejects.toThrow('credit_tracking_refund_origin_state_check');
    const admin = await adminConnection();
    try {
      // The database now refuses such a row, so lift the rule to plant one.
      await admin.raw('ALTER TABLE credit_tracking DROP CONSTRAINT credit_tracking_refund_origin_state_check');
      await tracking.clone().update({ expiration_date: expires });
    } finally {
      await admin.destroy();
    }
    const protectedWithDate = await tracking.clone().first();
    publishEvent.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2090-02-03T12:00:00Z'));
      await expiringCreditsNotificationHandler({ tenantId: f.tenant });
      expect(publishEvent).toHaveBeenCalledTimes(1);
      expect(publishEvent.mock.calls[0][0]).toMatchObject({
        eventType: 'CREDIT_EXPIRING',
        payload: { credits: [{ creditId: ordinary.credit_id, amount: 2500 }] },
      });

      vi.setSystemTime(new Date('2090-02-11T12:00:00Z'));
      await expiredCreditsHandler({ tenantId: f.tenant });
      expect(await tracking.clone().first()).toEqual(protectedWithDate);
      const ordinaryTracking = await f.db.table('credit_tracking').where(ordinary).first();
      expect(ordinaryTracking.is_expired).toBe(true);
      expect(Number(ordinaryTracking.remaining_amount)).toBe(0);
      expect(await f.db.table('transactions').where({
        type: 'credit_expiration', related_transaction_id: ordinaryTransaction.transaction_id,
      })).toHaveLength(1);
      expect(await f.db.table('transactions').where({ related_transaction_id: result.transactionId })).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

async function targetInvoice(
  f: Fixture,
  profile: string | null,
  currencyCode: string,
  draft = false,
  total = 10000,
) {
  const [invoice] = await f.db.table('invoices').insert({
    tenant: f.tenant, client_id: f.client.client_id, billing_profile_id: profile,
    invoice_number: `INV-${randomUUID()}`, invoice_date: date, due_date: date,
    finalized_at: draft ? null : date, status: draft ? 'draft' : 'sent',
    subtotal: total, total_amount: total, tax: 0, credit_applied: 0, currency_code: currencyCode,
    is_manual: true, tax_source: 'internal',
  }).returning('invoice_id');
  await f.db.table('invoice_charges').insert({
    tenant: f.tenant, ...invoice, description: 'Eligible manual service', is_manual: true,
    quantity: 1, unit_price: total, net_amount: total, total_price: total, tax_amount: 0,
  });
  return invoice.invoice_id as string;
}

async function addLegacyCredit(f: Fixture, amount: number, metadata?: Record<string, unknown> | string) {
  const identity = { tenant: f.tenant, client_id: f.client.client_id, currency_code: currency, amount };
  const [transaction] = await f.db.table('transactions').insert({
    ...identity, type: 'credit_issuance', status: 'completed', metadata,
  }).returning('transaction_id');
  const [credit] = await f.db.table('credit_tracking').insert({
    ...identity, ...transaction, remaining_amount: amount, billing_profile_id: null, is_expired: false,
    created_at: date,
  }).returning('credit_id');
  return credit.credit_id as string;
}

async function expectInvoiceCredit(f: Fixture, invoiceId: string, amount: number) {
  const invoice = await f.db.table('invoices').where({ invoice_id: invoiceId }).first();
  expect(Number(invoice.credit_applied)).toBe(amount);
  for (const records of [
    await f.db.table('credit_allocations').where({ invoice_id: invoiceId }),
    await f.db.table('transactions').where({ invoice_id: invoiceId, type: 'credit_application' }),
  ]) {
    expect(records.map(row => Math.abs(Number(row.amount)))).toEqual(amount ? [amount] : []);
  }
}

function apiServices(f: Fixture) {
  const financial = new FinancialService();
  const invoices = new InvoiceService();
  for (const service of [financial, invoices]) {
    vi.spyOn(service as any, 'validatePermissions').mockResolvedValue(undefined);
    vi.spyOn(service as any, 'getKnex').mockResolvedValue({ knex: context.db });
  }
  const ctx = {
    tenant: f.tenant, userId: f.actor,
    user: { user_id: f.actor, tenant: f.tenant, user_type: 'internal' },
  } as ServiceContext;
  return { financial, invoices, ctx };
}

describe('T011 AlgaPay refund credit spendability', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    context.db = await createTestDbConnection({ runSeeds: false });
  }, 240_000);

  afterAll(async () => {
    await context.db?.destroy();
  });

  it('preserves ordinary-only preview rows and pagination when the invoice scope is supplied', async () => {
    const f = await fixture();
    const clientId = f.client.client_id;
    const invoiceId = await targetInvoice(f, f.originalProfile.billing_profile_id, currency);
    const ordinaryRows = [
      { billing_profile_id: f.newDefault.billing_profile_id },
      { currency_code: 'USD' },
      { remaining_amount: 0 },
      { expiration_date: date },
    ];
    const creditIds: string[] = [];
    for (const [index, row] of ordinaryRows.entries()) {
      const creditId = await addLegacyCredit(f, 400);
      creditIds.push(creditId);
      await f.db.table('credit_tracking').where({ credit_id: creditId })
        .update({ created_at: new Date(Date.parse(date) + index * 1000), ...row });
    }
    const expired = await addLegacyCredit(f, 400);
    await f.db.table('credit_tracking').where({ credit_id: expired }).update({ is_expired: true });

    const { financial, ctx } = apiServices(f);
    const previewIds: string[] = [];
    const apiIds: string[] = [];
    for (const page of [1, 2]) {
      const previous = await listClientCredits(clientId, false, page, 2);
      const preview = await listClientCredits(clientId, false, page, 2, undefined, invoiceId, true);
      expect(preview).toEqual(previous);
      if (!('credits' in preview)) throw new Error('Missing preview result');
      expect(preview).toMatchObject({ total: 4, totalPages: 2 });
      previewIds.push(...preview.credits.map(credit => credit.credit_id));

      const apiQuery = { client_id: clientId, include_expired: false, page, limit: 2 };
      const previousApi = await financial.listClientCredits(apiQuery, ctx);
      const scopedApi = await financial.listClientCredits({ ...apiQuery, invoice_id: invoiceId }, ctx);
      expect(scopedApi).toEqual(previousApi);
      expect(scopedApi.total).toBe(4);
      apiIds.push(...scopedApi.data.map(credit => credit.data.credit_id));
    }
    expect(previewIds.sort()).toEqual([...creditIds].sort());
    expect(apiIds.sort()).toEqual([...creditIds].sort());
  });

  it.each(['sibling', 'wrong currency', 'missing profile', 'missing currency', 'archived'] as const)(
    'excludes protected credit from previews and all application paths for %s',
    async (scenario) => {
      const f = await fixture({ amount: 5000, sourceCurrency: scenario === 'missing currency' ? 'USD' : currency });
      const issued = await issueRefundCredit(context.db, f.request);
      const profile = scenario === 'missing profile' ? null : scenario === 'sibling'
        ? f.newDefault.billing_profile_id : f.originalProfile.billing_profile_id;
      const invoiceCurrency = scenario === 'wrong currency' ? 'USD' : scenario === 'missing currency' ? '' : currency;
      if (scenario === 'archived') {
        await f.db.table('client_billing_profiles').where(f.originalProfile).update({ is_active: false });
      }
      // The legacy row can still be spent on a sibling, archived or unscoped
      // invoice, provided the invoice uses its currency.
      const legacyId = await addLegacyCredit(f, 400);
      const eligibleLegacy = invoiceCurrency === currency ? 400 : 0;
      const invoiceId = await targetInvoice(f, profile, invoiceCurrency);
      const { financial, invoices, ctx } = apiServices(f);
      const clientId = f.client.client_id;
      const readCredit = () => f.db.table('credit_tracking').where({ credit_id: issued.creditTrackingId }).first();
      const original = await readCredit();
      const expectScopedListings = async () => {
        const action = await listClientCredits(clientId, false, 1, 1, undefined, invoiceId);
        expect(action).toMatchObject({
          total: 1, totalPages: 1,
          credits: [expect.objectContaining({ credit_id: legacyId })],
        });
        const api = await financial.listClientCredits(creditListQuerySchema.parse({
          client_id: clientId, invoice_id: invoiceId, limit: '1',
        }), ctx);
        expect(api.total).toBe(1);
        expect(api.data.map(row => row.data.credit_id)).toEqual([legacyId]);
      };
      await expectScopedListings();
      expect(await getAvailableCredit(context.db, f.tenant, clientId, invoiceCurrency || undefined, profile))
        .toBe(scenario === 'missing currency' ? 400 : eligibleLegacy);

      const expectApplication = async (apply: () => Promise<unknown>, targetId: string) => {
        if (!eligibleLegacy) {
          await expect(apply()).rejects.toThrow('credits available');
        } else {
          await apply();
        }
        await expectInvoiceCredit(f, targetId, eligibleLegacy);
        expect(await readCredit()).toEqual(original);
      };

      const manualResult = await applyCreditToInvoice(clientId, invoiceId, 5000);
      if (eligibleLegacy) {
        expect(manualResult).toBeUndefined();
      } else {
        expect(manualResult).toMatchObject({ actionError: expect.stringContaining('credits available') });
      }
      await expectInvoiceCredit(f, invoiceId, eligibleLegacy);
      expect(await readCredit()).toEqual(original);
      if (eligibleLegacy) await addLegacyCredit(f, eligibleLegacy);
      const financialTarget = await targetInvoice(f, profile, invoiceCurrency);
      await expectApplication(() => financial.applyCreditToInvoice({
        client_id: clientId, invoice_id: financialTarget, requested_amount: 5000,
      }, ctx), financialTarget);
      if (eligibleLegacy) await addLegacyCredit(f, eligibleLegacy);
      const apiTarget = await targetInvoice(f, profile, invoiceCurrency);
      await expectApplication(() => runWithTenant(f.tenant, () =>
        invoices.applyCredit({ invoice_id: apiTarget, credit_amount: 5000 }, ctx)), apiTarget);

      if (eligibleLegacy) await addLegacyCredit(f, eligibleLegacy);
      const automaticTarget = await targetInvoice(f, profile, invoiceCurrency, true);
      const finalized = await finalizeInvoiceWithKnex(automaticTarget, context.db, f.tenant, null, { internalValidation: true });
      expect(finalized.warnings).toEqual([]);
      await expectInvoiceCredit(f, automaticTarget, eligibleLegacy);
      expect(await readCredit()).toEqual(original);
    },
  );

  it('retains the exact permanent residual on the original profile through a default switch, archival and reactivation', async () => {
    const f = await fixture({ amount: 5000, switchDefault: false });
    const issued = await issueRefundCredit(context.db, f.request);
    const clientId = f.client.client_id;
    const profile = f.originalProfile.billing_profile_id;
    const balance = (billingProfileId?: string) =>
      getAvailableCredit(context.db, f.tenant, clientId, currency, billingProfileId);
    const tracking = () => f.db.table('credit_tracking').where({ credit_id: issued.creditTrackingId }).first();
    const { financial, ctx } = apiServices(f);
    const listing = (id?: string, history = false, page = 1) => financial.listClientCredits(
      { client_id: clientId, invoice_id: id, include_expired: history, page, limit: 1 }, ctx,
    );
    expect(await balance(profile)).toBe(5000);
    await f.changeDefault();
    expect(await balance(profile)).toBe(5000);
    expect(await balance(f.newDefault.billing_profile_id)).toBe(0);
    expect(await balance()).toBe(0);
    expect(await getAvailableCredit(context.db, f.tenant, clientId, undefined, profile)).toBe(0);
    const legacyId = await addLegacyCredit(f, 400);
    expect(await balance(profile)).toBe(5400);
    expect(await getUnattributedCredit(context.db, f.tenant, clientId, currency)).toBe(400);
    expect(await getAvailableCreditByProfile(context.db, f.tenant, clientId, currency)).toEqual(new Map([[profile, 5000]]));
    expect(await getAvailableCreditByProfile(context.db, f.tenant, clientId)).toEqual(new Map());
    const grouped = await getProfileCreditsByCurrency(context.db, f.tenant, clientId);
    expect(grouped.map(row => row.currency_code)).toEqual([currency, currency]);
    expect(new Map(grouped.map(row => [row.billing_profile_id, Number(row.total)])))
      .toEqual(new Map([[profile, 5000], [null, 400]]));

    const invoiceId = await targetInvoice(f, profile, currency);
    const preview = await listClientCredits(clientId, false, 1, 10, undefined, invoiceId);
    expect(preview).toMatchObject({ total: 2 });
    const [first, second] = await Promise.all([listing(invoiceId), listing(invoiceId, false, 2)]);
    expect([first.total, second.total]).toEqual([2, 2]);
    expect([...first.data, ...second.data].map(entry => entry.data.credit_id).sort())
      .toEqual([issued.creditTrackingId, legacyId].sort());
    expect((await listing()).data.map(entry => entry.data.credit_id)).toEqual([legacyId]);

    // Use the legacy credit on a sibling before taking a partial draw from the refund.
    const sibling = await targetInvoice(f, f.newDefault.billing_profile_id, currency);
    await applyCreditToInvoice(clientId, sibling, 3000);
    await expectInvoiceCredit(f, sibling, 400);
    await applyCreditToInvoice(clientId, invoiceId, 3000);
    await expectInvoiceCredit(f, invoiceId, 3000);
    const residual = await tracking();
    expect(Number(residual.remaining_amount)).toBe(2000);
    expect(residual).toMatchObject({
      refund_origin_leg_id: f.request.legId, billing_profile_id: profile, currency_code: currency,
      expiration_date: null, is_expired: false, transaction_id: issued.transactionId,
    });
    expect(await f.db.table('credit_tracking')).toHaveLength(2);

    const [recipient] = await f.db.table('clients').insert({
      tenant: f.tenant, client_name: 'Transfer recipient', billing_cycle: 'monthly', default_currency_code: currency,
    }).returning('client_id');
    const archive = (is_active: boolean) => f.db.table('client_billing_profiles').where(f.originalProfile).update({ is_active });
    const beforeTransfer = await f.db.table('transactions');
    for (const active of [true, false]) {
      await archive(active);
      expect(await transferCredit(issued.creditTrackingId, recipient.client_id, 100, f.actor))
        .toMatchObject({ actionError: 'Refund credits cannot be transferred' });
      await expect(financial.transferCredit({
        source_credit_id: issued.creditTrackingId, target_client_id: recipient.client_id, amount: 100, user_id: f.actor,
      }, ctx)).rejects.toThrow('Refund credits cannot be transferred');
    }
    for (const operation of ['expire', 'extend_expiration', 'transfer'] as const) {
      const bulk = await financial.bulkCreditOperation({
        operation, credit_ids: [issued.creditTrackingId],
        parameters: { expiration_date: '2090-01-01', target_client_id: recipient.client_id },
      }, ctx);
      expect(bulk.data).toMatchObject({
        successful: 0, failed: 1,
        results: [{ success: false, error: operation === 'transfer'
          ? 'Refund credits cannot be transferred' : 'Refund credits do not expire' }],
      });
    }
    expect(await f.db.table('transactions')).toEqual(beforeTransfer);
    expect(await tracking()).toEqual(residual);
    expect(await balance(profile)).toBe(0);
    expect(await getProfileCreditsByCurrency(context.db, f.tenant, clientId))
      .toEqual([expect.objectContaining({ billing_profile_id: null })]);
    const archivedListing = await listing(invoiceId);
    expect(archivedListing.total).toBe(1);
    expect(archivedListing.data.map(entry => entry.data.credit_id)).toEqual([legacyId]);
    expect((await listing(undefined, true)).total).toBe(2);
    expect((await financial.getAccountBalanceReport(clientId, undefined, ctx)).data)
      .toMatchObject({ current_balance: 2000, available_credit: 0 });

    await archive(true);
    expect(await balance(profile)).toBe(2000);
    expect((await listing(invoiceId)).total).toBe(2);
    const automaticTarget = await targetInvoice(f, profile, currency, true, 1000);
    const finalized = await finalizeInvoiceWithKnex(automaticTarget, context.db, f.tenant, null, { internalValidation: true });
    expect(finalized.warnings).toEqual([]);
    await expectInvoiceCredit(f, automaticTarget, 1000);
    const afterAuto = await tracking();
    expect(Number(afterAuto.remaining_amount)).toBe(1000);
    expect(afterAuto).toMatchObject({
      refund_origin_leg_id: f.request.legId, billing_profile_id: profile, currency_code: currency,
      expiration_date: null, is_expired: false, transaction_id: issued.transactionId,
    });
  });
});

describe('T012/T013 AlgaPay refund credit application and restoration', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    context.db = await createTestDbConnection({ runSeeds: false });
  }, 240_000);

  afterAll(async () => {
    await context.db?.destroy();
  });

  async function setupDrawdown() {
    const f = await fixture({ amount: 5000 });
    const profile = f.originalProfile.billing_profile_id;
    const newInvoice = (amount: number, draft = true) => targetInvoice(f, profile, currency, draft, amount);
    const finalize = async (invoiceId: string) => {
      const result = await finalizeInvoiceWithKnex(invoiceId, context.db, f.tenant, null, { internalValidation: true });
      expect(result.warnings).toEqual([]);
    };
    const apply = (invoiceId: string, amount: number) =>
      applyCreditToInvoice(f.client.client_id, invoiceId, amount);
    const applyInternal = (invoiceId: string, amount: number) =>
      applyCreditToInvoiceInternal(f.tenant, { user_id: f.actor } as Parameters<typeof applyCreditToInvoiceInternal>[1],
        f.client.client_id, invoiceId, amount);
    const reverse = (invoiceId: string) => context.db.transaction(async trx => {
      await tenantDb(trx, f.tenant).table('invoices').where({ invoice_id: invoiceId }).forUpdate().first();
      return reverseCreditApplicationsForInvoice(trx, f.tenant, invoiceId, f.actor, 'invoice_unfinalized');
    });
    const issue = async () => {
      const issued = await issueRefundCredit(context.db, f.request);
      const tracking = () => f.db.table('credit_tracking').where({ credit_id: issued.creditTrackingId }).first();
      const remaining = async () => Number((await tracking()).remaining_amount);
      const effects = () => f.ledger.effects().findMany({ leg_id: f.request.legId, effect_kind: 'credit_application' });
      return { issued, tracking, remaining, effects };
    };
    return { ...f, newInvoice, finalize, apply, applyInternal, reverse, issue };
  }

  it('T012 draws $30 from a protected $50 balance after ordinary credit, then voids exactly once', async () => {
    const f = await setupDrawdown();
    const { issued, tracking, remaining, effects } = await f.issue();
    const ordinary = await addLegacyCredit(f, 1000);
    const ordinaryBalance = async () => Number((await f.db.table('credit_tracking').where({ credit_id: ordinary }).first()).remaining_amount);
    const serviceTypeId = randomUUID();
    const serviceId = randomUUID();
    await f.db.table('service_types').insert({ tenant: f.tenant, id: serviceTypeId, name: 'Eligible services', is_active: true });
    await f.db.table('service_catalog').insert({
      tenant: f.tenant, service_id: serviceId, service_name: 'Eligible labor', custom_service_type_id: serviceTypeId,
      billing_method: 'fixed', default_rate: 4000, unit_of_measure: 'unit',
    });
    await f.db.table('default_billing_settings').update({
      credit_application_order: 'oldest_first',
      credit_service_type_restriction_mode: 'restricted',
      credit_eligible_service_type_ids: JSON.stringify([serviceTypeId]),
    });

    const invoiceId = await f.newInvoice(10000);
    await f.db.table('invoice_charges').where({ invoice_id: invoiceId }).update({
      description: 'Excluded manual service', unit_price: 6000, net_amount: 6000, total_price: 6000,
    });
    await f.db.table('invoice_charges').insert({
      tenant: f.tenant, invoice_id: invoiceId, service_id: serviceId, description: 'Eligible labor',
      quantity: 1, unit_price: 4000, net_amount: 4000, total_price: 4000, tax_amount: 0, is_manual: true,
    });
    await f.finalize(invoiceId);
    await expectInvoiceCredit(f, invoiceId, 4000);
    expect(await remaining()).toBe(2000);
    expect(await ordinaryBalance()).toBe(0);
    const [allocation] = await f.db.table('credit_allocations').where({ invoice_id: invoiceId });
    const [effect] = await effects();
    expect(await effects()).toHaveLength(1);
    expect(effect).toMatchObject({
      adjustment_id: f.request.adjustmentId, leg_id: f.request.legId, attempt_id: f.request.attemptId,
      source_effect_key: allocation.allocation_id, credit_allocation_id: allocation.allocation_id,
      transaction_id: allocation.transaction_id,
    });
    expect(Number(effect.amount_minor)).toBe(3000);
    const application = await f.db.table('transactions').where({ transaction_id: effect.transaction_id }).first();
    expect(application.invoice_id).toBe(invoiceId);
    expect(application.metadata.applied_credits).toEqual([
      expect.objectContaining({ creditId: ordinary, amount: 1000 }),
      { creditId: issued.creditTrackingId, transactionId: issued.transactionId, amount: 3000 },
    ]);
    const invoice = () => f.db.table('invoices').where({ invoice_id: invoiceId }).first();
    expect(Number((await invoice()).total_amount)).toBe(10000);
    expect(await f.apply(invoiceId, 6000)).toBeUndefined();
    expect(await remaining()).toBe(2000);

    const results = await Promise.all([
      voidInvoice(invoiceId, 'Void mixed-credit invoice'),
      voidInvoice(invoiceId, 'Duplicate void'),
    ]);
    expect(results.filter(result => result.success)).toHaveLength(1);
    expect(await remaining()).toBe(5000);
    expect(await ordinaryBalance()).toBe(1000);
    expect(await invoice()).toMatchObject({ status: 'cancelled' });
    expect(Number((await invoice()).credit_applied)).toBe(0);
    const reversals = await f.db.table('transactions').where({ invoice_id: invoiceId, type: 'credit_adjustment' });
    expect(reversals).toHaveLength(1);
    expect(reversals[0].metadata.reversal_of).toBe(effect.transaction_id);
    expect(await effects()).toEqual([effect]);

    await f.db.table('default_billing_settings').update({
      credit_expiration_days: 1, credit_service_type_restriction_mode: 'all', credit_application_order: 'newest_first',
    });
    await f.db.table('client_billing_settings').update({ credit_expiration_days: 1 });
    const unrelated = await f.newInvoice(500);
    await f.finalize(unrelated);
    expect(await remaining()).toBe(4500);
    expect(await ordinaryBalance()).toBe(1000);

    const paid = await f.newInvoice(6000);
    await f.db.table('invoice_payments').insert([
      { tenant: f.tenant, invoice_id: paid, amount: 5000, payment_method: 'check', status: 'completed' },
      { tenant: f.tenant, invoice_id: paid, amount: -2000, payment_method: 'check', status: 'completed' },
    ]);
    await f.finalize(paid);
    await expectInvoiceCredit(f, paid, 3000);
    expect(await remaining()).toBe(1500);
    expect(await unfinalizeInvoice(paid)).toEqual({ success: true });
    expect(await f.reverse(paid)).toEqual({ reversedApplications: [], totalRestored: 0 });
    expect(await remaining()).toBe(4500);
    await expectInvoiceCredit(f, unrelated, 500);
    expect(await tracking()).toMatchObject({
      credit_id: issued.creditTrackingId, transaction_id: issued.transactionId,
      refund_origin_leg_id: f.request.legId, billing_profile_id: f.originalProfile.billing_profile_id,
      currency_code: currency, expiration_date: null, is_expired: false,
    });

    // Expiration-first gives an expiring ordinary credit precedence over the permanent source.
    await f.db.table('default_billing_settings').update({ credit_application_order: 'expiration_first' });
    await f.db.table('credit_tracking').where({ credit_id: ordinary }).update({ expiration_date: '2099-01-01' });
    const expiringFirst = await f.newInvoice(1000);
    await f.finalize(expiringFirst);
    expect(await ordinaryBalance()).toBe(0);
    expect(await remaining()).toBe(4500);
  });

  it('T012 keeps a consumed cash offset on its invoice without generating spendable credit', async () => {
    const f = await setupDrawdown();
    const { tracking } = await f.issue();
    const source = await f.ledger.adjustments().findOne({ adjustment_id: f.request.adjustmentId });
    const [cash] = await f.ledger.adjustments().insert({
      ...source, adjustment_id: randomUUID(), submission_key: 'cash-offset',
      mode: 'refund', gross_minor: 500, discounted_base_minor: 500, tax_minor: 0, cash_minor: 500, credit_minor: 0,
    });
    const { adjustment_id, connection_id, billing_profile_id } = cash;
    const [leg] = await f.ledger.legs().insert({
      adjustment_id, connection_id, billing_profile_id, kind: 'cash', reserved_minor: 500, state: 'succeeded',
    });
    const [attempt] = await f.ledger.attempts().insert({
      adjustment_id, connection_id, leg_id: leg.leg_id, attempt_number: 1, state: 'succeeded',
    });
    const invoice_id = f.invoice.invoice_id;
    const [transaction] = await f.db.table('transactions').insert({
      tenant: f.tenant, invoice_id, client_id: f.client.client_id, billing_profile_id,
      type: 'invoice_adjustment', status: 'completed', amount: -500, currency_code: currency,
    }).returning('transaction_id');
    const [allocation] = await f.db.table('credit_allocations').insert({
      tenant: f.tenant, ...transaction, invoice_id, billing_profile_id, amount: 500,
    }).returning('allocation_id');
    await f.ledger.effects().insert({
      adjustment_id, leg_id: leg.leg_id, attempt_id: attempt.attempt_id, ...transaction,
      effect_kind: 'consumed_adjustment', source_effect_key: leg.leg_id, amount_minor: 500,
      credit_allocation_id: allocation.allocation_id,
    });
    await f.db.table('invoices').where({ invoice_id }).update({ credit_applied: 500 });
    const before = await tracking();
    expect((await f.reverse(invoice_id)).totalRestored).toBe(0);
    expect((await f.reverse(invoice_id)).totalRestored).toBe(0);
    expect(await tracking()).toEqual(before);
    expect(await f.db.table('credit_tracking')).toEqual([before]);
    expect(Number((await f.db.table('invoices').where({ invoice_id }).first()).credit_applied)).toBe(500);
    // Settlement cannot take back a permanent offset, and must not fail on it either.
    expect((await context.db.transaction(trx => reverseCreditApplicationsForInvoice(
      trx, f.tenant, invoice_id, null, 'external_settlement', false, { excess: 500, creditApplied: 500 },
    ))).totalRestored).toBe(0);
    expect(await tracking()).toEqual(before);
    expect(Number((await f.db.table('invoices').where({ invoice_id }).first()).credit_applied)).toBe(500);
  });

  it.each(['completed', 'rejected'])('T012 restores refund credit in two parts after a partial settlement (%s row)', async (status) => {
    const f = await setupDrawdown();
    const { remaining, effects } = await f.issue();
    const invoiceId = await f.newInvoice(3000, false);
    await expect(f.applyInternal(invoiceId, 3000)).resolves.toEqual({ appliedAmount: 3000 });
    const applied = await effects();

    const settled = await context.db.transaction(trx => reverseCreditApplicationsForInvoice(
      trx, f.tenant, invoiceId, null, 'external_settlement', false, { excess: 1000, creditApplied: 3000 },
    ));
    expect(settled.totalRestored).toBe(1000);
    expect(await remaining()).toBe(3000);
    expect(Number((await f.db.table('credit_allocations').where({ invoice_id: invoiceId }).first()).amount)).toBe(2000);
    // The partial row of a linked draw counts whatever later happens to its status.
    await f.db.table('transactions').where({ invoice_id: invoiceId, type: 'credit_adjustment' }).update({ status });

    expect((await f.reverse(invoiceId)).totalRestored).toBe(2000);
    expect((await f.reverse(invoiceId)).totalRestored).toBe(0);
    expect(await remaining()).toBe(5000);
    expect(await effects()).toEqual(applied);
  });

  it.each([true, false])('S11 recovery draws refund credit only if issued before its finalization=%s', async (issuedBefore) => {
    const f = await setupDrawdown();
    const { remaining, tracking } = await f.issue();
    const issuedAt = new Date((await tracking()).created_at).getTime();
    const invoiceId = await f.newInvoice(3000, false);
    const policy = await resolveCreditDrawdownPolicy(context.db, f.tenant, f.client.client_id);
    const cutoff = new Date(issuedAt + (issuedBefore ? 60_000 : -60_000)).toISOString();
    const result = await context.db.transaction(trx => applyCreditToInvoiceInternal(
      f.tenant, { user_id: f.actor } as Parameters<typeof applyCreditToInvoiceInternal>[1],
      f.client.client_id, invoiceId, 3000,
      { systemPolicy: true, automaticResolution: { trx, policy }, refundCreditFinalizedAt: cutoff },
    ));
    expect(result).toEqual({ appliedAmount: issuedBefore ? 3000 : 0 });
    expect(await remaining()).toBe(issuedBefore ? 2000 : 5000);
  });

  it('T012 rolls back failed allocation and restoration writes and rejects inconsistent provenance', async () => {
    const f = await setupDrawdown();
    const { remaining, effects } = await f.issue();
    const invoiceId = await f.newInvoice(3000, false);
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME_SERVER,
        user: process.env.DB_USER_ADMIN || 'postgres', password: process.env.DB_PASSWORD_ADMIN,
      },
    });
    try {
      await admin.raw(`ALTER TABLE algapay_adjustment_effects
        ADD CONSTRAINT t012_fail_application CHECK (effect_kind <> 'credit_application') NOT VALID`);
      try {
        await expect(f.applyInternal(invoiceId, 3000)).rejects.toThrow('t012_fail_application');
        expect(await remaining()).toBe(5000);
        expect(await effects()).toEqual([]);
        await expectInvoiceCredit(f, invoiceId, 0);
      } finally {
        await admin.raw('ALTER TABLE algapay_adjustment_effects DROP CONSTRAINT t012_fail_application');
      }

      await expect(f.applyInternal(invoiceId, 3000)).resolves.toEqual({ appliedAmount: 3000 });
      const [effect] = await effects();
      const effectRow = () => f.db.table('algapay_adjustment_effects').where({ effect_id: effect.effect_id });
      await effectRow().update({ amount_minor: 2900 });
      await expect(f.reverse(invoiceId)).rejects.toThrow('Invalid refund credit application provenance');
      expect(await remaining()).toBe(2000);
      await effectRow().update({ amount_minor: 3000 });

      await admin.raw(`ALTER TABLE transactions
        ADD CONSTRAINT t012_fail_restore CHECK (type <> 'credit_adjustment') NOT VALID`);
      try {
        await expect(f.reverse(invoiceId)).rejects.toThrow('t012_fail_restore');
        expect(await remaining()).toBe(2000);
        await expectInvoiceCredit(f, invoiceId, 3000);
        expect(await f.db.table('transactions').where({ type: 'credit_adjustment' })).toEqual([]);
      } finally {
        await admin.raw('ALTER TABLE transactions DROP CONSTRAINT t012_fail_restore');
      }
      const results = await Promise.all([f.reverse(invoiceId), f.reverse(invoiceId)]);
      expect(results.map(result => result.totalRestored).sort((a, b) => a - b)).toEqual([0, 3000]);
      expect(await remaining()).toBe(5000);
    } finally {
      await admin.destroy();
    }
  });

  it.each([
    [null, null, true],
    [false, null, false],
    [false, true, true],
    [true, false, false],
    [null, false, false],
  ] as const)('T013 resolves tenant=%s and client=%s to auto-apply=%s', async (tenantPolicy, clientPolicy, automatic) => {
    const f = await setupDrawdown();
    const older = await f.newInvoice(2000);
    await f.finalize(older);
    if (tenantPolicy === null) await f.db.table('default_billing_settings').del();
    else await f.db.table('default_billing_settings').update({ credit_auto_apply_enabled: tenantPolicy });
    await f.db.table('client_billing_settings').update({ credit_auto_apply_enabled: clientPolicy });

    const { remaining, effects } = await f.issue();
    await expectInvoiceCredit(f, older, 0);
    const invoiceId = await f.newInvoice(2000);
    await f.finalize(invoiceId);
    await expectInvoiceCredit(f, invoiceId, automatic ? 2000 : 0);
    expect(await remaining()).toBe(automatic ? 3000 : 5000);

    if (!automatic) {
      const invoice = await f.db.table('invoices').where({ invoice_id: invoiceId }).first();
      expect(computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied), totalPaid: 0 }))
        .toBe(2000);
      allowCreditUpdate.value = false;
      try {
        expect(await f.apply(invoiceId, 2000)).toMatchObject({ permissionError: expect.any(String) });
        await expectInvoiceCredit(f, invoiceId, 0);
        expect(await effects()).toEqual([]);
        expect(await remaining()).toBe(5000);
      } finally {
        allowCreditUpdate.value = true;
      }
      expect(await f.apply(invoiceId, 2000)).toBeUndefined();
      await expectInvoiceCredit(f, invoiceId, 2000);
      expect(await remaining()).toBe(3000);
    }
  });

  it.each([false, true])('T013 rejects fractional manual draws with ordinary credit present=%s', async (mixed) => {
    const f = await setupDrawdown();
    const { effects } = await f.issue();
    if (mixed) await addLegacyCredit(f, 1000);
    await f.db.table('default_billing_settings').update({ credit_application_order: 'oldest_first' });
    const invoiceId = await f.newInvoice(4000, false);
    const { financial, ctx } = apiServices(f);
    const trackingRows = () => f.db.table('credit_tracking').orderBy('credit_id');
    const before = await trackingRows();

    // Headroom can clamp several of these inputs to whole units.
    for (const requestedAmount of [
      3000.5, 4500.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1,
      '3000' as unknown as number, Object(3000) as number,
    ]) {
      await expect(financial.applyCreditToInvoice({
        client_id: f.client.client_id, invoice_id: invoiceId, requested_amount: requestedAmount,
      }, ctx)).rejects.toMatchObject({ statusCode: 400, message: 'Refund credit applications require whole minor units.' });
      expect(await trackingRows()).toEqual(before);
      await expectInvoiceCredit(f, invoiceId, 0);
      expect(await effects()).toEqual([]);
    }

    expect(await f.applyInternal(invoiceId, 4000)).toEqual({ appliedAmount: 4000 });
    const appliedEffects = await effects();
    await expect(f.applyInternal(invoiceId, 0.5)).rejects.toMatchObject({ statusCode: 400 });
    await expect(f.applyInternal(invoiceId, 0)).rejects.toMatchObject({ statusCode: 400 });
    expect(await effects()).toEqual(appliedEffects);
    await expectInvoiceCredit(f, invoiceId, 4000);  });

  it('T012 retains the application and restoration history of an unfinalized draft', async () => {
    const f = await setupDrawdown();
    const { issued, tracking, remaining, effects } = await f.issue();
    const invoiceId = await f.newInvoice(3000);
    await f.finalize(invoiceId);
    await expectInvoiceCredit(f, invoiceId, 3000);
    expect(await remaining()).toBe(2000);
    expect(await unfinalizeInvoice(invoiceId)).toEqual({ success: true });
    expect(await remaining()).toBe(5000);

    const invoice = () => f.db.table('invoices').where({ invoice_id: invoiceId }).first();
    const transactions = () => f.db.table('transactions').where({ invoice_id: invoiceId }).orderBy('transaction_id');
    const allocations = () => f.db.table('credit_allocations').where({ invoice_id: invoiceId });
    const [effect] = await effects();
    const [allocation] = await allocations();
    const history = await transactions();
    const application = history.find(row => row.type === 'credit_application');
    const restorations = history.filter(row => row.type === 'credit_adjustment');
    expect(effect).toMatchObject({
      leg_id: f.request.legId,
      attempt_id: issued.attemptId,
      credit_allocation_id: allocation.allocation_id,
      transaction_id: application.transaction_id,
    });
    expect(allocation.transaction_id).toBe(application.transaction_id);
    expect(application.metadata.applied_credits).toEqual([
      { creditId: issued.creditTrackingId, transactionId: issued.transactionId, amount: 3000 },
    ]);
    expect(restorations).toHaveLength(1);
    expect(restorations[0].metadata.reversal_of).toBe(application.transaction_id);
    expect(Number(restorations[0].amount)).toBe(3000);
    const restoredDraft = await invoice();
    expect(restoredDraft).toMatchObject({ status: 'draft', finalized_at: null });
    const restoredCredit = await tracking();

    const deleteDraft = (id: string) => deleteInvoiceWithKnex(context.db, f.tenant, id, f.actor, { requireDraft: true });
    await expect(deleteDraft(invoiceId))
      .rejects.toThrow('This invoice has refund credit application history. Keep the invoice for your accounting records.');
    expect(await invoice()).toEqual(restoredDraft);
    expect(await transactions()).toEqual(history);
    expect(await allocations()).toEqual([allocation]);
    expect(await effects()).toEqual([effect]);
    expect(await tracking()).toEqual(restoredCredit);
    expect(await f.reverse(invoiceId)).toEqual({ reversedApplications: [], totalRestored: 0 });
    expect(await remaining()).toBe(5000);

    const ordinaryDraft = await f.newInvoice(3000);
    await deleteDraft(ordinaryDraft);
    expect(await f.db.table('invoices').where({ invoice_id: ordinaryDraft }).first()).toBeUndefined();
  });

  it.each([false, true])('T013 rejects non-positive requests with ordinary credit present=%s', async (mixed) => {
    const f = await setupDrawdown();
    await f.issue();
    if (mixed) await addLegacyCredit(f, 1000);
    const invoiceId = await f.newInvoice(4000, false);
    const { financial, ctx } = apiServices(f);
    const snapshot = () => Promise.all([
      f.db.table('invoices').where({ invoice_id: invoiceId }).first(),
      f.db.table('credit_tracking').orderBy('credit_id'),
      f.db.table('transactions').orderBy('transaction_id'),
      f.db.table('credit_allocations').orderBy('allocation_id'),
      f.db.table('algapay_adjustment_effects').orderBy('effect_id'),
    ]);
    const before = await snapshot();
    const validationError = { statusCode: 400, code: 'BAD_REQUEST', message: 'Credit application amount must be positive.' };
    for (const requested_amount of [0, -1]) {
      const request = { client_id: f.client.client_id, invoice_id: invoiceId, requested_amount };
      const parsed = applyCreditToInvoiceSchema.safeParse(request);
      expect(parsed.success).toBe(requested_amount === 0);
      if (!parsed.success) expect(handleApiError(parsed.error).status).toBe(400);

      await expect.soft(f.applyInternal(invoiceId, requested_amount)).rejects.toMatchObject(validationError);
      const response = await financial.applyCreditToInvoice(request, ctx).catch(handleApiError);
      expect.soft(response).toMatchObject({ status: 400 });
      if (response instanceof Response) {
        expect(await response.json()).toMatchObject({ error: { code: 'BAD_REQUEST', message: validationError.message } });
      }
      expect(await snapshot()).toEqual(before);
    }
    await expectInvoiceCredit(f, invoiceId, 0);
  });

  it('T013 finalizes without an application or warning when no credit is available', async () => {
    const f = await setupDrawdown();
    const invoiceId = await f.newInvoice(3000);
    await f.finalize(invoiceId);
    await expectInvoiceCredit(f, invoiceId, 0);
    expect(await f.applyInternal(invoiceId, 3000)).toEqual({ appliedAmount: 0 });
  });

  it.each([
    ['automatic', 'newest_first'],
    ['automatic', 'oldest_first'],
    ['manual', 'newest_first'],
    ['manual', 'oldest_first'],
  ] as const)('T012 reconciles a mixed draw with a fractional ordinary residual (%s, %s)', async (mode, order) => {
    const f = await setupDrawdown();
    const { issued, remaining, effects } = await f.issue();
    const ordinary = await addLegacyCredit(f, 2000);
    const ordinaryRows = () => f.db.table('credit_tracking').where({ credit_id: ordinary });
    await ordinaryRows().update({ remaining_amount: 1000.5 });
    await f.db.table('default_billing_settings').update({ credit_application_order: order });
    const invoiceId = await f.newInvoice(10000, mode === 'automatic');
    if (mode === 'automatic') {
      await f.finalize(invoiceId);
    } else {
      expect(await f.applyInternal(invoiceId, 10000)).toEqual({ appliedAmount: 6000 });
    }

    expect(await remaining()).toBe(0);
    expect(Number((await ordinaryRows().first()).remaining_amount)).toBe(0.5);
    await expectInvoiceCredit(f, invoiceId, 6000);
    const invoice = await f.db.table('invoices').where({ invoice_id: invoiceId }).first();
    expect(computeBalanceDue({ totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied), totalPaid: 0 }))
      .toBe(4000);

    const transaction = await f.db.table('transactions').where({ invoice_id: invoiceId, type: 'credit_application' }).first();
    expect(Number(transaction.amount)).toBe(-6000);
    expect(Number(transaction.balance_after)).toBe(0);
    const protectedDraw = expect.objectContaining({ creditId: issued.creditTrackingId, amount: 5000 });
    const ordinaryDraw = expect.objectContaining({ creditId: ordinary, amount: 1000 });
    expect(transaction.metadata.applied_credits).toEqual(
      order === 'newest_first' ? [protectedDraw, ordinaryDraw] : [ordinaryDraw, protectedDraw],
    );
    const allocation = await f.db.table('credit_allocations').where({ invoice_id: invoiceId }).first();
    expect(allocation.transaction_id).toBe(transaction.transaction_id);
    expect(Number(allocation.amount)).toBe(6000);
    const applicationEffects = await effects();
    expect(applicationEffects).toEqual([expect.objectContaining({
      credit_allocation_id: allocation.allocation_id, transaction_id: transaction.transaction_id,
    })]);
    expect(Number(applicationEffects[0].amount_minor)).toBe(5000);
    expect(await f.applyInternal(invoiceId, 4000)).toEqual({ appliedAmount: 0 });
    expect(await effects()).toEqual(applicationEffects);
    await expectInvoiceCredit(f, invoiceId, 6000);

    expect(await f.reverse(invoiceId)).toMatchObject({ totalRestored: 6000 });
    expect(await f.reverse(invoiceId)).toEqual({ reversedApplications: [], totalRestored: 0 });
    expect(Number((await f.db.table('invoices').where({ invoice_id: invoiceId }).first()).credit_applied)).toBe(0);
    expect(await remaining()).toBe(5000);
    expect(Number((await ordinaryRows().first()).remaining_amount)).toBe(1000.5);
    expect(await effects()).toEqual(applicationEffects);
    const restoration = await f.db.table('transactions').where({ invoice_id: invoiceId, type: 'credit_adjustment' });
    expect(restoration).toHaveLength(1);
    expect(Number(restoration[0].amount)).toBe(6000);
    expect(restoration[0].metadata.reversal_of).toBe(transaction.transaction_id);
  });

  it('lists and applies the spendable balances from the mixed CAD manual review fixture', async () => {
    const f = await setupDrawdown();
    const { issued, tracking, effects } = await f.issue();
    const ordinary = await addLegacyCredit(f, 1001);
    const ordinaryRows = () => f.db.table('credit_tracking').where({ credit_id: ordinary });
    await ordinaryRows().update({ remaining_amount: 1000.5 });
    await f.db.table('default_billing_settings').update({
      credit_auto_apply_enabled: false, credit_application_order: 'oldest_first',
    });
    const clientId = f.client.client_id;
    const invoiceId = await f.newInvoice(10000);
    const invoice = () => f.db.table('invoices').where({ invoice_id: invoiceId }).first();
    const balanceDue = async () => {
      const row = await invoice();
      return computeBalanceDue({
        totalAmount: Number(row.total_amount), creditApplied: Number(row.credit_applied), totalPaid: 0,
      });
    };
    const listing = () => listClientCredits(clientId, false, 1, 10, undefined, invoiceId, true);

    await f.finalize(invoiceId);
    await expectInvoiceCredit(f, invoiceId, 0);
    expect(await balanceDue()).toBe(10000);
    expect(await listing()).toMatchObject({
      total: 2,
      remainingInvoiceAmount: 10000,
      spendableTotal: 6000,
      credits: [
        expect.objectContaining({ credit_id: issued.creditTrackingId, remaining_amount: '5000.00' }),
        expect.objectContaining({ credit_id: ordinary, remaining_amount: '1000.50' }),
      ],
    });

    expect(await f.apply(invoiceId, 5000)).toBeUndefined();
    await expectInvoiceCredit(f, invoiceId, 5000);
    expect(await balanceDue()).toBe(5000);
    const transaction = await f.db.table('transactions').where({ invoice_id: invoiceId, type: 'credit_application' }).first();
    const allocation = await f.db.table('credit_allocations').where({ invoice_id: invoiceId }).first();
    expect(Number(transaction.amount)).toBe(-5000);
    expect(allocation.transaction_id).toBe(transaction.transaction_id);
    expect(Number(allocation.amount)).toBe(5000);
    const [effect] = await effects();
    expect(effect).toMatchObject({
      leg_id: f.request.legId, transaction_id: transaction.transaction_id, credit_allocation_id: allocation.allocation_id,
    });
    expect(Number(effect.amount_minor)).toBe(4000);

    const ordinaryResidual = await ordinaryRows().first();
    expect(ordinaryResidual).toMatchObject({ remaining_amount: '0.50', refund_origin_leg_id: null });
    expect(await tracking()).toMatchObject({ remaining_amount: '1000.00', refund_origin_leg_id: f.request.legId });
    expect(await listing()).toMatchObject({
      total: 1,
      remainingInvoiceAmount: 5000,
      spendableTotal: 1000,
      credits: [expect.objectContaining({ credit_id: issued.creditTrackingId, remaining_amount: '1000.00' })],
    });
    expect(await f.apply(invoiceId, 0.5)).toMatchObject({ actionError: expect.stringContaining('whole minor units') });
    expect(await f.apply(invoiceId, 1000)).toBeUndefined();
    expect(await balanceDue()).toBe(4000);
    expect(Number((await invoice()).credit_applied)).toBe(6000);
    expect(await tracking()).toMatchObject({ remaining_amount: '0.00', refund_origin_leg_id: f.request.legId });
    expect(await ordinaryRows().first()).toEqual(ordinaryResidual);
    expect((await effects()).map(row => Number(row.amount_minor)).sort((a, b) => a - b)).toEqual([1000, 4000]);
    expect(await listing()).toMatchObject({ total: 0, spendableTotal: 0, credits: [] });
  });

  it('returns the invoice-scoped whole-unit total on every credit page', async () => {
    const f = await setupDrawdown();
    const { issued } = await f.issue();
    const invoiceId = await f.newInvoice(10000, false);
    const eligible = await Promise.all(Array.from({ length: 11 }, () => addLegacyCredit(f, 101)));
    await f.db.table('credit_tracking').whereIn('credit_id', eligible).update({ remaining_amount: 100.75 });
    const wrongCurrency = await addLegacyCredit(f, 8000);
    const fractionalOnly = await addLegacyCredit(f, 1);
    await f.db.table('credit_tracking').where({ credit_id: wrongCurrency }).update({ currency_code: 'USD' });
    await f.db.table('credit_tracking').where({ credit_id: fractionalOnly }).update({ remaining_amount: 0.75 });

    for (const [page, length] of [[1, 10], [2, 2]]) {
      const result = await listClientCredits(f.client.client_id, false, page, 10, undefined, invoiceId, true);
      expect(result).toMatchObject({ total: 12, totalPages: 2, spendableTotal: 6100 });
      if (!('credits' in result)) throw new Error('Missing credit listing');
      expect(result.credits).toHaveLength(length);
      expect(result.credits.every(credit => [...eligible, issued.creditTrackingId].includes(credit.credit_id))).toBe(true);
    }
  });

  async function setupProjectCreditListing(invoiceAmount = 10000) {
    const f = await setupDrawdown();
    const [status] = await f.db.table('statuses').insert({
      tenant: f.tenant, name: 'Planning', status_type: 'project', order_number: 1, created_by: f.actor,
    }).returning('status_id');
    const [projectA, projectB] = await f.db.table('projects').insert(['A', 'B'].map(name => ({
      tenant: f.tenant, client_id: f.client.client_id, project_name: `Project ${name}`,
      status: status.status_id, wbs_code: name, project_number: `PRJ-${name}`,
    }))).returning('project_id');
    const invoiceId = await f.newInvoice(invoiceAmount, false);
    await f.db.table('invoices').where({ invoice_id: invoiceId }).update({ project_id: projectA.project_id });
    return { f, projectA, projectB, invoiceId };
  }

  it('keeps ordinary credits with non-object metadata spendable on project invoices', async () => {
    const { f, invoiceId } = await setupProjectCreditListing();
    const { issued } = await f.issue();
    const creditId = await addLegacyCredit(f, 1200);
    const { transaction_id } = await f.db.table('credit_tracking').where({ credit_id: creditId }).first();
    const transaction = () => f.db.table('transactions').where({ transaction_id });
    const expectedCredits = [{ creditId, amount: 1200 }];

    for (const metadata of ['"null"', '"[]"', '"123"', 'null', '[]', '123', 'true', null]) {
      await transaction().update({ metadata: context.db.raw('?::jsonb', [metadata]) });
      // PostgreSQL's text cast preserves JSON string quotes and distinguishes JSON null from SQL NULL.
      const stored = await transaction().first(context.db.raw('metadata::text AS metadata_text'));
      expect(stored.metadata_text).toBe(metadata);

      const regular = await listClientCredits(f.client.client_id);
      const spendable = await listClientCredits(f.client.client_id, false, 1, 20, undefined, invoiceId, true);
      expect(regular).toMatchObject({ total: 1 });
      expect(spendable).toMatchObject({ total: 2, totalPages: 1, spendableTotal: 6200 });
      if (!('credits' in regular) || !('credits' in spendable)) throw new Error('Missing credit listing');
      for (const { credits } of [regular, spendable]) {
        expect(credits.filter(credit => credit.credit_id !== issued.creditTrackingId)
          .map(credit => ({ creditId: credit.credit_id, amount: Number(credit.remaining_amount) })))
          .toEqual(expectedCredits);
      }
    }
  });

  it('excludes deposits for another project before counting, summing, and paging spendable credits', async () => {
    const { f, projectA, projectB, invoiceId } = await setupProjectCreditListing();
    const { issued } = await f.issue();
    const matching = await addLegacyCredit(f, 1200, {
      project_billing_credit_kind: 'project_deposit', project_id: projectA.project_id,
    });
    const unrestricted = await addLegacyCredit(f, 305);
    const reserved = await addLegacyCredit(f, 5000, {
      project_billing_credit_kind: 'project_deposit', project_id: projectB.project_id,
    });
    // Put the filtered deposit first in listing order so it would displace an eligible row.
    await f.db.table('credit_tracking').where({ credit_id: reserved }).update({ created_at: '2026-01-02T12:00:00Z' });
    await f.db.table('credit_tracking').where({ credit_id: unrestricted }).update({ remaining_amount: 304.75 });
    const list = (page: number, pageSize: number, target = invoiceId, spendableOnly = true) =>
      listClientCredits(f.client.client_id, false, page, pageSize, undefined, target, spendableOnly);

    const first = await list(1, 3);
    expect(first).toMatchObject({ total: 3, totalPages: 1, spendableTotal: 6504 });
    if (!('credits' in first)) throw new Error('Missing credit listing');
    expect(new Map(first.credits.map(row => [row.credit_id, Math.floor(Number(row.remaining_amount))])))
      .toEqual(new Map([[matching, 1200], [unrestricted, 304], [issued.creditTrackingId, 5000]]));
    expect(await list(2, 3)).toMatchObject({ credits: [], total: 3, totalPages: 1, spendableTotal: 6504 });

    const noProjectInvoice = await f.newInvoice(10000, false);
    expect(await list(1, 4, noProjectInvoice)).toMatchObject({ total: 4, spendableTotal: 11504 });
    expect(await list(1, 4, invoiceId, false)).toMatchObject({ total: 4 });
  });

  it('excludes a project deposit committed while the spendable listing is in progress', async () => {
    const { f, projectB, invoiceId } = await setupProjectCreditListing();
    const { issued } = await f.issue();
    const eligible = await addLegacyCredit(f, 1200);
    const list = () => listClientCredits(f.client.client_id, false, 1, 2, undefined, invoiceId, true);

    // Block the headroom query, which runs after metadata lookup and before the totals and page.
    const writer = await context.db.transaction();
    let pending: ReturnType<typeof list> | undefined;
    try {
      await writer.raw('LOCK TABLE invoice_payments IN ACCESS EXCLUSIVE MODE');
      const { rows: [backend] } = await writer.raw('SELECT pg_backend_pid() AS pid');
      pending = list();
      void pending.catch(() => {});
      await vi.waitFor(async () => {
        const { rows } = await context.db.raw(
          `SELECT pid FROM pg_stat_activity
           WHERE datname = current_database() AND ? = ANY(pg_blocking_pids(pid))
             AND query LIKE '%"invoice_payments"%'`,
          [backend.pid],
        );
        expect(rows).toHaveLength(1);
      }, { timeout: 5000 });

      const db = tenantDb(writer, f.tenant);
      // Store a JSON string inside JSONB to exercise the engine's legacy parser.
      const deposit = await addLegacyCredit({ ...f, db }, 5000, JSON.stringify(JSON.stringify({
        project_billing_credit_kind: 'project_deposit', project_id: projectB.project_id,
      })));
      await db.table('credit_tracking').where({ credit_id: deposit }).update({ created_at: '2026-01-02T12:00:00Z' });
      await writer.commit();

      const expected = {
        credits: [expect.objectContaining({ credit_id: issued.creditTrackingId }), expect.objectContaining({ credit_id: eligible })],
        total: 2, totalPages: 1, spendableTotal: 6200,
      };
      expect(await pending).toMatchObject(expected);
      expect(await list()).toMatchObject(expected);
    } finally {
      if (!writer.isCompleted()) await writer.rollback();
      await pending?.catch(() => {});
    }
  });

  it('T012 keeps separate fractional residuals below one spendable unit per row', async () => {
    const f = await setupDrawdown();
    const { remaining } = await f.issue();
    const ordinaryCredits = [await addLegacyCredit(f, 1000), await addLegacyCredit(f, 1000)];
    const ordinaryRows = () => f.db.table('credit_tracking').whereIn('credit_id', ordinaryCredits);
    await ordinaryRows().update({ remaining_amount: 0.75 });
    await f.db.table('default_billing_settings').update({ credit_application_order: 'oldest_first' });

    const invoiceId = await f.newInvoice(6000);
    await f.finalize(invoiceId);
    await expectInvoiceCredit(f, invoiceId, 5000);
    expect(await remaining()).toBe(0);
    expect((await ordinaryRows()).map(row => Number(row.remaining_amount))).toEqual([0.75, 0.75]);
    expect(await f.applyInternal(invoiceId, 1000)).toEqual({ appliedAmount: 0 });
    await expectInvoiceCredit(f, invoiceId, 5000);
  });

  it('preserves ordinary-only fractional balances and automatic ledger behavior', async () => {
    const f = await setupDrawdown();
    const creditId = await addLegacyCredit(f, 1001);
    const creditRow = () => f.db.table('credit_tracking').where({ credit_id: creditId });
    await creditRow().update({ remaining_amount: 1000.5 });
    const invoiceId = await f.newInvoice(3000);
    const invoice = await f.db.table('invoices').where({ invoice_id: invoiceId }).first();
    expect.soft(await getInvoiceAvailableCredit(context.db, f.tenant, f.client.client_id, invoice)).toBe(1000.5);

    const result = await finalizeInvoiceWithKnex(invoiceId, context.db, f.tenant, null, { internalValidation: true });
    expect(result.warnings).toEqual([expect.objectContaining({ step: 'credit_auto_apply' })]);
    await expectInvoiceCredit(f, invoiceId, 0);
    expect(Number((await creditRow().first()).remaining_amount)).toBe(1000.5);

    const secondCreditId = await addLegacyCredit(f, 1);
    await f.db.table('credit_tracking').where({ credit_id: secondCreditId }).update({ remaining_amount: 0.5 });
    const nextInvoiceId = await f.newInvoice(3000);
    await f.finalize(nextInvoiceId);
    await expectInvoiceCredit(f, nextInvoiceId, 1001);
    const balances = await f.db.table('credit_tracking').whereIn('credit_id', [creditId, secondCreditId]);
    expect(balances.map(row => Number(row.remaining_amount))).toEqual([0, 0]);
  });

  it.each(['', ' on a project invoice'])('preserves ordinary-only manual no-ops and database errors and accepts REST zero%s', async (projectCase) => {
    const { f, invoiceId } = projectCase
      ? await setupProjectCreditListing(3000)
      : await setupDrawdown().then(async f => ({ f, invoiceId: await f.newInvoice(3000, false) }));
    const creditId = await addLegacyCredit(f, 5000);
    const { financial, ctx } = apiServices(f);
    const request = { client_id: f.client.client_id, invoice_id: invoiceId, requested_amount: 0 };
    expect.soft(applyCreditToInvoiceSchema.safeParse(request).success).toBe(true);
    expect.soft(applyCreditToInvoiceSchema.safeParse({ ...request, requested_amount: -1 }).success).toBe(false);
    const blocker = await context.db.transaction();
    let pending: ReturnType<typeof financial.applyCreditToInvoice> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const locked = await tenantDb(blocker, f.tenant).table('credit_tracking')
        .where({ credit_id: creditId }).forUpdate().first('credit_id');
      expect(locked?.credit_id).toBe(creditId);

      // The blocker pins its connection, so the REST application uses a different session.
      pending = financial.applyCreditToInvoice(request, ctx);
      const result = await Promise.race([
        pending,
        new Promise<undefined>(resolve => { deadline = setTimeout(resolve, 5000); }),
      ]);
      if (!result) {
        const { rows: waiters } = await blocker.raw(`
          SELECT query FROM pg_stat_activity
          WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
        `);
        throw new Error(`REST zero did not complete within 5 seconds while the ordinary credit was locked. PostgreSQL waiters: ${JSON.stringify(waiters)}`);
      }
      expect(result).toMatchObject({ data: { success: true, appliedAmount: 0 } });
    } finally {
      clearTimeout(deadline);
      await blocker.rollback();
      await pending?.catch(() => undefined);
    }
    await expect.soft(f.applyInternal(invoiceId, -1)).resolves.toEqual({ appliedAmount: 0 });
    await expect(f.applyInternal(invoiceId, 500.5)).rejects.toMatchObject({ code: '22P02' });
    await expectInvoiceCredit(f, invoiceId, 0);
    expect(Number((await f.db.table('credit_tracking').where({ credit_id: creditId }).first()).remaining_amount)).toBe(5000);
  });

  it('rejects invalid protected credit applications on a project invoice', async () => {
    const { f, invoiceId } = await setupProjectCreditListing(3000);
    const { remaining, effects } = await f.issue();
    const { financial, ctx } = apiServices(f);
    for (const requested_amount of [0, -1, 0.5]) {
      const response = await financial.applyCreditToInvoice({
        client_id: f.client.client_id, invoice_id: invoiceId, requested_amount,
      }, ctx).catch(handleApiError);
      expect(response).toBeInstanceOf(Response);
      if (!(response instanceof Response)) throw new Error('Expected an HTTP error response');
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: {
          code: 'BAD_REQUEST',
          message: requested_amount <= 0
            ? 'Credit application amount must be positive.'
            : 'Refund credit applications require whole minor units.',
        },
      });
    }
    await expectInvoiceCredit(f, invoiceId, 0);
    expect(await remaining()).toBe(5000);
    expect(await effects()).toEqual([]);
  });

  it('preserves ordinary behavior beside protected credit on a sibling profile', async () => {
    const f = await setupDrawdown();
    const { remaining } = await f.issue();
    const sibling = f.newDefault.billing_profile_id;
    const otherCurrencyInvoice = await targetInvoice(f, sibling, 'USD');
    expect(await f.applyInternal(otherCurrencyInvoice, 600)).toEqual({ appliedAmount: 0 });

    const creditId = await addLegacyCredit(f, 1001);
    await f.db.table('credit_tracking').where({ credit_id: creditId }).update({ remaining_amount: 1000.5 });
    const invoiceId = await targetInvoice(f, sibling, currency);
    const clientId = f.client.client_id;
    const { financial, ctx } = apiServices(f);
    const requested = await listClientCredits(clientId, false, 1, 10, undefined, invoiceId, true);
    expect(requested).toEqual(await listClientCredits(clientId, false, 1, 10, undefined, invoiceId));
    expect(requested).toMatchObject({
      credits: [expect.objectContaining({ credit_id: creditId, remaining_amount: '1000.50' })],
    });
    expect(await financial.applyCreditToInvoice({ client_id: clientId, invoice_id: invoiceId, requested_amount: 0 }, ctx))
      .toMatchObject({ data: { success: true, appliedAmount: 0 } });
    await expect(f.applyInternal(invoiceId, 500.5)).rejects.toMatchObject({ code: '22P02' });
    await expectInvoiceCredit(f, invoiceId, 0);
    expect(await remaining()).toBe(5000);
  });

  it('T013 preserves ordinary-credit clamping for a fractional request', async () => {
    const f = await setupDrawdown();
    await addLegacyCredit(f, 5000);
    const invoiceId = await f.newInvoice(3000, false);
    const { financial, ctx } = apiServices(f);

    const result = await financial.applyCreditToInvoice({
      client_id: f.client.client_id, invoice_id: invoiceId, requested_amount: 3000.5,
    }, ctx);
    expect(result.data).toEqual({ success: true, appliedAmount: 3000 });
    await expectInvoiceCredit(f, invoiceId, 3000);
  });

  it('T013 serializes competing invoices against the same remaining protected balance', async () => {
    const f = await setupDrawdown();
    const { issued, remaining, effects } = await f.issue();
    const invoiceIds = await Promise.all([f.newInvoice(4000, false), f.newInvoice(4000, false)]);
    const blocker = await context.db.transaction();
    await tenantDb(blocker, f.tenant).table('credit_tracking').where({ credit_id: issued.creditTrackingId }).forUpdate().first();
    const pending = Promise.allSettled(invoiceIds.map(invoiceId => f.applyInternal(invoiceId, 4000)));
    try {
      await vi.waitFor(async () => {
        const { rows: [waiters] } = await context.db.raw(`SELECT COUNT(*) AS count FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        expect(Number(waiters.count)).toBe(2);
      }, { timeout: 5000 });
    } finally {
      await blocker.rollback();
      await pending;
    }
    const results = (await pending).map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    expect(results.map(result => result.appliedAmount).sort((a, b) => a - b)).toEqual([1000, 4000]);
    expect(await remaining()).toBe(0);
    for (const [index, invoiceId] of invoiceIds.entries()) {
      const amount = results[index].appliedAmount;
      await expectInvoiceCredit(f, invoiceId, amount);
      const allocation = await f.db.table('credit_allocations').where({ invoice_id: invoiceId }).first();
      const effect = (await effects()).find(effect => effect.credit_allocation_id === allocation.allocation_id);
      expect(effect?.transaction_id).toBe(allocation.transaction_id);
      expect(Number(effect?.amount_minor)).toBe(amount);
      const invoice = await f.db.table('invoices').where({ invoice_id: invoiceId }).first();
      expect(Number(invoice.total_amount) - Number(invoice.credit_applied)).toBe(4000 - amount);
    }
  });
});

describe('T002 linked AlgaPay corrections refuse generic mutation (issued credit)', () => {
  beforeAll(async () => {
    wireLocalTestDbEnv();
    context.db = await createTestDbConnection({ runSeeds: false });
  }, 240_000);

  afterAll(async () => {
    await context.db?.destroy();
  });

  async function issuedFixture() {
    const f = await fixture({ amount: 5000, switchDefault: false });
    return { f, issued: await issueRefundCredit(context.db, f.request) };
  }

  const available = (f: Fixture) => getAvailableCredit(
    context.db, f.tenant, f.client.client_id, currency, f.originalProfile.billing_profile_id);

  it('protects an unused issued note on every generic path and allows a harmless header edit', async () => {
    const { f, issued } = await issuedFixture();
    const noteId = issued.creditNoteInvoiceId;

    await expectRefundNoteProtected(context.db, f.tenant, f.actor, noteId, f.newDefault.billing_profile_id);
    expect(await available(f)).toBe(5000);

    const { invoices, ctx } = linkedRecordServices(context.db, f.tenant, f.actor);
    // A header round-trip that changes nothing protected still succeeds.
    await invoices.update(noteId, { billing_profile_id: f.originalProfile.billing_profile_id } as any, ctx);
    expect(await f.db.table('invoices').where({ invoice_id: noteId }).first()).toMatchObject({
      status: 'sent', billing_profile_id: f.originalProfile.billing_profile_id,
    });
  });

  it('protects the source invoice of an issued credit from void, unfinalize, delete and recorded refunds', async () => {
    const { f } = await issuedFixture();
    await expectRecordRefundRefused(context.db, f.tenant, f.actor, f.invoice.invoice_id);
    // With its payment unwound, only the linked credit still stands in the way.
    await f.db.table('invoice_payments').insert({
      tenant: f.tenant, invoice_id: f.invoice.invoice_id, amount: -50000, payment_method: 'algapay', status: 'reversed',
    });
    await expectVoidRefused(context.db, f.tenant, f.actor, f.invoice.invoice_id, 'linked_adjustment_source');
    await expectReopenRefused(context.db, f.tenant, f.actor, f.invoice.invoice_id);
  });

  it('keeps a restoration row final so a rejected or reversed row cannot restore a draw twice', async () => {
    const { f, issued } = await issuedFixture();
    const target = await targetInvoice(f, f.originalProfile.billing_profile_id, currency);
    await applyCreditToInvoice(f.client.client_id, target, 3000);
    expect(await available(f)).toBe(2000);
    expect(await unfinalizeInvoice(target)).toEqual({ success: true });
    expect(await available(f)).toBe(5000);

    const rows = () => f.db.table('transactions').where({ invoice_id: target });
    const application = (await rows()).find(row => row.type === 'credit_application')!;
    const restoration = (await rows()).find(row => row.type === 'credit_adjustment')!;
    const [unrelated] = await f.db.table('transactions').insert({
      tenant: f.tenant, client_id: f.client.client_id, type: 'credit_issuance', status: 'completed',
      currency_code: currency, amount: 100,
    }).returning('transaction_id');
    const linked = [restoration.transaction_id, application.transaction_id, issued.transactionId];
    const { financial, ctx } = linkedRecordServices(context.db, f.tenant, f.actor);

    for (const operation of ['approve', 'reject', 'reverse'] as const) {
      const before = await tenantBooks(context.db, f.tenant);
      const { data } = await financial.bulkTransactionOperation(
        { operation, transaction_ids: linked } as any, ctx);
      expect(data).toMatchObject({ successful: 0, failed: 3 });
      for (const result of data.results) expect(result.error).toContain('AlgaPay refund correction');
      expect(await tenantBooks(context.db, f.tenant)).toEqual(before);
    }
    const { data } = await financial.bulkTransactionOperation(
      { operation: 'reject', transaction_ids: [restoration.transaction_id, unrelated.transaction_id] } as any, ctx);
    expect(data).toMatchObject({ successful: 1, failed: 1 });
    expect(await f.db.table('transactions').where(unrelated).first()).toMatchObject({ status: 'rejected' });

    // A row rejected before these guards existed still counts as the one restoration.
    await f.db.table('transactions').where({ transaction_id: restoration.transaction_id })
      .update({ status: 'rejected' });
    await context.db.transaction(trx =>
      reverseCreditApplicationsForInvoice(trx, f.tenant, target, f.actor, 'T002 replay'));
    expect((await rows()).filter(row => row.type === 'credit_adjustment')).toHaveLength(1);
    expect(await available(f)).toBe(5000);
  });

  it('refuses generic edit and delete of the issuance, application and restoration rows', async () => {
    const { f, issued } = await issuedFixture();
    const profile = f.originalProfile.billing_profile_id;
    const restored = await targetInvoice(f, profile, currency);
    const held = await targetInvoice(f, profile, currency);
    await applyCreditToInvoice(f.client.client_id, restored, 1000);
    await applyCreditToInvoice(f.client.client_id, held, 3000);
    expect(await unfinalizeInvoice(restored)).toEqual({ success: true });
    expect(await available(f)).toBe(2000);

    const row = (invoiceId: string, type: string) =>
      f.db.table('transactions').where({ invoice_id: invoiceId, type }).first();
    const restoration = await row(restored, 'credit_adjustment');
    await expectTransactionEditsRefused(context.db, f.tenant, f.actor, [
      issued.transactionId,
      (await row(held, 'credit_application')).transaction_id,
      (await row(restored, 'credit_application')).transaction_id,
      restoration.transaction_id,
    ]);

    // Dropping `reversal_of` would make the restored draw look active again.
    const { financial, ctx } = linkedRecordServices(context.db, f.tenant, f.actor);
    const { reversal_of: _dropped, ...metadata } = restoration.metadata;
    await expect(financial.update(restoration.transaction_id, { metadata } as any, ctx))
      .rejects.toThrow('AlgaPay refund correction');
    await context.db.transaction(trx =>
      reverseCreditApplicationsForInvoice(trx, f.tenant, restored, f.actor, 'T002 replay'));
    expect(await available(f)).toBe(2000);
  });

  it('still edits and deletes ordinary transactions in the same tenant', async () => {
    const { f } = await issuedFixture();
    const { financial, ctx } = linkedRecordServices(context.db, f.tenant, f.actor);
    const invoiceId = await targetInvoice(f, f.originalProfile.billing_profile_id, currency);
    const ids = (await f.db.table('transactions').insert([invoiceId, null].map(invoice_id => ({
      tenant: f.tenant, client_id: f.client.client_id, invoice_id, type: 'service_adjustment',
      status: 'completed', amount: 100,
    }))).returning('transaction_id')).map(row => row.transaction_id as string);

    for (const transactionId of ids) {
      expect(await financial.update(transactionId, { metadata: { note: 'edited' } } as any, ctx))
        .toMatchObject({ transaction_id: transactionId, metadata: { note: 'edited' } });
      await financial.update(transactionId, { amount: 250, status: 'pending' } as any, ctx);
      const edited = await f.db.table('transactions').where({ transaction_id: transactionId }).first();
      expect(edited).toMatchObject({ status: 'pending', metadata: { note: 'edited' } });
      expect(Number(edited.amount)).toBe(250);
      await financial.delete(transactionId, ctx);
      expect(await f.db.table('transactions').where({ transaction_id: transactionId }).first()).toBeUndefined();
    }
    await expect(financial.update(randomUUID(), { amount: 1 } as any, ctx))
      .rejects.toThrow('Resource not found or permission denied');
  });

  const forgedRefusal = /restoration of an AlgaPay refund credit draw/;

  /** Refused with a 409 that leaves every financial record and the audit log alone. */
  async function expectRefused(f: Fixture, call: () => Promise<unknown>, reason = forgedRefusal) {
    const books = async () => [
      await tenantBooks(context.db, f.tenant),
      await f.db.table('audit_logs').orderBy('audit_id'),
    ];
    const before = await books();
    const error: any = await call().then(() => null, (failure) => failure);
    expect(error?.message).toMatch(reason);
    expect(handleApiError(error).status).toBe(409);
    expect(await books()).toEqual(before);
  }

  /** Refund credit drawn onto a target invoice and onto a control, with the target's forged restoration. */
  async function forgeryFixture() {
    const { f, issued } = await issuedFixture();
    const target = await drawnInvoice(f, 3000);
    const control = await drawnInvoice(f, 1500);
    const application = await f.db.table('transactions')
      .where({ invoice_id: target, type: 'credit_application' }).first();
    const forged = {
      tenant: f.tenant, client_id: f.client.client_id, invoice_id: target, amount: 3000, balance_after: 0,
      type: 'credit_adjustment', status: 'completed', metadata: { reversal_of: application.transaction_id },
    };
    return { f, issued, target, control, forged, ...linkedRecordServices(context.db, f.tenant, f.actor) };
  }

  /** A normal void restores exactly the target's own draw, once. */
  async function expectOwnDrawRestoredOnce(f: Fixture, target: string, control: string) {
    expect(await available(f)).toBe(500);
    const untouched = await invoiceBooks(f, control);

    expect(await voidInvoice(target, 'T002 void')).toEqual({ success: true });
    expect(await available(f)).toBe(3500);
    expect((await restorations(f, target)).map(row => Number(row.amount))).toEqual([3000]);

    await voidInvoice(target, 'T002 repeat');
    await context.db.transaction(trx =>
      reverseCreditApplicationsForInvoice(trx, f.tenant, target, f.actor, 'T002 replay'));
    expect(await available(f)).toBe(3500);
    expect(await restorations(f, target)).toHaveLength(1);
    expect(await invoiceBooks(f, control)).toEqual(untouched);
  }

  it('refuses to create a forged restoration of a linked draw through any create path', async () => {
    const { f, issued, target, control, forged, financial, ctx } = await forgeryFixture();
    const controller = new ApiFinancialController();
    (controller as any).financialService = financial;
    let body: unknown;
    vi.spyOn(controller as any, 'authenticate').mockResolvedValue({ context: ctx, json: async () => body });
    vi.spyOn(controller as any, 'checkPermission').mockResolvedValue(undefined);

    // Readers do not all filter on invoice or status, so neither narrows the rule.
    for (const variant of [
      forged,
      { ...forged, status: 'pending' },
      { ...forged, status: 'failed' },
      { ...forged, invoice_id: control },
      { ...forged, invoice_id: undefined },
    ]) {
      await expectRefused(f, () => financial.createTransaction(variant as any, ctx));
      await expectRefused(f, () => financial.create(variant as any, ctx));
    }

    // `POST /financial/invoices/[id]/items` is served by the controller's `create()`.
    body = forged;
    const before = await tenantBooks(context.db, f.tenant);
    const response = await controller.create()({} as any);
    expect(response.status).toBe(409);
    expect(await tenantBooks(context.db, f.tenant)).toEqual(before);

    for (const type of ['payment', 'partial_payment', 'credit_application']) {
      await expectRefused(f, () => financial.create(
        { ...forged, type, invoice_id: issued.creditNoteInvoiceId, metadata: undefined } as any, ctx),
      /records an AlgaPay refund correction/);
    }

    await expectOwnDrawRestoredOnce(f, target, control);
  });

  it('refuses to edit an ordinary row into a forged restoration, in one step or several', async () => {
    const { f, target, control, forged, financial, ctx } = await forgeryFixture();
    const patch: Record<string, Record<string, unknown>> = {
      type: { type: forged.type },
      invoice_id: { invoice_id: target },
      metadata: { metadata: forged.metadata },
    };
    const ordinaryRow = async () => (await financial.create(
      { client_id: f.client.client_id, type: 'service_adjustment', amount: 3000, status: 'completed' } as any, ctx,
    )).transaction_id;
    const edit = (id: string, data: Record<string, unknown>) => () => financial.update(id, data as any, ctx);

    const single = await ordinaryRow();
    await expectRefused(f, edit(single, { ...patch.type, ...patch.invoice_id, ...patch.metadata }));
    await financial.delete(single, ctx);

    for (const order of [
      ['type', 'invoice_id', 'metadata'], ['type', 'metadata', 'invoice_id'],
      ['invoice_id', 'type', 'metadata'], ['invoice_id', 'metadata', 'type'],
      ['metadata', 'type', 'invoice_id'], ['metadata', 'invoice_id', 'type'],
    ]) {
      const id = await ordinaryRow();
      // The step that completes the `credit_adjustment` and `reversal_of` pair is the refused one.
      const completing = Math.max(order.indexOf('type'), order.indexOf('metadata'));
      for (const [step, field] of order.entries()) {
        if (step === completing) await expectRefused(f, edit(id, patch[field]));
        else await edit(id, patch[field])();
      }
      await financial.delete(id, ctx);
    }

    await expectOwnDrawRestoredOnce(f, target, control);
  });

  it('still creates and edits adjustments that restore no linked draw', async () => {
    const { f, forged, financial, ctx } = await forgeryFixture();
    const invoiceId = await targetInvoice(f, f.originalProfile.billing_profile_id, currency);
    const ordinary = await financial.create(
      { ...forged, invoice_id: invoiceId, type: 'credit_application', metadata: undefined } as any, ctx);

    for (const metadata of [
      undefined, { note: 'no link' }, { reversal_of: ordinary.transaction_id },
      { reversal_of: randomUUID() }, { reversal_of: 'INV-12' },
    ]) {
      const row = { ...forged, invoice_id: invoiceId, metadata };
      const created = [
        ((await financial.createTransaction(row as any, ctx)).data as any).transaction_id,
        (await financial.create(row as any, ctx)).transaction_id,
      ];
      for (const id of created) {
        expect(await financial.update(id, { amount: 250 } as any, ctx)).toMatchObject({ transaction_id: id });
        await financial.update(id, { type: 'credit_adjustment', invoice_id: invoiceId, metadata } as any, ctx);
      }
    }
    expect(await f.db.table('transactions').where({ invoice_id: invoiceId, type: 'credit_adjustment' }))
      .toHaveLength(10);
  });

  it('refuses generic edit and delete of a partial restoration row, so the rest restores exactly once', async () => {
    const { f } = await issuedFixture();
    const target = await drawnInvoice(f, 3000);
    const application = await f.db.table('transactions')
      .where({ invoice_id: target, type: 'credit_application' }).first();
    await context.db.transaction(trx => reverseCreditApplicationsForInvoice(
      trx, f.tenant, target, null, 'external_settlement', false, { excess: 1000, creditApplied: 3000 }));
    const [partial] = await restorations(f, target);
    expect(partial.metadata.partial_reversal_of).toBe(application.transaction_id);

    await expectTransactionEditsRefused(context.db, f.tenant, f.actor, [partial.transaction_id]);
    const { financial, ctx } = linkedRecordServices(context.db, f.tenant, f.actor);
    const { partial_reversal_of: _dropped, ...metadata } = partial.metadata;
    await expectRefused(f, () => financial.update(partial.transaction_id, { metadata } as any, ctx),
      /belongs to an AlgaPay refund correction/);

    expect(await available(f)).toBe(3000);
    expect(await voidInvoice(target, 'T002 void')).toEqual({ success: true });
    await context.db.transaction(trx =>
      reverseCreditApplicationsForInvoice(trx, f.tenant, target, f.actor, 'T002 replay'));
    expect(await available(f)).toBe(5000);
    expect((await restorations(f, target)).map(row => Number(row.amount)).sort()).toEqual([1000, 2000]);
  });

  it('refuses a forged partial restoration of a linked draw on create and on edit', async () => {
    const { f, issued, target, control, forged, financial, ctx } = await forgeryFixture();
    const metadata = {
      partial_reversal_of: forged.metadata.reversal_of,
      restored_credits: [{ creditId: issued.creditTrackingId, amount: 1000 }],
    };
    const partial = { ...forged, amount: 1000, metadata };
    for (const variant of [partial, { ...partial, status: 'pending' }, { ...partial, invoice_id: undefined }]) {
      await expectRefused(f, () => financial.createTransaction(variant as any, ctx));
      await expectRefused(f, () => financial.create(variant as any, ctx));
    }

    const { transaction_id: id } = await financial.create(
      { client_id: f.client.client_id, type: 'service_adjustment', amount: 1000, status: 'completed' } as any, ctx);
    await expectRefused(f, () => financial.update(
      id, { type: 'credit_adjustment', invoice_id: target, metadata } as any, ctx));
    await financial.update(id, { type: 'credit_adjustment', invoice_id: target } as any, ctx);
    await expectRefused(f, () => financial.update(id, { metadata } as any, ctx));
    await financial.delete(id, ctx);

    await expectOwnDrawRestoredOnce(f, target, control);
  });

  it('still edits and deletes a partial restoration of an ordinary application', async () => {
    const { f } = await issuedFixture();
    const { financial, ctx } = linkedRecordServices(context.db, f.tenant, f.actor);
    const invoiceId = await targetInvoice(f, f.originalProfile.billing_profile_id, currency);
    const row = { tenant: f.tenant, client_id: f.client.client_id, invoice_id: invoiceId, status: 'completed' };
    const [application] = await f.db.table('transactions')
      .insert({ ...row, type: 'credit_application', amount: -3000 }).returning('transaction_id');
    const metadata = { partial_reversal_of: application.transaction_id, restored_credits: [] };
    const [{ transaction_id: id }] = await f.db.table('transactions')
      .insert({ ...row, type: 'credit_adjustment', amount: 1000, metadata }).returning('transaction_id');

    await financial.update(id, { metadata: { ...metadata, note: 'edited' } } as any, ctx);
    await financial.update(id, { amount: 250, status: 'pending' } as any, ctx);
    const edited = await f.db.table('transactions').where({ transaction_id: id }).first();
    expect(edited).toMatchObject({ status: 'pending', metadata: { ...metadata, note: 'edited' } });
    expect(Number(edited.amount)).toBe(250);
    await financial.delete(id, ctx);
    expect(await f.db.table('transactions').where({ transaction_id: id }).first()).toBeUndefined();
  });

  it('has the database reject direct writes that would break the refund origin', async () => {
    const { f, issued } = await issuedFixture();
    const violations: Array<[string, Record<string, unknown>, Array<Record<string, unknown>>]> = [
      ['invoices', { invoice_id: issued.creditNoteInvoiceId }, [
        { status: 'draft' }, { status: 'cancelled' }, { status: 'void' },
        { finalized_at: null }, { invoice_type: 'standard' },
      ]],
      ['credit_tracking', { credit_id: issued.creditTrackingId }, [
        { expiration_date: date }, { is_expired: true }, { remaining_amount: -1 }, { remaining_amount: 5001 },
      ]],
      ['transactions', { transaction_id: issued.transactionId }, [
        { status: 'rejected' }, { status: 'reversed' }, { expiration_date: date },
      ]],
    ];
    const before = await tenantBooks(context.db, f.tenant);
    for (const [table, key, patches] of violations) {
      for (const patch of patches) {
        await expect(f.db.table(table).where(key).update(patch))
          .rejects.toThrow(`${table}_refund_origin_state_check`);
      }
    }
    // The consumed-note column belongs to consumed effects and to real invoices.
    const effect = () => f.db.table('algapay_adjustment_effects').where({ credit_tracking_id: issued.creditTrackingId });
    await expect(effect().update({ consumed_credit_note_invoice_id: issued.creditNoteInvoiceId }))
      .rejects.toThrow('algapay_adj_effect_consumed_note_check');
    expect(await tenantBooks(context.db, f.tenant)).toEqual(before);
  });

  /** A consuming invoice holding `amount` of the issued refund credit. */
  async function drawnInvoice(f: Fixture, amount: number) {
    const invoiceId = await targetInvoice(f, f.originalProfile.billing_profile_id, currency);
    expect(await applyCreditToInvoice(f.client.client_id, invoiceId, amount)).toBeUndefined();
    return invoiceId;
  }

  const webhook = (f: Fixture, invoiceId: string, status: string) =>
    setStatusByWebhook(context.db, f.tenant, invoiceId, status);

  const invoiceBooks = async (f: Fixture, invoiceId: string) => Promise.all(
    ['invoices', 'transactions', 'credit_allocations'].map(async (table) =>
      (await f.db.table(table).where({ invoice_id: invoiceId })) as Array<Record<string, any>>));

  const restorations = async (f: Fixture, invoiceId: string) =>
    (await invoiceBooks(f, invoiceId))[1].filter(row => row.type === 'credit_adjustment');

  it('restores exactly the cancelled invoice\'s own draw when a webhook cancels it, once', async () => {
    const { f } = await issuedFixture();
    const cancelled = await drawnInvoice(f, 3000);
    const other = await drawnInvoice(f, 1500);
    expect(await available(f)).toBe(500);
    const untouched = await invoiceBooks(f, other);

    expect(await webhook(f, cancelled, 'cancelled'))
      .toMatchObject({ success: true, metadata: { status: 'cancelled' } });
    const [[invoice]] = await invoiceBooks(f, cancelled);
    expect(invoice).toMatchObject({
      status: 'cancelled', custom_fields: { inbound_webhook_status_delivery_id: expect.any(String) },
    });
    expect(Number(invoice.credit_applied)).toBe(0);
    expect(await available(f)).toBe(3500);
    expect((await restorations(f, cancelled)).map(row => Number(row.amount))).toEqual([3000]);
    expect(await invoiceBooks(f, other)).toEqual(untouched);

    // A redelivery under a new ID, and a second pass through `cancelled`, find no draw left.
    const before = await tenantBooks(context.db, f.tenant);
    expect(await webhook(f, cancelled, 'cancelled')).toMatchObject({ success: true });
    expect(await tenantBooks(context.db, f.tenant)).toEqual(before);
    expect(await webhook(f, cancelled, 'sent')).toMatchObject({ success: true });
    expect(await webhook(f, cancelled, 'cancelled')).toMatchObject({ success: true });
    expect(await restorations(f, cancelled)).toHaveLength(1);
    expect(await available(f)).toBe(3500);
  });

  it('keeps the draw through a webhook `draft` and restores it on the following `cancelled`', async () => {
    const { f } = await issuedFixture();
    const invoiceId = await drawnInvoice(f, 3000);

    expect(await webhook(f, invoiceId, 'draft')).toMatchObject({ success: true });
    expect(await available(f)).toBe(2000);
    expect(await webhook(f, invoiceId, 'cancelled')).toMatchObject({ success: true });
    expect(await available(f)).toBe(5000);
    expect(await restorations(f, invoiceId)).toHaveLength(1);
  });

  it('refuses a webhook cancellation of a consuming invoice with a recorded payment', async () => {
    const { f } = await issuedFixture();
    const invoiceId = await drawnInvoice(f, 3000);
    await f.db.table('invoice_payments').insert({
      tenant: f.tenant, invoice_id: invoiceId, amount: 1000, payment_method: 'check', status: 'completed',
    });
    const before = await tenantBooks(context.db, f.tenant);

    expect(await webhook(f, invoiceId, 'cancelled'))
      .toMatchObject({ success: false, message: expect.stringContaining('before voiding') });
    expect(await tenantBooks(context.db, f.tenant)).toEqual(before);
  });

  it('keeps the bare status write for webhook cancellations without refund credit', async () => {
    const f = await fixture({ amount: 5000, switchDefault: false });
    await addLegacyCredit(f, 1000);
    const withCredit = await drawnInvoice(f, 1000);
    const plain = await targetInvoice(f, f.originalProfile.billing_profile_id, currency);

    for (const invoiceId of [withCredit, plain]) {
      const [[invoice], ...ledger] = await invoiceBooks(f, invoiceId);
      expect(await webhook(f, invoiceId, 'cancelled')).toMatchObject({ success: true });
      const [[after], ...afterLedger] = await invoiceBooks(f, invoiceId);
      expect(after).toMatchObject({ status: 'cancelled', credit_applied: invoice.credit_applied });
      expect(afterLedger).toEqual(ledger);
    }
  });

  it('still records payments and applies credit on ordinary invoices through every guarded path', async () => {
    const { f } = await issuedFixture();
    const { financial, invoices, ctx } = linkedRecordServices(context.db, f.tenant, f.actor);
    const client_id = f.client.client_id;
    const target = () => targetInvoice(f, f.originalProfile.billing_profile_id, currency);
    const read = (invoiceId: string) => f.db.table('invoices').where({ invoice_id: invoiceId }).first();

    const paid = await target();
    await invoices.recordPayment({ invoice_id: paid, payment_amount: 100, payment_method: 'check' } as any, ctx);
    expect(await f.db.table('invoice_payments').where({ invoice_id: paid })).toHaveLength(1);

    const [viaInvoice, viaBulk, viaFinancial, viaAction] = [
      await target(), await target(), await target(), await target(),
    ];
    await invoices.applyCredit({ invoice_id: viaInvoice, credit_amount: 100 }, ctx);
    expect(await bulkApplyCredit(invoices, ctx, [viaBulk], 100)).toMatchObject({ errors: [] });
    await financial.applyCreditToInvoice({ client_id, invoice_id: viaFinancial, requested_amount: 100 }, ctx);
    expect(await applyCreditToInvoice(client_id, viaAction, 100)).toBeUndefined();
    for (const invoiceId of [viaInvoice, viaBulk, viaFinancial, viaAction]) {
      expect(Number((await read(invoiceId)).credit_applied)).toBe(100);
    }
    // Other failures keep the bulk endpoint's generic wording.
    expect((await bulkApplyCredit(invoices, ctx, [viaBulk], 1_000_000)).errors)
      .toEqual([`Error applying credit to invoice ${viaBulk}: credit application failed.`]);

    const row = { client_id, invoice_id: paid, amount: 100, balance_after: 0, tenant: f.tenant };
    for (const type of ['payment', 'partial_payment', 'credit_application']) {
      const { data } = await financial.createTransaction({ ...row, type } as any, ctx);
      await financial.update((data as any).transaction_id, { type, invoice_id: paid } as any, ctx);
    }
    expect(await f.db.table('transactions').where({ invoice_id: paid })).toHaveLength(3);
  });

  it('leaves ordinary invoices, credit notes, payments and transactions as before in the same tenant', async () => {
    const { f } = await issuedFixture();
    const profile = f.originalProfile.billing_profile_id;
    const { financial, invoices, ctx } = linkedRecordServices(context.db, f.tenant, f.actor);
    const read = (invoiceId: string) => f.db.table('invoices').where({ invoice_id: invoiceId }).first();

    const invoiceId = await targetInvoice(f, profile, currency);
    await invoices.update(invoiceId, { billing_profile_id: f.newDefault.billing_profile_id } as any, ctx);
    expect(await read(invoiceId)).toMatchObject({ billing_profile_id: f.newDefault.billing_profile_id });

    const paid = await recordExternalPayment(context.db, f.tenant, {
      invoiceId, amount: 1000, provider: 'quickbooks', referenceNumber: 'ordinary', currency,
    });
    expect(await reverseExternalPayment(context.db, f.tenant, {
      invoiceId, amount: 1000, provider: 'quickbooks', referenceNumber: 'reversal:ordinary',
      transactionMetadata: { reversed_payment_row: paid.paymentId },
    })).toMatchObject({ success: true, paymentRecorded: true });

    const transaction = (await f.db.table('transactions').where({ invoice_id: invoiceId, type: 'payment' }))[0];
    expect((await financial.bulkTransactionOperation(
      { operation: 'reverse', transaction_ids: [transaction.transaction_id] } as any, ctx)).data)
      .toMatchObject({ successful: 1, failed: 0 });

    expect(await unfinalizeInvoice(invoiceId)).toEqual({ success: true });
    await deleteInvoiceWithKnex(context.db, f.tenant, await targetInvoice(f, profile, currency, true), f.actor);

    const toVoid = await targetInvoice(f, profile, currency);
    expect(await voidInvoice(toVoid, 'Ordinary void')).toEqual({ success: true });

    const noteId = await targetInvoice(f, profile, currency, true);
    await f.db.table('invoices').where({ invoice_id: noteId }).update({ total_amount: -700, subtotal: -700 });
    await finalizeInvoiceWithKnex(noteId, context.db, f.tenant, null, { internalValidation: true });
    expect(await voidInvoice(noteId, 'Ordinary credit note void')).toEqual({ success: true });
    expect(await read(noteId)).toMatchObject({ status: 'cancelled' });
    expect(await available(f)).toBe(5000);
  });
});
