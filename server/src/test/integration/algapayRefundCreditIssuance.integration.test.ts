import { randomUUID } from 'node:crypto';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import '../../../test-utils/nextApiMock';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { createTenant } from '../../../test-utils/testDataFactory';
import { algapayAdjustmentTables, tenantDb } from '@alga-psa/db';
import { computeBalanceDue } from '@alga-psa/billing/lib/balanceDue';
import { getAvailableCredit } from '@alga-psa/billing/lib/creditBalance';
import { issueRefundCredit } from '@alga-psa/billing/services/algapay/issueRefundCredit';
import { manuallyExpireCredit, transferCredit, updateCreditExpiration } from '@alga-psa/billing/actions/creditActions';
import { expiredCreditsHandler } from '@alga-psa/jobs/handlers/expiredCreditsHandler';
import { expiringCreditsNotificationHandler } from '@alga-psa/jobs/handlers/expiringCreditsNotificationHandler';

const context = vi.hoisted(() => ({ db: null as unknown as Knex, tenant: '', actor: '' }));
const publishEvent = vi.hoisted(() => vi.fn());
vi.mock('@alga-psa/event-bus/publishers', async (importOriginal) => ({
  ...await importOriginal<object>(),
  publishEvent,
}));
vi.mock('@alga-psa/db', async (importOriginal) => ({
  ...await importOriginal<object>(),
  getConnection: async () => context.db,
  createTenantKnex: async () => ({ knex: context.db, tenant: context.tenant }),
}));
vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...await importOriginal<object>(),
  withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
    action({ user_id: context.actor, tenant: context.tenant, user_type: 'internal' }, { tenant: context.tenant }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...await importOriginal<object>(),
  hasPermission: async () => true,
}));

const date = '2026-01-01T12:00:00Z';
const currency = 'CAD';
const transactionRef = 'settled-transaction';
const allocationRef = 'settled-allocation';

async function fixture({ legacy = false } = {}) {
  const tenant = await createTenant(context.db, 'Refund credit issuance');
  const db = tenantDb(context.db, tenant);
  const [client] = await db.table('clients').insert({
    tenant, client_name: 'Refund credit client', billing_cycle: 'monthly', default_currency_code: currency,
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
    subtotal: 45000, tax: 5000, total_amount: 50000, currency_code: currency, status: 'paid',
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
    payload: { invoice_id: invoice.invoice_id, client_id: client.client_id, currency, billing_profile_id: profile },
  });
  await db.table('algapay_transaction_identities').insert({
    tenant, connection_id, ...delegation, transaction_id: transactionRef,
    transaction_kind: 'payment', amount_minor: 50000, currency_code: currency, applied_at: date,
  });
  const [allocation] = await db.table('algapay_allocation_identities').insert({
    tenant, connection_id, allocation_id: allocationRef,
    transaction_id: transactionRef, invoice_id: invoice.invoice_id, alga_payment_id: payment.payment_id,
    amount_minor: 50000, currency_code: currency, applied_at: date,
  }).returning('*');

  const ledger = algapayAdjustmentTables(context.db, tenant);
  const [adjustment] = await ledger.adjustments().insert({
    connection_id, source_invoice_id: invoice.invoice_id, source_payment_id: payment.payment_id,
    source_transaction_id: transactionRef, source_allocation_id: allocationRef,
    client_id: client.client_id, billing_profile_id: originalProfile.billing_profile_id, currency_code: currency,
    mode: 'credit', reason: 'Service correction', actor_user_id: actor, gross_minor: 15000,
    credit_minor: 15000, cash_minor: 0, discounted_base_minor: 13500, discount_minor: 0, tax_minor: 1500,
    quote_version: 'v1', submission_key: 'submission', payload_fingerprint: 'fixture',
  });
  const { adjustment_id, billing_profile_id } = adjustment;
  const [leg] = await ledger.legs().insert({
    adjustment_id, connection_id, billing_profile_id, kind: 'credit', reserved_minor: 15000,
  });
  const attemptIds = await ledger.attempts().insert([1, 2].map(attempt_number => ({
    adjustment_id, connection_id, leg_id: leg.leg_id, attempt_number,
  })));
  const [component] = await ledger.components().insert({
    adjustment_id, source_invoice_id: invoice.invoice_id, source_item_id: item.item_id, quantity: '0.3',
    gross_minor: 15000, discounted_base_minor: 13500, discount_minor: 0, tax_minor: 1500,
    tax_components: [{ code: 'sales-tax', amount_minor: 1500 }], accounting_dimensions: {},
  });
  await ledger.componentAllocations().insert({
    adjustment_id, component_id: component.component_id, leg_id: leg.leg_id,
    gross_minor: 15000, discounted_base_minor: 13500, discount_minor: 0, tax_minor: 1500,
    tax_components: [{ code: 'sales-tax', amount_minor: 1500 }], accounting_dimensions: {},
  });

  await context.db.transaction(async trx => {
    const tenantTx = tenantDb(trx, tenant);
    await tenantTx.table('client_billing_profiles').where(originalProfile).update({ is_default: false });
    await tenantTx.table('client_billing_profiles').where(newDefault).update({ is_default: true });
    await tenantTx.table('clients').where(client).update({ default_currency_code: 'USD' });
  });
  context.tenant = tenant;
  context.actor = actor;
  return {
    db, ledger, tenant, invoice, payment, allocation, client, actor, originalProfile, newDefault, addHistoricalProfile,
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
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
        database: await context.db.raw('select current_database() as name').then(result => result.rows[0].name),
        user: process.env.DB_USER_ADMIN || 'postgres', password: process.env.DB_PASSWORD_ADMIN,
      },
    });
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
    await tracking.clone().update({ expiration_date: expires });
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
