import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';
import { algapayAdjustmentTables, algapayTables, tenantDb } from '@alga-psa/db';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay, { type AlgaPayEmulatorCore } from '@alga-psa/emulator-algapay';
import { ALGAPAY_DEFAULT_AUTHORITY_MS, ALGAPAY_V1_FIXTURES, AlgaPayClient, type Payment } from '@alga-psa/shared/lib/algapay';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  convertAlgaPayAdjustmentLegAction, discoverAlgaPayCollectionsAdjustmentsAction, discoverAlgaPayInvoiceAdjustmentsAction, quoteAlgaPayAdjustmentAction, submitAlgaPayAdjustmentAction, readAlgaPayAdjustmentAction, releaseAlgaPayAdjustmentLegAction, retryAlgaPayAdjustmentLegAction,
} from '@alga-psa/billing/actions/algapayAdjustmentActions';
import { getAlgaPayInvoiceTimelineAction, getAlgaPayOperationsOverviewAction, refundAlgaPayPaymentAction } from '@alga-psa/billing/actions/algapayOperationsActions';
import { adjustmentQuoteInput } from '@alga-psa/billing/services/algapay/adjustmentActionInput';
import {
  ALGAPAY_ADJUSTMENTS_FLAG, authorizeAlgaPayAdjustmentOperation,
} from '@alga-psa/billing/services/algapay/adjustmentAuthorization';
import { quoteAlgaPayAdjustment } from '@alga-psa/billing/services/algapay/adjustmentQuote';
import { runAdjustmentCreditWorker } from '@alga-psa/billing/services/algapay/adjustmentCreditWorker';
import {
  createAlgaPayRefundCreateHandler, RefundCreateCommandPayloadSchema,
} from '@alga-psa/billing/services/algapay/refundHandlers';
import { getAlgaPayInvoiceTimeline, getAlgaPayOperationsOverview } from '@alga-psa/billing/services/algapay/operationsReadModel';
import { createKnexAlgaPaySyncStore } from '@alga-psa/billing/services/algapay/syncStore';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const context = vi.hoisted(() => ({
  user: null as IUserWithRoles | null,
  trx: null as Knex | null,
  base: vi.fn<(key: string) => Promise<boolean>>(),
  main: vi.fn<(key: string, context: { tenantId: string; userId: string }) => Promise<{ status: 'evaluated' | 'unavailable'; enabled: boolean }>>(),
  admission: vi.fn<(key: string) => Promise<{ status: 'evaluated' | 'unavailable'; enabled: boolean }>>(),
  connect: vi.fn(),
  dispatch: vi.fn(),
  publish: vi.fn(),
}));

const submissionActor = new AsyncLocalStorage<IUserWithRoles>();

vi.unmock('@alga-psa/auth');
vi.unmock('@alga-psa/auth/rbac');
vi.mock('../../../../packages/auth/src/lib/getCurrentUser', async original => ({
  ...await original<object>(),
  getCurrentUserWithRevocationCheck: async () => submissionActor.getStore() ?? context.user,
}));
vi.mock('@alga-psa/core/server', async original => ({
  ...await original<object>(),
  featureFlags: {
    isEnabled: context.base,
    evaluate: (flag: string, actor: { tenantId: string; userId: string }) =>
      flag === 'alga-pay' ? context.main(flag, actor) : context.admission(flag),
  },
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original<object>(),
  createTenantKnex: async () => {
    context.connect();
    return { knex: context.trx, tenant: (submissionActor.getStore() ?? context.user)?.tenant };
  },
}));
vi.mock('@alga-psa/ui/lib/i18n/serverOnly', () => ({
  getServerTranslation: async () => ({ t: (_key: string, options: { defaultValue: string }) => options.defaultValue }),
}));
vi.mock('@alga-psa/billing/services/algapay/outboundServerFactory', async original => ({
  ...await original<object>(),
  createServerAlgaPayOutboundSyncEngine: context.dispatch,
}));
vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: context.publish,
  publishWorkflowEvent: context.publish,
  publishStoredWorkflowEvent: context.publish,
}));

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const date = new Date('2026-12-20T12:00:00Z');
const postedAt = new Date('2026-12-21T09:00:00Z');
const key = 'msp/billing:payments.adjustments';
const sourceUnavailable = {
  actionError: 'This AlgaPay settlement is unavailable or needs review.',
  messageKey: `${key}.sourceUnavailable`,
};

async function settlement(trx: Knex.Transaction, tenant: string, amount = 50000, remote?: Payment) {
  const db = tenantDb(trx, tenant);
  const clientId = await createClient(trx, tenant, `Settlement client ${randomUUID()}`);
  const [{ billing_profile_id: profileId }] = await db.table('client_billing_profiles')
    .insert({ tenant, client_id: clientId, name: 'Original profile', is_default: true }).returning('billing_profile_id');
  const invoiceId = remote?.external_reference ?? randomUUID();
  const lineId = randomUUID();
  const connectionId = randomUUID();
  const mappingId = randomUUID();
  const delegationId = randomUUID();
  await db.table('invoices').insert({
    tenant, invoice_id: invoiceId, client_id: clientId, billing_profile_id: profileId,
    invoice_number: invoiceId, invoice_date: date, due_date: date, finalized_at: date, status: 'paid',
    total_amount: 50000, subtotal: 50000, tax: 0, currency_code: 'USD', invoice_type: 'standard',
    credit_applied: 0, tax_source: 'internal',
  });
  await db.table('invoice_charges').insert({
    tenant, invoice_id: invoiceId, item_id: lineId, description: 'Finalized service', quantity: 5,
    unit_price: 10000, net_amount: 50000, total_price: 50000, tax_amount: 0, is_taxable: false, tax_treatment: 'non_taxable',
  });
  await db.table('algapay_connections').insert({
    tenant, connection_id: connectionId, installation_ref: connectionId, tenant_ref: tenant, status: 'ready',
    grants: { granted: ['refunds:write', 'payment_requests:read', 'payment_requests:write'] },
    capabilities: { enabled: { refunds: true }, writer_generation: 1 },
  });
  await db.table('algapay_merchant_mappings').insert({
    tenant, mapping_id: mappingId, connection_id: connectionId, merchant_ref: mappingId, provider: 'algapay',
  });
  await db.table('algapay_invoice_delegations').insert({
    tenant, delegation_id: delegationId, connection_id: connectionId, mapping_id: mappingId, invoice_id: invoiceId,
    merchant_ref: mappingId, provider: 'algapay',
  });
  const route = { invoiceId, connectionId, delegationId };
  const payment = await settledPayment(trx, tenant, route, amount, remote);
  return { ...payment, clientId, profileId, lineId, tenant, delegationId };
}

async function settledPayment(
  conn: Knex, tenant: string, { invoiceId, connectionId, delegationId }: {
    invoiceId: string; connectionId: string; delegationId: string;
  }, amount: number, remote?: Payment,
) {
  const db = tenantDb(conn, tenant);
  const paymentId = randomUUID();
  // Use alphabetic fixture references so random UUID chunks cannot resemble an IBAN.
  const reference = () => randomUUID().replace(/\d/g, digit => 'ghijklmnop'[Number(digit)]);
  const allocationId = remote?.allocation_id ?? `allocation_${reference()}`;
  const transactionReference = remote?.transaction_id ?? `transaction_${reference()}`;
  const remotePaymentId = remote?.payment_id ?? `payment_${reference()}`;
  await db.table('invoice_payments').insert({
    tenant, invoice_id: invoiceId, payment_id: paymentId, status: 'completed', payment_method: 'algapay', amount, payment_date: date,
    metadata: {
      algapay_connection_id: connectionId, algapay_delegation_id: delegationId,
      algapay_payment_id: remotePaymentId, algapay_transaction_id: transactionReference, algapay_allocation_id: allocationId,
    },
  });
  await db.table('algapay_transaction_identities').insert({
    tenant, connection_id: connectionId, delegation_id: delegationId, transaction_id: transactionReference,
    transaction_kind: 'payment', amount_minor: amount, currency_code: 'USD', applied_at: postedAt,
    metadata: { status: 'succeeded', method: 'card', payment_id: remotePaymentId, alga_payment_id: paymentId },
  });
  await db.table('algapay_allocation_identities').insert({
    tenant, connection_id: connectionId, invoice_id: invoiceId, allocation_id: allocationId, transaction_id: transactionReference,
    alga_payment_id: paymentId, amount_minor: amount, currency_code: 'USD', applied_at: postedAt,
  });
  return { source: { invoiceId, paymentId, allocationId, connectionId }, transactionReference, remotePaymentId };
}

type Settlement = Awaited<ReturnType<typeof settlement>>;
type Mode = 'refund' | 'repayment' | 'credit' | 'split';

function quoteInput(fixture: Settlement, mode: Mode = 'refund') {
  const { source, lineId } = fixture;
  const cash = mode === 'credit' ? 0 : mode === 'split' ? 10000 : 15000;
  const input = { source, reason: 'Correct a duplicate charge', gross: 15000, cash, futureCredit: 15000 - cash };
  return mode === 'repayment' ? { ...input, mode } : {
    ...input, mode, selection: { kind: 'lines' as const, lines: [{ lineId, kind: 'gross' as const, gross: 15000 }] },
  };
}

function discover(fixture: Settlement) {
  const { source: { invoiceId }, transactionReference } = fixture;
  return [discoverAlgaPayInvoiceAdjustmentsAction({ invoiceId }),
    discoverAlgaPayCollectionsAdjustmentsAction({ invoiceId, transactionReference })];
}

const requestAll = (fixture: Settlement) => Promise.all([...discover(fixture), quoteAlgaPayAdjustmentAction(quoteInput(fixture))]);

async function staff(trx: Knex, tenant: string, refund: boolean, credit: boolean, userType: 'internal' | 'client' = 'internal') {
  const scoped = tenantDb(trx, tenant);
  const userId = await createUser(trx, tenant, { user_type: userType });
  const roleId = randomUUID();
  const portal = { msp: userType === 'internal', client: userType === 'client' };
  await scoped.table('roles').insert({ tenant, role_id: roleId, role_name: roleId, ...portal });
  await scoped.table('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
  const rights = [...(refund ? [['algapay', 'refund']] : []), ...(credit ? [['credit', 'create']] : [])];
  for (const [resource, action] of rights) {
    const existing = await scoped.table('permissions').where({ resource, action, ...portal }).first('permission_id');
    const permission = existing ?? (await scoped.table('permissions').insert({
      tenant, permission_id: randomUUID(), resource, action, ...portal,
    }).returning('permission_id'))[0];
    await scoped.table('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
  }
  const roles = await scoped.table('roles').where({ role_id: roleId });
  const user: IUserWithRoles = { ...(await scoped.table('users').where({ user_id: userId }).first()), roles };
  return { user, roleId };
}

describeDb('AlgaPay adjustment staff action access (T003)', () => {
  let db: Knex;
  let trx: Knex.Transaction;
  let fixture: Settlement;
  let tenant: string;
  let roleId: string;

  async function grant(refund: boolean, credit: boolean, userType: 'internal' | 'client' = 'internal') {
    const granted = await staff(trx, tenant, refund, credit, userType);
    roleId = granted.roleId;
    return context.user = granted.user;
  }

  async function restrictTo(clientId: string, userId: string) {
    const bundle = await createAuthorizationBundle(trx, { tenant, name: 'Scoped adjustments', actorUserId: userId });
    await upsertBundleRule(trx, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'client', action: 'read',
      templateKey: 'selected_clients', config: { selectedClientIds: [clientId] }, actorUserId: userId,
    });
    await publishBundleRevision(trx, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: userId });
    await createBundleAssignment(trx, {
      tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: userId, actorUserId: userId,
    });
  }

  beforeAll(async () => { db = await createTestDbConnection({ runSeeds: false, recreate: false }); });
  beforeEach(async () => {
    trx = await db.transaction();
    context.trx = trx;
    tenant = await createTenant(trx, 'Adjustment access');
    fixture = await settlement(trx, tenant);
    context.user = null;
    context.connect.mockClear();
    context.dispatch.mockClear();
    context.publish.mockClear();
    context.base.mockReset().mockImplementation(async flag => flag === 'alga-pay');
    context.main.mockReset().mockImplementation(async flag => ({ status: 'evaluated', enabled: await context.base(flag) }));
    context.admission.mockReset().mockImplementation(async flag => ({ status: 'evaluated', enabled: flag === ALGAPAY_ADJUSTMENTS_FLAG }));
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', 'false');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await trx?.rollback();
  });
  afterAll(async () => { await db?.destroy(); });

  it.each([
    ['both disabled', false, { status: 'evaluated', enabled: false }],
    ['only workflow enabled', false, { status: 'evaluated', enabled: true }],
    ['only AlgaPay enabled', true, { status: 'evaluated', enabled: false }],
    ['workflow absent', true, { status: 'unavailable', enabled: false }],
    ['workflow unavailable with an enabled fallback', true, { status: 'unavailable', enabled: true }],
  ] as const)('refuses every action with %s before reading a settlement', async (_name, base, outcome) => {
    await grant(true, true);
    context.base.mockResolvedValue(base);
    context.admission.mockResolvedValue(outcome);
    for (const result of await requestAll(fixture)) {
      expect(result).toEqual({ actionError: expect.any(String), messageKey: `${key}.disabled` });
    }
    expect(context.connect).not.toHaveBeenCalled();
  });

  it('refuses a failed evaluation and the global flag bypass', async () => {
    await grant(true, true);
    context.admission.mockRejectedValue(new Error('provider diagnostic'));
    for (const result of await requestAll(fixture)) {
      expect(result).toEqual({ actionError: expect.not.stringContaining('provider diagnostic'), messageKey: `${key}.disabled` });
    }
    context.admission.mockClear();
    for (const env of ['DISABLE_FEATURE_FLAGS', 'NEXT_PUBLIC_DISABLE_FEATURE_FLAGS'] as const) {
      vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', undefined);
      vi.stubEnv(env, 'true');
      for (const result of await requestAll(fixture)) expect(result).toHaveProperty('messageKey', `${key}.disabled`);
    }
    expect(context.admission).not.toHaveBeenCalled();
    expect(context.connect).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests and portal users with the relevant rights', async () => {
    const results = await Promise.allSettled([...discover(fixture), quoteAlgaPayAdjustmentAction(quoteInput(fixture))]);
    for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AuthenticationError' } });

    expect(await readAlgaPayAdjustmentAction({ invoiceId: fixture.source.invoiceId, submissionKey: randomUUID() }))
      .toEqual({ kind: 'rejected', code: 'permission_denied' });
    expect(await getAlgaPayInvoiceTimelineAction(fixture.source.invoiceId)).toHaveProperty('permissionError');
    expect(await getAlgaPayOperationsOverviewAction()).toHaveProperty('permissionError');

    const user = await grant(true, true, 'client');
    expect(await hasPermission(user, 'algapay', 'refund', trx)).toBe(true);
    expect(await hasPermission(user, 'credit', 'create', trx)).toBe(true);
    for (const result of await requestAll(fixture)) {
      expect(result).toEqual({ permissionError: expect.any(String), messageKey: `${key}.permissionDenied` });
    }
    expect(context.connect).not.toHaveBeenCalled();
  });

  it.each([
    [false, false, []],
    [true, false, ['refund', 'repayment']],
    [false, true, ['credit']],
    [true, true, ['refund', 'repayment', 'credit', 'split']],
  ] as const)('enforces refund=%s and credit=%s for both discovery surfaces and direct quotes', async (refund, credit, modes) => {
    await grant(refund, credit);
    const denial = { permissionError: expect.any(String), messageKey: `${key}.permissionDenied` };
    for (const result of await Promise.all(discover(fixture))) {
      if (modes.length) {
        expect(result).toMatchObject({ kind: 'settlements', settlements: [{
          source: fixture.source, method: 'card', maskedMethodLabel: null, settledAt: date.toISOString(),
          choices: modes.map(mode => ({ mode, maximumGross: 50000, unavailableMessageKey: null })),
        }] });
        expect(JSON.stringify(result)).not.toContain(fixture.remotePaymentId);
      } else {
        expect(result).toEqual(denial);
      }
    }
    for (const mode of ['refund', 'credit', 'split', 'repayment'] as const) {
      const result = await quoteAlgaPayAdjustmentAction(quoteInput(fixture, mode));
      if ((modes as readonly Mode[]).includes(mode)) {
        expect(result).toMatchObject({
          kind: 'quoted', quote: { mode },
          choices: modes.map(choice => ({ mode: choice, maximumGross: 50000, unavailableMessageKey: null })),
        });
      } else {
        expect(result).toEqual(denial);
      }
    }
  });

  it('rechecks the live role after a successful discovery', async () => {
    await grant(true, false);
    expect(await Promise.all(discover(fixture))).toMatchObject([{ kind: 'settlements' }, { kind: 'settlements' }]);
    await tenantDb(trx, tenant).table('role_permissions').where({ role_id: roleId }).delete();
    expect(await quoteAlgaPayAdjustmentAction(quoteInput(fixture))).toHaveProperty('messageKey', `${key}.permissionDenied`);
  });

  it('returns the same error for missing, foreign, client-restricted, mismatched and ambiguous sources', async () => {
    const user = await grant(true, true);
    const sibling = await settlement(trx, tenant);
    const foreign = await settlement(trx, await createTenant(trx, 'Foreign tenant'));
    for (const target of [foreign, { ...fixture, source: { ...fixture.source, invoiceId: randomUUID() } }]) {
      expect(await requestAll(target)).toEqual([sourceUnavailable, sourceUnavailable, sourceUnavailable]);
    }
    for (const field of ['invoiceId', 'paymentId', 'allocationId', 'connectionId'] as const) {
      const input = quoteInput(fixture);
      input.source = { ...fixture.source, [field]: sibling.source[field] };
      expect(await quoteAlgaPayAdjustmentAction(input)).toEqual(sourceUnavailable);
    }
    expect(await discoverAlgaPayCollectionsAdjustmentsAction({
      invoiceId: fixture.source.invoiceId, transactionReference: sibling.transactionReference,
    })).toEqual(sourceUnavailable);

    await restrictTo(fixture.clientId, user.user_id);
    expect(await requestAll(sibling)).toEqual([sourceUnavailable, sourceUnavailable, sourceUnavailable]);
    expect(await Promise.all(discover(fixture))).toMatchObject([{ kind: 'settlements' }, { kind: 'settlements' }]);
    // Conflicting persisted evidence must fail as safely as an inaccessible client.
    await tenantDb(trx, tenant).table('invoice_payments').where({ payment_id: fixture.source.paymentId }).update({ metadata: {} });
    expect(await requestAll(fixture)).toEqual([sourceUnavailable, sourceUnavailable, sourceUnavailable]);
  });

  it('validates reasons, money, shape and payment details without echoing rejected input', async () => {
    await grant(true, true);
    const input = quoteInput(fixture);
    const pan = '4111-1111-1111-1111';
    const invalidInputs: unknown[] = [
      { ...input, reason: undefined }, { ...input, reason: '  \n\t' }, { ...input, reason: '\u200B' },
      { ...input, reason: pan }, { ...input, staffNotes: 'CVV 123' }, { ...input, clientSafeText: pan },
      { ...input, source: { ...input.source, allocationId: pan } }, { ...input, cardNumber: pan },
      { ...input, source: { ...input.source, paymentId: 'bad-id' } },
      { ...input, mode: 'convert', actorUserId: randomUUID() }, { ...input, gross: 1.5 },
      { ...input, futureCredit: 1000 }, { ...input, mode: 'repayment' },
    ];
    for (const value of invalidInputs) {
      expect(await quoteAlgaPayAdjustmentAction(value as typeof input)).toEqual({
        actionError: expect.not.stringContaining(pan), messageKey: `${key}.invalidInput`,
      });
    }
    expect(await discoverAlgaPayCollectionsAdjustmentsAction({
      invoiceId: fixture.source.invoiceId, transactionReference: pan,
    })).toHaveProperty('messageKey', `${key}.invalidInput`);
    expect(context.connect).not.toHaveBeenCalled();
  });

  it('rejects payment details in every text field with the same safe error', async () => {
    await grant(true, true);
    const input = quoteInput(fixture);
    for (const field of ['reason', 'staffNotes', 'clientSafeText'] as const) {
      for (const details of [
        '4111  1111  1111  1111',
        '4111\u00a01111\u20131111\t1111',
        'GB82WEST12345698765432',
        'GB82 WEST 1234 5698 7654 32',
        '{"routing_number": "021000021"}',
      ]) {
        const result = await quoteAlgaPayAdjustmentAction({ ...input, [field]: `Payment details: ${details}` });
        expect(result).toEqual({
          actionError: 'Check the adjustment details and provide a valid reason when requesting a quote.',
          messageKey: `${key}.invalidInput`,
        });
      }
    }
    expect(context.connect).not.toHaveBeenCalled();
  });

  it('discloses the verified payment occurrence even when posting was delayed', async () => {
    await grant(true, false);
    for (const result of await Promise.all(discover(fixture))) {
      expect(result).toMatchObject({ settlements: [{ settledAt: date.toISOString() }] });
      expect(JSON.stringify(result)).not.toContain(postedAt.toISOString());
    }
  });

  it('maps identical settlements to the payment references in both staff source records', async () => {
    await grant(true, true);
    const first = await settledPayment(trx, tenant, { ...fixture.source, delegationId: fixture.delegationId }, 12500);
    const second = await settledPayment(trx, tenant, { ...fixture.source, delegationId: fixture.delegationId }, 12500);
    await tenantDb(trx, tenant).table('invoice_payments').where({ payment_id: fixture.source.paymentId }).update({ amount: 25000 });
    await algapayTables(trx, tenant).transactionIdentities().where({ transaction_id: fixture.transactionReference }).update({ amount_minor: 25000 });
    await algapayTables(trx, tenant).allocationIdentities().where({ allocation_id: fixture.source.allocationId }).update({ amount_minor: 25000 });

    const { invoiceId } = fixture.source;
    const [invoice, timeline, overview] = await Promise.all([
      discoverAlgaPayInvoiceAdjustmentsAction({ invoiceId }),
      getAlgaPayInvoiceTimeline(trx, tenant, invoiceId),
      getAlgaPayOperationsOverview(trx, tenant),
    ]);
    if (!('kind' in invoice) || invoice.kind !== 'settlements') throw new Error('Expected production discovery');
    const references = [];
    for (const payment of [first, second]) {
      const item = invoice.settlements.find(item => item.source.allocationId === payment.source.allocationId);
      expect(item).toMatchObject({
        source: { ...payment.source, allocated: 12500 }, method: 'card', maskedMethodLabel: null, settledAt: date.toISOString(),
      });
      const reference = item?.paymentDisplayReference;
      expect(reference).toMatch(/^[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}$/);
      references.push(reference);
      expect(timeline?.timeline.find(event => event.kind === 'payment_settled' && event.reference === payment.remotePaymentId))
        .toMatchObject({ paymentDisplayReference: reference });
      expect(timeline?.refundablePayments.find(row => row.paymentId === payment.remotePaymentId))
        .toMatchObject({ paymentDisplayReference: reference, transactionId: payment.transactionReference });
      expect(overview.collections.find(row => row.transactionReference === payment.transactionReference))
        .toMatchObject({ paymentDisplayReference: reference });
      expect(await discoverAlgaPayCollectionsAdjustmentsAction({ invoiceId, transactionReference: payment.transactionReference }))
        .toMatchObject({ settlements: [item] });
    }
    expect(new Set(references).size).toBe(2);
  });

  it.each([[0, 'noCapacity'], [1, 'splitMinimum']] as const)(
    'reports split eligibility with %i minor units remaining on both staff surfaces',
    async (remaining, reason) => {
      await grant(true, true);
      const commandId = randomUUID();
      await tenantDb(trx, tenant).table('algapay_command_outbox').insert({
        tenant, command_id: commandId, connection_id: fixture.source.connectionId, delegation_id: fixture.delegationId,
        operation: 'refund.create', idempotency_key: commandId, status: 'pending',
        payload: { invoice_id: fixture.source.invoiceId, original_transaction_id: fixture.transactionReference,
          payment_id: fixture.remotePaymentId, amount: 50000 - remaining, currency: 'USD' },
      });
      for (const result of await Promise.all(discover(fixture))) {
        expect(result).toMatchObject({ kind: 'settlements', settlements: [{ choices: expect.arrayContaining([
          { mode: 'split', maximumGross: remaining, unavailableMessageKey: `${key}.${reason}`, capacity: expect.any(Object) },
          { mode: 'credit', maximumGross: remaining, unavailableMessageKey: remaining ? null : `${key}.noCapacity`,
            capacity: expect.any(Object) },
        ]) }] });
      }
    },
  );

  it('preserves the S3 quote and keeps the three text fields separate and out of the response', async () => {
    await grant(true, true);
    const input = quoteInput(fixture, 'split');
    if (input.mode === 'repayment') throw new Error('Expected a split');
    const staffNotes = 'Discussed internally';
    const clientSafeText = 'We corrected your charge';
    expect(adjustmentQuoteInput.parse({ ...input, staffNotes })).not.toHaveProperty('clientSafeText');
    expect(adjustmentQuoteInput.parse({ ...input, staffNotes, clientSafeText })).toMatchObject({
      reason: input.reason, staffNotes, clientSafeText,
    });
    // Include a real prior pending legacy command in the S3 calculation.
    const commandId = randomUUID();
    await tenantDb(trx, tenant).table('algapay_command_outbox').insert({
      tenant, command_id: commandId, connection_id: fixture.source.connectionId, delegation_id: fixture.delegationId,
      operation: 'refund.create', idempotency_key: commandId, status: 'pending',
      payload: { invoice_id: fixture.source.invoiceId, original_transaction_id: fixture.transactionReference,
        payment_id: fixture.remotePaymentId, amount: 5000, currency: 'USD' },
    });
    const s3 = await quoteAlgaPayAdjustment(trx, tenant, fixture.source, {
      mode: 'split', gross: input.gross, cash: input.cash, futureCredit: input.futureCredit,
      selection: input.selection, currency: 'USD', fractionDigits: 2,
    });
    expect(s3.kind).toBe('quoted');
    if (s3.kind !== 'quoted') throw new Error('Expected S3 quote');
    const result = await quoteAlgaPayAdjustmentAction({ ...input, staffNotes, clientSafeText });
    expect(result).toMatchObject({ kind: 'quoted', quote: {
      version: s3.quote.version, policy: s3.quote.policy, capacity: s3.quote.capacity,
      current: s3.quote.current, projected: s3.quote.projected, amounts: s3.quote.amounts,
    } });
    for (const discovery of await Promise.all(discover(fixture))) {
      expect(discovery).toMatchObject({ kind: 'settlements' });
      if (!('kind' in discovery) || discovery.kind !== 'settlements') throw new Error('Expected settlement discovery');
      const [{ choices, lineLimits }] = discovery.settlements;
      expect(choices).toHaveLength(4);
      expect(choices.every(choice => choice.maximumGross === 45000)).toBe(true);
      expect(result).toMatchObject({ choices, quote: {
        lineLimits: lineLimits.map(({ lineId, gross, quantity }) => ({ lineId, gross, quantity })),
        projectedLineLimits: [{ gross: 35000 }],
      } });
    }
    expect(s3.quote.capacity.allocation).toMatchObject({ pending: 5000, remaining: 45000 });
    expect(s3.quote.projected).toMatchObject({ netPaid: 40000, amountDue: 0, availableFutureCredit: 5000 });
    for (const privateValue of [input.reason, staffNotes, clientSafeText, fixture.remotePaymentId, fixture.transactionReference]) {
      expect(JSON.stringify(result)).not.toContain(privateValue);
    }
  });

  it('explains zero remaining headroom and reports unresolved custom mappings safely', async () => {
    await grant(true, true);
    const input = quoteInput(fixture, 'refund');
    expect(await quoteAlgaPayAdjustmentAction({ ...input, mode: 'refund', selection: { kind: 'custom' } })).toMatchObject({
      messageKey: `${key}.mappingRequired`,
      resolutionIssues: expect.arrayContaining([{ code: 'missing_adjustment_item' }]),
    });
    const commandId = randomUUID();
    await tenantDb(trx, tenant).table('algapay_command_outbox').insert({
      tenant, command_id: commandId, connection_id: fixture.source.connectionId, delegation_id: fixture.delegationId,
      operation: 'refund.create', idempotency_key: commandId, status: 'pending',
      payload: { invoice_id: fixture.source.invoiceId, original_transaction_id: fixture.transactionReference,
        payment_id: fixture.remotePaymentId, amount: 50000, currency: 'USD' },
    });
    for (const result of await Promise.all(discover(fixture))) {
      expect(result).toMatchObject({ settlements: [{ choices: Array(4).fill({
        maximumGross: 0, unavailableMessageKey: `${key}.noCapacity`,
      }) }] });
    }
    expect(await quoteAlgaPayAdjustmentAction(input)).toHaveProperty('messageKey', `${key}.capacityExceeded`);
  });

  it('quotes a custom amount using only the approved invoice mapping and original tax', async () => {
    await grant(true, false);
    const scoped = tenantDb(trx, tenant);
    const invoice = { invoice_id: fixture.source.invoiceId };
    const adjustmentItemId = randomUUID();
    const serviceTypeId = randomUUID();
    await scoped.table('service_types').insert({ tenant, id: serviceTypeId, name: 'Adjustments', is_active: true, order_number: 1 });
    await scoped.table('service_catalog').insert({
      tenant, service_id: adjustmentItemId, service_name: 'Approved adjustment', billing_method: 'fixed',
      custom_service_type_id: serviceTypeId,
      default_rate: 0, unit_of_measure: 'Each', item_kind: 'product', is_active: true,
    });
    await scoped.table('invoices').where(invoice).update({ subtotal: 40000, tax: 10000 });
    const [{ tax_rate: rate }] = await scoped.table('invoice_charges').where({ item_id: fixture.lineId }).update({
      net_amount: 40000, tax_amount: 10000, is_taxable: true, tax_treatment: 'taxable', tax_rate: 25,
      tax_region: 'TEST',
    }).returning('tax_rate');

    const input = { ...quoteInput(fixture), mode: 'refund' as const, selection: { kind: 'custom' as const } };
    const mapping = {
      adjustmentItemId,
      lines: [{ lineId: fixture.lineId, revenueAccountId: 'approved-revenue', taxTreatment: 'original',
        taxes: [{ taxId: `internal:TEST:${rate}`, taxCode: 'approved-tax' }] }],
    };
    await scoped.table('invoices').where(invoice).update({
      algapay_preferences: { adjustment_quote_mapping: mapping },
    });
    const result = await quoteAlgaPayAdjustmentAction(input);
    expect(result).toMatchObject({ kind: 'quoted', quote: {
      version: expect.stringMatching(/^v1:/),
      amounts: { gross: 15000 },
      lines: [{ lineId: fixture.lineId, gross: 15000, revenue: 12000, taxes: [{ amount: 3000 }] }],
    } });
    expect(JSON.stringify(result)).not.toMatch(/approved-revenue|approved-tax/);

    const forged = { ...input, selection: { kind: 'custom' as const, mapping } };
    expect(await quoteAlgaPayAdjustmentAction(forged)).toHaveProperty('messageKey', `${key}.invalidInput`);

    await scoped.table('invoices').where(invoice).update({
      algapay_preferences: { adjustment_quote_mapping: { ...mapping, lines: [{ ...mapping.lines[0], taxes: [] }] } },
    });
    expect(await quoteAlgaPayAdjustmentAction(input)).toMatchObject({
      messageKey: `${key}.mappingRequired`,
      resolutionIssues: [expect.objectContaining({ code: 'unresolved_tax_treatment' })],
    });
    await scoped.table('invoices').where(invoice).update({ algapay_preferences: { adjustment_quote_mapping: mapping } });
    await scoped.table('service_catalog').where({ service_id: adjustmentItemId }).update({ is_active: false });
    expect(await quoteAlgaPayAdjustmentAction(input)).toMatchObject({
      messageKey: `${key}.mappingRequired`,
      resolutionIssues: expect.arrayContaining([{ code: 'missing_adjustment_item' }]),
    });
  });

  it('keeps accepted recovery scoped to its persisted leg and original client without opening admission', async () => {
    const refundUser = await grant(true, false);
    const creditUser = await grant(false, true);
    const bothUser = await grant(true, true);
    context.admission.mockResolvedValue({ status: 'evaluated', enabled: false });
    const ledger = algapayAdjustmentTables(trx, tenant);
    const adjustmentId = randomUUID();
    const cashLeg = randomUUID();
    const creditLeg = randomUUID();
    const source = fixture.source;
    await ledger.adjustments().insert({
      adjustment_id: adjustmentId, connection_id: source.connectionId, source_invoice_id: source.invoiceId,
      source_payment_id: source.paymentId, source_transaction_id: fixture.transactionReference,
      source_allocation_id: source.allocationId, client_id: fixture.clientId, billing_profile_id: fixture.profileId,
      currency_code: 'USD', mode: 'split', reason: 'fixture', actor_user_id: bothUser.user_id,
      gross_minor: 15000, cash_minor: 10000, credit_minor: 5000, discounted_base_minor: 15000, discount_minor: 0,
      tax_minor: 0, quote_version: 'v1', submission_key: adjustmentId, payload_fingerprint: 'fixture',
    });
    await ledger.legs().insert([
      { adjustment_id: adjustmentId, leg_id: cashLeg, connection_id: source.connectionId,
        billing_profile_id: fixture.profileId, kind: 'cash', state: 'failed', reserved_minor: 10000 },
      { adjustment_id: adjustmentId, leg_id: creditLeg, connection_id: source.connectionId,
        billing_profile_id: fixture.profileId, kind: 'credit', state: 'failed', reserved_minor: 5000 },
    ]);

    const can = (user: IUserWithRoles, kind: 'retry' | 'convert', legId = cashLeg, id = adjustmentId) =>
      authorizeAlgaPayAdjustmentOperation(trx, user, tenant, { kind, adjustmentId: id, legId });
    expect(await can(refundUser, 'retry')).toBe(true);
    expect(await can(creditUser, 'retry')).toBe(false);
    expect(await can(creditUser, 'retry', creditLeg)).toBe(true);
    expect(await can(refundUser, 'retry', creditLeg)).toBe(false);
    expect(await can(refundUser, 'convert')).toBe(false);
    expect(await can(creditUser, 'convert')).toBe(false);
    expect(await can(bothUser, 'convert')).toBe(true);
    expect(await can(bothUser, 'convert', creditLeg)).toBe(false);
    expect(await can(bothUser, 'retry', cashLeg, randomUUID())).toBe(false);
    expect(await can(bothUser, 'retry', randomUUID())).toBe(false);
    expect(context.admission).not.toHaveBeenCalled();

    const other = await settlement(trx, tenant);
    await restrictTo(other.clientId, bothUser.user_id);
    expect(await can(bothUser, 'retry')).toBe(false);
    expect(await can(bothUser, 'convert')).toBe(false);
    const forged = { kind: 'retry' as const, adjustmentId, legId: cashLeg, clientId: other.clientId, source: other.source };
    expect(await authorizeAlgaPayAdjustmentOperation(trx, bothUser, tenant, forged)).toBe(false);
  });

  it('leaves legacy staff reads independent and performs no financial writes or dispatch', async () => {
    await grant(true, true);
    context.admission.mockResolvedValue({ status: 'evaluated', enabled: false });
    const timeline = await getAlgaPayInvoiceTimelineAction(fixture.source.invoiceId);
    expect(timeline).toHaveProperty('timeline');
    expect(context.admission).not.toHaveBeenCalled();

    const writes: string[] = [];
    trx.on('query', ({ sql }) => { if (/^\s*(?:insert|delete|update|truncate)\b/i.test(sql)) writes.push(sql); });
    expect(await requestAll(fixture)).toMatchObject(Array(3).fill({ messageKey: `${key}.disabled` }));
    context.admission.mockResolvedValue({ status: 'evaluated', enabled: true });
    expect(await requestAll(fixture)).toMatchObject([{ kind: 'settlements' }, { kind: 'settlements' }, { kind: 'quoted' }]);
    expect(writes).toEqual([]);
    await tenantDb(trx, tenant).table('role_permissions').where({ role_id: roleId }).delete();
    writes.length = 0;
    expect(await requestAll(fixture)).toMatchObject(Array(3).fill({ messageKey: `${key}.permissionDenied` }));
    expect(writes).toEqual([]);
    expect(context.dispatch).not.toHaveBeenCalled();
    expect(context.publish).not.toHaveBeenCalled();
    const scoped = tenantDb(trx, tenant);
    expect(await scoped.table('invoice_payments').select('amount')).toEqual([{ amount: '50000' }]);
    for (const table of ['algapay_adjustments', 'algapay_command_outbox', 'transactions', 'credit_tracking']) {
      expect(await scoped.table(table).select('*')).toEqual([]);
    }
  });
});

describeDb('AlgaPay adjustment submission (T004, T008, T009)', () => {
  let db: Knex;
  let fixture: Settlement;
  let user: IUserWithRoles;

  beforeAll(async () => { db = await createTestDbConnection({ runSeeds: false, recreate: false }); });
  afterAll(async () => { await db?.destroy(); });

  beforeEach(async () => {
    const seeded = await db.transaction(async trx => {
      const tenant = await createTenant(trx, 'Adjustment submission');
      return {
        fixture: await settlement(trx, tenant),
        user: (await staff(trx, tenant, true, true)).user,
      };
    });
    ({ fixture, user } = seeded);
    context.trx = db;
    context.user = user;
    context.dispatch.mockClear();
    context.publish.mockClear();
    context.base.mockReset().mockImplementation(async flag => flag === 'alga-pay');
    context.main.mockReset().mockImplementation(async flag => ({ status: 'evaluated', enabled: await context.base(flag) }));
    context.admission.mockReset().mockImplementation(async flag => ({ status: 'evaluated', enabled: flag === ALGAPAY_ADJUSTMENTS_FLAG }));
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', 'false');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function request(
    input: ReturnType<typeof quoteInput> = quoteInput(fixture, 'split'),
    submissionKey = randomUUID(),
  ) {
    const preview = await quoteAlgaPayAdjustmentAction(input);
    expect(preview).toMatchObject({ kind: 'quoted' });
    if (!('kind' in preview) || preview.kind !== 'quoted') throw new Error('Expected an eligible quote');
    return { ...input, submissionKey, expectedQuoteRevision: preview.quote.version };
  }

  async function rows(tenant = fixture.tenant, conn = db) {
    const ledger = algapayAdjustmentTables(conn, tenant);
    return {
      adjustments: await ledger.adjustments().findMany({}),
      components: await ledger.components().findMany({}),
      allocations: await ledger.componentAllocations().findMany({}),
      legs: await ledger.legs().findMany({}),
      attempts: await ledger.attempts().findMany({}),
      effects: await ledger.effects().findMany({}),
      creditOrigins: await ledger.creditOrigins().findMany({}),
      commands: await algapayTables(conn, tenant).commandOutbox().orderBy('command_id'),
    };
  }

  async function outsideLedger() {
    const scoped = tenantDb(db, fixture.tenant);
    const tables = ['invoices', 'invoice_payments', 'transactions', 'credit_tracking',
      'credit_allocations', 'accounting_sync_operations', 'internal_notifications', 'notification_logs'];
    return Promise.all(tables.map(table => scoped.table(table).select('*')));
  }

  function expectInert() {
    expect(context.dispatch).not.toHaveBeenCalled();
    expect(context.publish).not.toHaveBeenCalled();
  }

  /** Hold the contested row until all contenders are waiting on independent PostgreSQL backends. */
  async function behindInvoiceLock<T>(operations: (() => Promise<T>)[], beforeRelease?: (trx: Knex.Transaction) => Promise<void>) {
    const blocker = await db.transaction();
    const pending: Promise<T>[] = [];
    try {
      await tenantDb(blocker, fixture.tenant).table('invoices').where({ invoice_id: fixture.source.invoiceId }).forUpdate().first();
      const { rows: [{ pid }] } = await blocker.raw('select pg_backend_pid() as pid');
      pending.push(...operations.map(operation => operation()));
      await vi.waitFor(async () => {
        const result = await db.raw(`
          WITH RECURSIVE waiting(pid) AS (
            SELECT ?::integer
            UNION
            SELECT activity.pid FROM pg_stat_activity activity, waiting
              WHERE activity.datname = current_database() AND waiting.pid = ANY(pg_blocking_pids(activity.pid))
          )
          SELECT count(*)::int - 1 AS contenders FROM waiting
        `, [pid]);
        expect(result.rows[0].contenders).toBe(operations.length);
      }, { timeout: 5000, interval: 25 });
      await beforeRelease?.(blocker);
      await blocker.commit();
    } finally {
      if (!blocker.isCompleted()) await blocker.rollback();
      await Promise.allSettled(pending);
    }
    return Promise.all(pending);
  }

  function legacyInput(amountMinor: number) {
    return { invoiceId: fixture.source.invoiceId, paymentId: fixture.remotePaymentId, amountMinor, reason: 'Return payment' };
  }

  function refundCommands() {
    return tenantDb(db, fixture.tenant).table('algapay_command_outbox').where({ operation: 'refund.create' });
  }

  const refundErrors = 'msp/billing:payments.errors';

  it('T007 refuses flag-off and ambiguous requests and enforces the reservation with adjustment discovery disabled', async () => {
    const original = await request();
    expect(await submitAlgaPayAdjustmentAction(original)).toMatchObject({ kind: 'reserved' });
    const before = await outsideLedger();
    const reservedCommands = await refundCommands();
    expect(reservedCommands).toHaveLength(1);
    context.base.mockResolvedValue(false);
    expect(await refundAlgaPayPaymentAction(legacyInput(35000))).toHaveProperty('messageKey', `${refundErrors}.notEnabled`);
    context.base.mockImplementation(async flag => flag === 'alga-pay');
    context.admission.mockResolvedValue({ status: 'evaluated', enabled: false });

    const ambiguous = { ...legacyInput(1000), mode: 'refund' };
    expect(await refundAlgaPayPaymentAction(ambiguous)).toHaveProperty('messageKey', `${refundErrors}.refundRefreshRequired`);
    expect(await refundAlgaPayPaymentAction({ ...legacyInput(1000), paymentId: 'stale-payment' }))
      .toHaveProperty('messageKey', `${refundErrors}.refundRefreshRequired`);
    expect(await refundAlgaPayPaymentAction({ ...legacyInput(1000), transactionId: 'stale-transaction' }))
      .toHaveProperty('messageKey', `${refundErrors}.refundRefreshRequired`);
    expect(await refundAlgaPayPaymentAction(legacyInput(35001))).toHaveProperty('messageKey', `${refundErrors}.refundExceedsRemaining`);
    expect(await outsideLedger()).toEqual(before);
    expect(await refundCommands()).toEqual(reservedCommands);
    expectInert();

    const accepted = await refundAlgaPayPaymentAction({ ...legacyInput(35000), transactionId: fixture.transactionReference });
    expect(accepted).toMatchObject({ amountMinor: 35000, remainingRefundableMinor: 0 });
    if (!('commandId' in accepted)) throw new Error('Expected a durable legacy refund');
    expect(await tenantDb(db, fixture.tenant).table('audit_logs').where({
      table_name: 'algapay_command_outbox', record_id: accepted.commandId,
    })).toMatchObject([{ details: { intent: 'legacy_refund' } }]);
    expect(await refundAlgaPayPaymentAction(legacyInput(35000))).toHaveProperty('messageKey', `${refundErrors}.refundExceedsRemaining`);
    const commands = await refundCommands();
    expect(commands).toHaveLength(2);
    expect(commands).toEqual(expect.arrayContaining(reservedCommands));
    expect(commands.find(command => command.command_id === accepted.commandId))
      .toMatchObject({ payload: { amount: 35000 }, status: 'pending' });
    expect((await rows()).adjustments).toHaveLength(1);
    expect(await outsideLedger()).toEqual(before);
  });

  it('T007 rolls back the legacy command and audit before dispatch if the transaction fails', async () => {
    vi.stubEnv('ALGAPAY_ENVIRONMENT', 'sandbox');
    vi.stubEnv('ALGAPAY_INSTALLATION_ID', 's7-refund-test');
    const dispatchOutbox = vi.fn(async () => await refundCommands());
    context.dispatch.mockResolvedValueOnce({ dispatchOutbox });
    const before = await outsideLedger();
    const transaction = db.transaction.bind(db);
    const injectFailure = (run: (trx: Knex.Transaction) => Promise<unknown>, config?: Knex.TransactionConfig) =>
      transaction(async trx => {
        const result = await run(trx);
        expect(result).toHaveProperty('refund.commandId');
        throw new Error('Injected refund transaction failure');
      }, config);
    const fail = vi.spyOn(db, 'transaction').mockImplementationOnce(injectFailure as Knex['transaction']);

    await expect(refundAlgaPayPaymentAction(legacyInput(50000))).rejects.toThrow('Injected refund transaction failure');
    fail.mockRestore();
    expect(await outsideLedger()).toEqual(before);
    expect(await refundCommands()).toEqual([]);
    expect(await tenantDb(db, fixture.tenant).table('audit_logs').where({ table_name: 'algapay_command_outbox' })).toEqual([]);
    expectInert();
    const accepted = await refundAlgaPayPaymentAction(legacyInput(50000));
    expect(accepted).toMatchObject({ remainingRefundableMinor: 0 });
    expect(dispatchOutbox).toHaveBeenCalledOnce();
    expect(await dispatchOutbox.mock.results[0].value).toMatchObject([{ payload: { amount: 50000 } }]);
  });

  it('T007 deducts an accepted legacy refund in the next quote and submission', async () => {
    const original = await request();
    expect(await refundAlgaPayPaymentAction(legacyInput(35001))).toMatchObject({ remainingRefundableMinor: 14999 });
    expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.staleQuote`);
    expect(await quoteAlgaPayAdjustmentAction(quoteInput(fixture, 'split')))
      .toHaveProperty('messageKey', `${key}.capacityExceeded`);
    expect((await rows()).adjustments).toEqual([]);
    expect(await refundCommands()).toMatchObject([{ payload: { amount: 35001 } }]);
  });

  it('T007 serializes a legacy refund and an S5 submission competing for the last capacity', async () => {
    const { invoiceId, connectionId } = fixture.source;
    const other = await settledPayment(db, fixture.tenant, { invoiceId, connectionId, delegationId: fixture.delegationId }, 50000);
    const original = await request({ ...quoteInput(fixture, 'split'), source: other.source });
    const before = await outsideLedger();
    const [legacy, adjustment] = await behindInvoiceLock<
      Awaited<ReturnType<typeof refundAlgaPayPaymentAction | typeof submitAlgaPayAdjustmentAction>>
    >([
      () => refundAlgaPayPaymentAction(legacyInput(40000)),
      () => submitAlgaPayAdjustmentAction(original),
    ]);
    const commands = await refundCommands();
    const reservations = (await rows()).legs;
    if ('commandId' in legacy) {
      expect(adjustment).toHaveProperty('messageKey', `${key}.staleQuote`);
      expect(commands).toMatchObject([{ command_id: legacy.commandId, payload: { amount: 40000 } }]);
      expect(reservations).toEqual([]);
    } else {
      expect(adjustment).toMatchObject({ kind: 'reserved' });
      expect(legacy).toHaveProperty('messageKey', `${refundErrors}.refundExceedsRemaining`);
      expect(commands).toMatchObject([{ payload: { amount: 10000, payment_id: other.remotePaymentId }, status: 'pending' }]);
      expect(reservations.map(leg => Number(leg.reserved_minor)).sort((a, b) => a - b)).toEqual([5000, 10000]);
    }
    const quote = await quoteAlgaPayAdjustment(db, fixture.tenant, fixture.source, {
      mode: 'repayment', currency: 'USD', fractionDigits: 2, gross: 1, cash: 1, futureCredit: 0,
    });
    expect(quote).toMatchObject({
      kind: 'quoted',
      quote: { capacity: {
        payment: { remaining: 'commandId' in legacy ? 10000 : 50000 },
        invoice: { remaining: 'commandId' in legacy ? 10000 : 35000 },
      } },
    });
    expect(await outsideLedger()).toEqual(before);
  });

  it.each(['refund', 'repayment', 'split', 'credit'] as const)(
    'T004 reserves only the cash amount for %s without invoking the processor during submission',
    async mode => {
      const outside = await outsideLedger();
      const input = { ...quoteInput(fixture, mode), reason: 'Correct a  duplicate charge' };
      if (mode === 'credit') {
        await algapayTables(db, fixture.tenant).connections().where({ connection_id: fixture.source.connectionId })
          .update({ status: 'disconnected', capabilities: {}, grants: {} });
      }
      const original = await request(input);
      const receipt = await submitAlgaPayAdjustmentAction(original);
      expect(receipt).toMatchObject({ kind: 'reserved' });
      const persisted = await rows();
      expect(persisted.commands).toHaveLength(input.cash > 0 ? 1 : 0);
      if (input.cash > 0) {
        const [command] = persisted.commands;
        const cash = persisted.legs.find(leg => leg.kind === 'cash')!;
        expect(RefundCreateCommandPayloadSchema.parse(command.payload)).toEqual({
          version: 1, invoice_id: fixture.source.invoiceId, payment_id: fixture.remotePaymentId,
          original_transaction_id: fixture.transactionReference, amount: input.cash, currency: 'USD',
          reason: 'Correct a duplicate charge', initiator_reference: cash.leg_id,
        });
        expect(command).toMatchObject({
          tenant: fixture.tenant, connection_id: fixture.source.connectionId, delegation_id: fixture.delegationId,
          operation: 'refund.create', status: 'pending', idempotency_key: cash.leg_id,
        });
        expect(persisted.attempts.find(attempt => attempt.leg_id === cash.leg_id)).toMatchObject({
          command_id: command.command_id, attempt_number: 1, state: 'reserved',
        });
      }
      if (input.futureCredit > 0) {
        const credit = persisted.legs.find(leg => leg.kind === 'credit')!;
        expect(persisted.attempts.find(attempt => attempt.leg_id === credit.leg_id)).toMatchObject({ command_id: null });
      }
      expect(await outsideLedger()).toEqual(outside);
      expectInert();
    },
  );

  it.each([
    ['settled ACH', 'achServiceConfirmation'],
    ['unknown method', 'unsupportedCashMethod'],
    ['unverified method', 'unsupportedCashMethod'],
    ['conflicting method', 'unsupportedCashMethod'],
    ['disconnected', 'refundConnectionUnavailable'],
    ['writer fenced', 'refundConnectionUnavailable'],
    ['refunds disabled', 'refundsDisabled'],
    ['grant missing', 'missingRefundGrant'],
    ['stale mapping', 'refundWriterUnavailable'],
    ['stale delegation', 'refundWriterUnavailable'],
    ['inactive mapping', 'refundWriterUnavailable'],
    ['mismatched merchant', 'refundWriterUnavailable'],
    ['prepayment', 'sourceUnavailable'],
    ['credit note', 'sourceUnavailable'],
    ['draft', 'sourceUnavailable'],
    ['open dispute', 'openDispute'],
  ] as const)('T004 blocks %s at quote and after eligibility changes', async (scenario, messageKey) => {
    const original = await request(quoteInput(fixture));
    const { tenant, delegationId, remotePaymentId, transactionReference, source } = fixture;
    const pay = algapayTables(db, tenant);
    const connection = pay.connections().where({ connection_id: source.connectionId });
    const mapping = pay.merchantMappings().where({ connection_id: source.connectionId });
    const delegation = pay.invoiceDelegations().where({ connection_id: source.connectionId, delegation_id: delegationId });
    const invoice = tenantDb(db, tenant).table('invoices').where({ invoice_id: source.invoiceId });
    switch (scenario) {
      case 'settled ACH':
      case 'unknown method':
      case 'unverified method': {
        const txn = pay.transactionIdentities().where({ connection_id: source.connectionId, transaction_id: transactionReference });
        const { metadata } = (await txn.clone().first())!;
        const method = scenario === 'settled ACH' ? 'ach_debit' : scenario === 'unknown method' ? 'other' : null;
        await txn.update({ metadata: { ...metadata, method } });
        break;
      }
      case 'conflicting method': {
        const payment = tenantDb(db, tenant).table('invoice_payments').where({ payment_id: source.paymentId });
        const { metadata } = (await payment.clone().first())!;
        await payment.update({ metadata: { ...metadata, algapay_method: 'ach_debit' } });
        break;
      }
      case 'disconnected': await connection.update({ status: 'disconnected' }); break;
      case 'writer fenced': await connection.update({ capabilities: {
        enabled: { refunds: true }, writer_generation: 1, writer_fenced: { reason: 'stale_writer_generation', detected_at: date.toISOString(), local_writer_generation: 1 },
      } }); break;
      case 'refunds disabled': await connection.update({ capabilities: { enabled: { refunds: false }, writer_generation: 1 } }); break;
      case 'grant missing': await connection.update({ grants: { granted: [] } }); break;
      case 'stale mapping': await mapping.update({ writer_generation: 2 }); break;
      case 'stale delegation': await delegation.update({ writer_generation: 2 }); break;
      case 'inactive mapping': await mapping.update({ status: 'retired' }); break;
      case 'mismatched merchant': {
        const { capabilities } = (await connection.clone().first())!;
        await connection.update({ capabilities: {
          ...capabilities, merchant: { ...ALGAPAY_V1_FIXTURES.connections.currentResponse.merchant, merchant_id: 'another-merchant' },
        } });
        break;
      }
      case 'prepayment': await invoice.update({ invoice_type: 'prepayment' }); break;
      case 'credit note': await invoice.update({ invoice_type: 'credit_note' }); break;
      case 'draft': await invoice.update({ status: 'draft', finalized_at: null }); break;
      case 'open dispute':
        await pay.disputes().insert({
          tenant, connection_id: source.connectionId, delegation_id: delegationId, invoice_id: source.invoiceId,
          dispute_id: randomUUID(), payment_id: remotePaymentId, original_transaction_id: transactionReference,
          transaction_id: randomUUID(), allocation_id: randomUUID(), status: 'opened', amount_minor: 15000, currency_code: 'USD',
          reason: 'Disputed invoice charge',
        });
    }
    expect(await quoteAlgaPayAdjustmentAction(quoteInput(fixture))).toHaveProperty('messageKey', `${key}.${messageKey}`);
    const before = await rows();
    expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.${messageKey}`);
    expect(await rows()).toEqual(before);
    expectInert();
  });

  it.each(['payment_requests:read', 'payment_requests:write'])(
    'refuses a repayment, and only a repayment, without %s', async missing => {
      const { tenant, source } = fixture;
      const original = await request(quoteInput(fixture, 'repayment'));
      await algapayTables(db, tenant).connections().where({ connection_id: source.connectionId }).update({
        grants: { granted: ['refunds:write', 'payment_requests:read', 'payment_requests:write']
          .filter(grant => grant !== missing) },
      });
      const before = await rows();
      expect(await submitAlgaPayAdjustmentAction(original))
        .toHaveProperty('messageKey', `${key}.missingRequestGrant`);
      expect(await rows()).toEqual(before);
      expect(await quoteAlgaPayAdjustmentAction(quoteInput(fixture))).not.toHaveProperty('messageKey');
      expectInert();
    });

  it('T004 enforces the settled payment and allocation limit even when the invoice has headroom', async () => {
    const { tenant } = fixture;
    const partial = await db.transaction(trx => settlement(trx, tenant, 12000));
    const aboveLimit = quoteInput(partial, 'repayment');
    const eligible = await request({ ...aboveLimit, gross: 12000, cash: 12000 });
    const before = await rows();
    expect(await quoteAlgaPayAdjustmentAction(aboveLimit)).toHaveProperty('messageKey', `${key}.capacityExceeded`);
    expect(await submitAlgaPayAdjustmentAction({
      ...aboveLimit, submissionKey: eligible.submissionKey, expectedQuoteRevision: eligible.expectedQuoteRevision,
    })).toHaveProperty('messageKey', `${key}.staleQuote`);
    expect(await rows()).toEqual(before);
    expectInert();
  });

  it('T004 rejects an ACH allocation still awaiting settlement', async () => {
    const original = await request(quoteInput(fixture));
    const { tenant, source, delegationId } = fixture;
    const pay = algapayTables(db, tenant);
    const transaction_id = randomUUID();
    const allocation_id = 'pending-ach-allocation';
    await pay.transactionIdentities().insert({
      tenant, connection_id: source.connectionId, delegation_id: delegationId, transaction_id,
      transaction_kind: 'payment_processing', amount_minor: 15000, currency_code: 'USD',
      metadata: { method: 'ach_debit', status: 'processing', payment_id: randomUUID() },
    });
    await pay.allocationIdentities().insert({
      tenant, connection_id: source.connectionId, invoice_id: source.invoiceId, transaction_id, allocation_id,
      amount_minor: 15000, currency_code: 'USD',
    });
    const pendingQuote = { ...quoteInput(fixture), source: { ...source, allocationId: allocation_id, paymentId: randomUUID() } };
    const pending = { ...original, source: pendingQuote.source };
    const before = await rows();
    expect(await quoteAlgaPayAdjustmentAction(pendingQuote)).toHaveProperty('messageKey', `${key}.pendingAch`);
    expect(await submitAlgaPayAdjustmentAction(pending)).toHaveProperty('messageKey', `${key}.pendingAch`);
    expect(await rows()).toEqual(before);
    expectInert();
  });

  it('T004 sends the committed v1 command through the existing refund handler to the emulator', async () => {
    const host = new EmulatorHost({ emulators: [algapay], controlPort: 0, ports: { algapay: 0 }, seed: 604 });
    try {
      const started = await host.start();
      const core = host.instance('algapay').core as AlgaPayEmulatorCore;
      const dataset = core.seedFixtureDataset();
      const client = new AlgaPayClient({
        environment: 'sandbox', baseUrl: `http://127.0.0.1:${started.ports.algapay}/v1`,
        accessToken: dataset.credentials.access_token, writerGeneration: dataset.connection.writer_generation,
        clock: () => host.clock.now(),
      });
      const { tenant } = fixture;
      const invoiceId = randomUUID();
      const remoteRequest = await client.createPaymentRequest({
        ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest,
        external_reference: invoiceId,
        amount: 50000,
        collection: {
          ...ALGAPAY_V1_FIXTURES.paymentRequests.createSandboxInvoiceRequest.collection,
          authority_until: new Date(host.clock.now().getTime() + ALGAPAY_DEFAULT_AUTHORITY_MS).toISOString(),
        },
      }, { idempotencyKey: invoiceId });
      async function control<Result>(action: string, input: Record<string, unknown>): Promise<Result> {
        const response = await fetch(`http://127.0.0.1:${started.controlPort}/control/algapay/actions/${action}`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...input, connectionId: dataset.connection.connection_id }),
        });
        const body = await response.json();
        expect(body).toMatchObject({ ok: true });
        return body.result;
      }
      const { attempt } = await control<{ attempt: { attempt_id: string } }>('start-guest-checkout', {
        requestId: remoteRequest.request_id, method: 'card',
      });
      const { payment } = await control<{ payment: Payment }>('complete-collection-attempt', { attemptId: attempt.attempt_id });

      const settled = await db.transaction(trx => settlement(trx, tenant, payment.amount, payment));
      const { source, delegationId } = settled;
      const pay = algapayTables(db, tenant);
      const connection = (await pay.connections().where({ connection_id: source.connectionId }).first())!;
      const mapping = (await pay.merchantMappings().where({ connection_id: source.connectionId }).first())!;
      const delegation = (await pay.invoiceDelegations().where({ delegation_id: delegationId }).first())!;
      const input = await request(quoteInput(settled, 'refund'));
      expect(await submitAlgaPayAdjustmentAction(input)).toMatchObject({ kind: 'reserved' });
      const [command] = (await rows()).commands;
      expect(command.payload).toMatchObject({
        payment_id: payment.payment_id, original_transaction_id: payment.transaction_id, amount: input.cash,
      });
      expectInert();
      const result = await createAlgaPayRefundCreateHandler().execute({
        tenant, connectionId: source.connectionId, command, client, clock: () => host.clock.now(),
        store: createKnexAlgaPaySyncStore(db),
        route: {
          tenant, connectionId: source.connectionId, connection, mapping, delegation, mappingId: mapping.mapping_id,
          merchantRef: mapping.merchant_ref, provider: mapping.provider, writerGeneration: mapping.writer_generation,
        },
      });
      expect(result).toEqual({ outcome: 'succeeded' });
      const stored = await rows();
      expect(stored.commands[0].payload).toMatchObject({
        remote_refund_id: expect.any(String), remote_transaction_id: expect.any(String),
      });
      expect(stored.legs).toMatchObject([{ state: 'unknown' }]);
      expect(stored.attempts).toMatchObject([{ state: 'unknown', resolved_at: null }]);
      expect(stored.effects).toEqual([]);
    } finally {
      await host.stop();
    }
  });

  it('T008 reserves the last available value once, returns the receipt on replay and conflicts on changed content', async () => {
    const { tenant, delegationId, remotePaymentId, transactionReference, source } = fixture;
    const legacyId = randomUUID();
    await tenantDb(db, tenant).table('algapay_command_outbox').insert({
      tenant, command_id: legacyId, connection_id: source.connectionId, delegation_id: delegationId,
      idempotency_key: legacyId, operation: 'refund.create', status: 'in_flight',
      payload: {
        invoice_id: source.invoiceId, payment_id: remotePaymentId, original_transaction_id: transactionReference,
        amount: 35000, currency: 'USD',
      },
    });
    const secondUser = (await staff(db, tenant, true, true)).user;
    const first = await request();
    const second = { ...first, submissionKey: randomUUID() };
    const outside = await outsideLedger();
    const result = await behindInvoiceLock([
      () => submitAlgaPayAdjustmentAction(first),
      () => submissionActor.run(secondUser, () => submitAlgaPayAdjustmentAction(second)),
    ]);
    const winnerIndex = result.findIndex(reply => 'kind' in reply && reply.kind === 'reserved');
    expect(winnerIndex).toBeGreaterThanOrEqual(0);
    const winner = result[winnerIndex];
    const original = [first, second][winnerIndex];
    expect(result[1 - winnerIndex]).toHaveProperty('messageKey', `${key}.staleQuote`);

    const persisted = await rows();
    expect(persisted.adjustments).toMatchObject([{
      submission_key: original.submissionKey, quote_version: original.expectedQuoteRevision, gross_minor: '15000',
      actor_user_id: [user, secondUser][winnerIndex].user_id, source_payment_id: source.paymentId,
    }]);
    expect(persisted.components).toMatchObject([{ source_item_id: fixture.lineId, gross_minor: '15000' }]);
    expect(persisted.allocations).toHaveLength(2);
    expect(persisted.allocations.map(part => Number(part.gross_minor)).sort((a, b) => a - b)).toEqual([5000, 10000]);
    expect(persisted.legs).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'cash', reserved_minor: '10000', state: 'reserved' }),
      expect.objectContaining({ kind: 'credit', reserved_minor: '5000', state: 'reserved' }),
    ]));
    expect(persisted.legs).toHaveLength(2);
    expect(persisted.attempts).toHaveLength(2);
    const cash = persisted.legs.find(leg => leg.kind === 'cash')!;
    const credit = persisted.legs.find(leg => leg.kind === 'credit')!;
    expect(persisted.commands).toHaveLength(2);
    const command = persisted.commands.find(row => row.command_id !== legacyId)!;
    expect(command).toMatchObject({
      connection_id: source.connectionId, delegation_id: delegationId, operation: 'refund.create',
      idempotency_key: cash.leg_id, status: 'pending',
      payload: {
        version: 1, invoice_id: source.invoiceId, payment_id: remotePaymentId, original_transaction_id: transactionReference,
        amount: 10000, currency: 'USD', reason: original.reason, initiator_reference: cash.leg_id,
      },
    });
    expect(persisted.attempts).toEqual(expect.arrayContaining([
      expect.objectContaining({ leg_id: cash.leg_id, attempt_number: 1, state: 'reserved', command_id: command.command_id }),
      expect.objectContaining({ leg_id: credit.leg_id, attempt_number: 1, state: 'reserved', command_id: null }),
    ]));
    expect(await discoverAlgaPayInvoiceAdjustmentsAction({ invoiceId: source.invoiceId })).toMatchObject({
      kind: 'settlements',
      settlements: [{ choices: expect.arrayContaining([expect.objectContaining({
        mode: 'split',
        maximumGross: 0,
        capacity: expect.objectContaining({
          payment: expect.objectContaining({ reserved: 15000, legacyPending: 35000, remaining: 0 }),
          allocation: expect.objectContaining({ reserved: 15000, legacyPending: 35000, remaining: 0 }),
          invoice: expect.objectContaining({ reserved: 15000, legacyPending: 35000, remaining: 0 }),
        }),
      })]) }],
    });
    expect(await submitAlgaPayAdjustmentAction(original)).toEqual(winner);
    expect(await submitAlgaPayAdjustmentAction({ ...original, reason: 'Different reason' }))
      .toHaveProperty('messageKey', `${key}.submissionConflict`);
    expect(await rows()).toEqual(persisted);
    expect(await outsideLedger()).toEqual(outside);
    expectInert();
  });

  it('T008 serializes the invoice and line caps across different settled allocations', async () => {
    const { invoiceId, connectionId } = fixture.source;
    // A replacement payment can coexist with the original in the ledger.
    const other = await settledPayment(db, fixture.tenant, { invoiceId, connectionId, delegationId: fixture.delegationId }, 50000);
    const selection = {
      ...quoteInput(fixture, 'credit'), gross: 30000, futureCredit: 30000,
      selection: { kind: 'lines' as const, lines: [{ kind: 'gross' as const, gross: 30000, lineId: fixture.lineId }] },
    };
    const first = await request(selection);
    const second = await request({ ...selection, source: other.source });
    const results = await behindInvoiceLock([
      () => submitAlgaPayAdjustmentAction(first), () => submitAlgaPayAdjustmentAction(second),
    ]);
    expect(results).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'reserved' }), expect.objectContaining({ messageKey: `${key}.staleQuote` }),
    ]));
    expect((await rows()).legs).toMatchObject([{ kind: 'credit', reserved_minor: '30000' }]);
  });

  it('T008 converges concurrent identical keys and normalizes UUID, text and quantity representations', async () => {
    const line = { kind: 'quantity' as const, lineId: fixture.lineId, quantity: '1.5' };
    const first = await request({ ...quoteInput(fixture, 'refund'), selection: { kind: 'lines', lines: [line] } });
    const equivalent = {
      ...first, reason: ` ${first.reason} `, submissionKey: ` ${first.submissionKey.toUpperCase()} `,
      source: { ...first.source, invoiceId: first.source.invoiceId.toUpperCase() },
      selection: { kind: 'lines' as const, lines: [{ ...line, quantity: '01.500000', lineId: line.lineId.toUpperCase() }] },
    };
    const [accepted, replay] = await behindInvoiceLock([
      () => submitAlgaPayAdjustmentAction(first), () => submitAlgaPayAdjustmentAction(equivalent),
    ]);
    expect(accepted).toMatchObject({ kind: 'reserved', gross: 15000 });
    expect(replay).toEqual(accepted);
    const persisted = await rows();
    expect(persisted.adjustments).toHaveLength(1);
    expect(persisted.legs).toMatchObject([{ kind: 'cash', reserved_minor: '15000' }]);
    expect(persisted.attempts).toHaveLength(1);
  });

  it('recovers the original settlement after a changed retry races its delayed commit', async () => {
    const { source, transactionReference } = fixture;
    const original = await request(quoteInput(fixture, 'refund'));
    const changed = await request({ ...quoteInput(fixture, 'repayment'), gross: 10000, cash: 10000 }, original.submissionKey);
    const outside = await outsideLedger();
    const locator = { invoiceId: source.invoiceId, transactionReference, submissionKey: original.submissionKey };
    const transaction = db.transaction.bind(db);
    let staged!: (pid: number) => void;
    const stagedOriginal = new Promise<number>(resolve => { staged = resolve; });
    let release!: () => void;
    const holdCommit = new Promise<void>(resolve => { release = resolve; });
    const delayCommit = (
      run: (trx: Knex.Transaction) => Promise<unknown>, config?: Knex.TransactionConfig,
    ) => transaction(async trx => {
      const result = await run(trx);
      const { rows: [{ pid }] } = await trx.raw('select pg_backend_pid() as pid');
      staged(pid);
      await holdCommit;
      return result;
    }, config);
    vi.spyOn(db, 'transaction').mockImplementationOnce(delayCommit as Knex['transaction']);

    const pending = submitAlgaPayAdjustmentAction(original);
    let retry: ReturnType<typeof submitAlgaPayAdjustmentAction> | undefined;
    try {
      const pid = await Promise.race([
        stagedOriginal,
        pending.then(() => { throw new Error('Original submission finished before its commit was delayed'); }),
      ]);
      expect(await readAlgaPayAdjustmentAction(locator)).toEqual({ kind: 'rejected', code: 'permission_denied' });
      retry = submitAlgaPayAdjustmentAction(changed);
      await vi.waitFor(async () => {
        const waiting = await db.raw(`
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND ? = ANY(pg_blocking_pids(pid))
        `, [pid]);
        expect(waiting.rows).toHaveLength(1);
      }, { timeout: 5000, interval: 25 });
    } finally {
      release();
      await Promise.allSettled(retry ? [pending, retry] : [pending]);
    }
    expect(await pending).toMatchObject({ kind: 'reserved', mode: 'refund', gross: original.gross });
    expect(await retry).toHaveProperty('messageKey', `${key}.submissionConflict`);

    context.admission.mockResolvedValue({ status: 'evaluated', enabled: false });
    expect(await readAlgaPayAdjustmentAction(locator)).toMatchObject({
      kind: 'adjustment', source: { ...source, transactionId: transactionReference },
      mode: 'refund', gross: original.gross, cash: original.cash, currency: 'USD',
    });
    const persisted = await rows();
    expect(persisted.adjustments).toMatchObject([{ submission_key: original.submissionKey }]);
    expect(persisted.commands).toMatchObject([{ operation: 'refund.create', payload: { amount: original.cash } }]);
    expect(persisted.legs).toHaveLength(1);
    expect(persisted.attempts).toHaveLength(1);
    expect(persisted.effects).toEqual([]);
    expect(await outsideLedger()).toEqual(outside);
    expectInert();
  });

  it('T009 rolls back the receipt, components, reservations and work and accepts the same key on retry', async () => {
    const original = await request();
    const before = await rows();
    const outside = await outsideLedger();
    const transaction = db.transaction.bind(db);
    const reachedCommit = vi.fn();
    const injectFailure = (
      run: (trx: Knex.Transaction) => Promise<unknown>, config?: Knex.TransactionConfig,
    ) =>
      transaction(async trx => {
        const receipt = await run(trx);
        const staged = await rows(fixture.tenant, trx);
        reachedCommit(receipt, {
          adjustments: staged.adjustments.length, components: staged.components.length,
          allocations: staged.allocations.length, legs: staged.legs.length, attempts: staged.attempts.length,
          commands: staged.commands.map(command => command.command_id),
          cashCommand: staged.attempts.find(attempt => attempt.command_id)?.command_id,
        });
        throw new Error('Injected failure before COMMIT');
      }, config);
    const fail = vi.spyOn(db, 'transaction').mockImplementationOnce(injectFailure as Knex['transaction']);

    expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.submissionFailed`);
    fail.mockRestore();
    expect(reachedCommit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reserved' }), {
      adjustments: 1, components: 1, allocations: 2, legs: 2, attempts: 2,
      commands: [expect.any(String)], cashCommand: expect.any(String),
    });
    const [, staged] = reachedCommit.mock.calls[0];
    expect(staged.commands).toEqual([staged.cashCommand]);
    expect(await rows()).toEqual(before);
    expect(await outsideLedger()).toEqual(outside);
    expect(await request()).toHaveProperty('expectedQuoteRevision', original.expectedQuoteRevision);
    expect(await submitAlgaPayAdjustmentAction(original)).toMatchObject({ kind: 'reserved' });
    const persisted = await rows();
    expect(persisted.adjustments).toMatchObject([{ submission_key: original.submissionKey }]);
    expect(persisted.attempts).toHaveLength(2);
    expect(await outsideLedger()).toEqual(outside);
    expectInert();
  });

  it('quotes an exact quantity and recovers the accepted receipt using its original submission key', async () => {
    const { source, lineId, tenant } = fixture;
    await tenantDb(db, tenant).table('invoice_charges').where({ item_id: lineId }).update({ quantity: 5 });
    const draft = {
      source, mode: 'split' as const, cash: 8000, reason: 'Partial service adjustment',
      selection: { kind: 'lines' as const, lines: [{ lineId, kind: 'quantity' as const, quantity: '1.5' }] },
    };
    const preview = await quoteAlgaPayAdjustmentAction(draft);
    if (!('kind' in preview) || preview.kind !== 'quoted') throw new Error(JSON.stringify(preview));
    expect(preview.quote.amounts).toMatchObject({ gross: 15000, cash: 8000, futureCredit: 7000 });
    const submissionKey = randomUUID();
    const accepted = await submitAlgaPayAdjustmentAction({
      ...draft, gross: 15000, futureCredit: 7000, submissionKey, expectedQuoteRevision: preview.quote.version,
    });
    if (!('kind' in accepted) || accepted.kind !== 'reserved') throw new Error(JSON.stringify(accepted));

    context.admission.mockResolvedValue({ status: 'evaluated', enabled: false });
    const locator = { invoiceId: source.invoiceId, submissionKey };
    expect(await readAlgaPayAdjustmentAction(locator))
      .toMatchObject({ adjustmentId: accepted.adjustmentId, outcome: 'pending' });
    expect(await readAlgaPayAdjustmentAction({ ...locator, invoiceId: randomUUID() }))
      .toMatchObject({ kind: 'rejected', code: 'permission_denied' });
    const otherStaff = await db.transaction(async trx => (await staff(trx, tenant, true, true)).user);
    expect(await submissionActor.run(otherStaff, () => readAlgaPayAdjustmentAction(locator)))
      .toMatchObject({ kind: 'rejected', code: 'permission_denied' });
    expectInert();
  });

  it.each([
    ['disabled with admission open', { status: 'evaluated', enabled: false }, true, false],
    ['disabled with the global bypass', { status: 'evaluated', enabled: false }, true, true],
    ['unresolved with an enabled fallback', { status: 'unavailable', enabled: true }, true, false],
    ['failed evaluation', null, true, false],
    ['enabled with closed admission', { status: 'evaluated', enabled: true }, false, false],
    ['enabled with open admission', { status: 'evaluated', enabled: true }, true, false],
    ['enabled with the global bypass', { status: 'evaluated', enabled: true }, true, true],
  ] as const)('gates persisted submission-key reads when alga-pay is %s', async (_name, main, admission, bypass) => {
    const original = await request(quoteInput(fixture, 'refund'));
    const accepted = await submitAlgaPayAdjustmentAction(original);
    if (!('kind' in accepted) || accepted.kind !== 'reserved') throw new Error('Expected a refund reservation');
    const before = await rows();
    expect(before.commands).toHaveLength(1);
    expect(before.legs).toHaveLength(1);
    context.main.mockClear();
    if (main) context.main.mockResolvedValue(main);
    else context.main.mockRejectedValue(new Error('Flag evaluation failed'));
    context.admission.mockReset().mockResolvedValue({ status: 'evaluated', enabled: admission });
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', undefined);
    vi.stubEnv('DISABLE_FEATURE_FLAGS', String(bypass));

    const locator = { invoiceId: fixture.source.invoiceId, submissionKey: original.submissionKey };
    const allowed = main?.status === 'evaluated' && main.enabled;
    expect(await readAlgaPayAdjustmentAction(locator)).toMatchObject(allowed
      ? { kind: 'adjustment', adjustmentId: accepted.adjustmentId, outcome: 'pending' }
      : { kind: 'rejected', code: 'permission_denied' });
    expect(context.main).toHaveBeenCalledWith('alga-pay', { tenantId: fixture.tenant, userId: user.user_id });
    if (bypass) expect(context.admission).not.toHaveBeenCalled();
    expect(await readAlgaPayAdjustmentAction({ adjustmentId: accepted.adjustmentId }))
      .toMatchObject({ kind: 'adjustment', adjustmentId: accepted.adjustmentId, outcome: 'pending' });
    expect(await rows()).toEqual(before);
    expectInert();
  });

  it('reads two pending receipts after admission closes without adding reservations or commands', async () => {
    const { tenant, delegationId, source: { invoiceId, connectionId, paymentId, allocationId }, transactionReference } = fixture;
    const second = await db.transaction(async trx => {
      await tenantDb(trx, tenant).table('invoice_payments').where({ payment_id: paymentId }).update({ amount: 25000 });
      await algapayTables(trx, tenant).transactionIdentities().where({ transaction_id: transactionReference }).update({ amount_minor: 25000 });
      await algapayTables(trx, tenant).allocationIdentities().where({ allocation_id: allocationId }).update({ amount_minor: 25000 });
      return settledPayment(trx, tenant, { invoiceId, connectionId, delegationId }, 25000);
    });
    const firstInput = await request(quoteInput(fixture, 'refund'));
    const first = await submitAlgaPayAdjustmentAction(firstInput);
    const secondInput = await request({ ...quoteInput({ ...fixture, ...second }, 'repayment'), gross: 7500, cash: 7500 });
    const other = await submitAlgaPayAdjustmentAction(secondInput);
    expect([first, other]).toMatchObject([{ kind: 'reserved' }, { kind: 'reserved' }]);
    const before = await rows();
    expect(before.adjustments).toHaveLength(2);
    expect(before.legs).toHaveLength(2);
    const commands = () => algapayTables(db, tenant).commandOutbox().where({ operation: 'refund.create' });
    const priorCommands = await commands();
    expect(priorCommands).toHaveLength(2);

    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', undefined);
    vi.stubEnv('DISABLE_FEATURE_FLAGS', 'true');
    expect(await discoverAlgaPayInvoiceAdjustmentsAction({ invoiceId })).toMatchObject({ messageKey: `${key}.disabled` });
    for (const [input, transactionId] of [[firstInput, transactionReference], [secondInput, second.transactionReference]] as const) {
      const locator = { invoiceId, submissionKey: input.submissionKey };
      const expected = { source: { ...input.source, transactionId }, mode: input.mode, gross: input.gross, currency: 'USD', outcome: 'pending' };
      expect(await readAlgaPayAdjustmentAction(locator)).toMatchObject(expected);
      expect(await readAlgaPayAdjustmentAction({ ...locator, transactionReference: transactionId })).toMatchObject(expected);
      const mismatched = transactionId === transactionReference ? second.transactionReference : transactionReference;
      expect(await readAlgaPayAdjustmentAction({ ...locator, transactionReference: mismatched }))
        .toEqual({ kind: 'rejected', code: 'permission_denied' });
    }
    expect(await rows()).toEqual(before);
    expect(await commands()).toEqual(priorCommands);
    expect(context.dispatch).not.toHaveBeenCalled();
  });

  it('scopes S14 detail and recovery to the original invoice and live operation right', async () => {
    const accepted = await submitAlgaPayAdjustmentAction(await request(quoteInput(fixture, 'credit')));
    if (!('kind' in accepted) || accepted.kind !== 'reserved') throw new Error('Expected a credit reservation');
    const { adjustmentId } = accepted;
    const [leg] = accepted.legs;
    const retry = { adjustmentId, legId: leg.legId, failedAttemptId: leg.workId };
    const { tenant } = fixture;
    const ledger = algapayAdjustmentTables(db, tenant);
    expect(await readAlgaPayAdjustmentAction({ adjustmentId })).toMatchObject({ outcome: 'pending' });
    expect(await retryAlgaPayAdjustmentLegAction(retry)).toMatchObject({ code: 'ineligible' });
    const ids = { adjustment_id: adjustmentId, leg_id: leg.legId };
    const attempt = { ...ids, attempt_id: leg.workId };
    await ledger.attempts().update(attempt, { state: 'unknown' });
    await ledger.legs().update(ids, { state: 'unknown' });
    expect(await retryAlgaPayAdjustmentLegAction(retry)).toMatchObject({ code: 'ineligible' });

    // Seed completed rollback evidence to isolate authorization from worker behavior.
    const resolved = { state: 'failed' as const, resolved_at: new Date() };
    await ledger.attempts().update(attempt, {
      ...resolved, failure_code: 'credit_issuance_failed',
      outcome_evidence: { status: 'failed', kind: 'local_rollback' },
    });
    await ledger.legs().update(ids, resolved);
    const foreignTenant = await createTenant(db, 'Foreign adjustment scope');
    const foreign = (await staff(db, foreignTenant, true, true)).user;
    const portal = (await staff(db, tenant, true, true, 'client')).user;
    const denied = { kind: 'rejected', code: 'permission_denied' };
    for (const actor of [foreign, portal]) {
      expect(await submissionActor.run(actor, () => readAlgaPayAdjustmentAction({ adjustmentId }))).toEqual(denied);
      expect(await submissionActor.run(actor, () => retryAlgaPayAdjustmentLegAction(retry))).toEqual(denied);
    }
    const refundOnly = (await staff(db, tenant, true, false)).user;
    expect(await submissionActor.run(refundOnly, () => retryAlgaPayAdjustmentLegAction(retry))).toEqual(denied);

    const restricted = (await staff(db, tenant, false, true)).user;
    const otherClient = await createClient(db, tenant, 'Outside recovery scope');
    const bundle = await createAuthorizationBundle(db, { tenant, name: 'Recovery scope', actorUserId: user.user_id });
    await upsertBundleRule(db, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'client', action: 'read',
      templateKey: 'selected_clients', config: { selectedClientIds: [otherClient] }, actorUserId: user.user_id,
    });
    await publishBundleRevision(db, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: user.user_id });
    await createBundleAssignment(db, {
      tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: restricted.user_id, actorUserId: user.user_id,
    });
    expect(await submissionActor.run(restricted, () => readAlgaPayAdjustmentAction({ adjustmentId }))).toEqual(denied);
    expect(await submissionActor.run(restricted, () => retryAlgaPayAdjustmentLegAction(retry))).toEqual(denied);

    context.admission.mockResolvedValueOnce({ status: 'evaluated', enabled: false });
    expect(await readAlgaPayAdjustmentAction({ adjustmentId })).toMatchObject({
      outcome: 'failed_action_required',
      legs: [{ retry: null, attempts: [{ failureCode: 'credit_issuance_failed' }] }],
    });
    const [rejected] = await behindInvoiceLock([() => retryAlgaPayAdjustmentLegAction(retry)], async trx => {
      await tenantDb(trx, tenant).table('user_roles').where({ user_id: user.user_id }).delete();
    });
    expect(rejected).toEqual(denied);
    expect(await ledger.attempts().findMany(ids)).toHaveLength(1);

    const creditOnly = (await staff(db, tenant, false, true)).user;
    expect(await submissionActor.run(creditOnly, () => retryAlgaPayAdjustmentLegAction(retry)))
      .toMatchObject({ kind: 'retry_accepted' });
    await runAdjustmentCreditWorker(db, tenant);
    expect(await submissionActor.run(creditOnly, () => readAlgaPayAdjustmentAction({ adjustmentId }))).toMatchObject({
      outcome: 'complete', cash: 0, futureCredit: 15000,
    });
  });

  it.each(['refund', 'repayment', 'credit', 'split'] as const)(
    'reads a persisted %s receipt only with current permission for a leg',
    async mode => {
      const original = await request(quoteInput(fixture, mode));
      const accepted = await submitAlgaPayAdjustmentAction(original);
      if (!('kind' in accepted) || accepted.kind !== 'reserved') throw new Error('Expected an adjustment reservation');

      const locator = {
        invoiceId: fixture.source.invoiceId,
        submissionKey: original.submissionKey,
        transactionReference: fixture.transactionReference,
      };
      const read = () => readAlgaPayAdjustmentAction(locator);
      const receipt = await read();
      expect(receipt).toMatchObject({ kind: 'adjustment', mode, adjustmentId: accepted.adjustmentId });
      const persisted = await rows();
      expect(persisted.adjustments).toMatchObject([{ submission_key: original.submissionKey }]);

      const scoped = tenantDb(db, fixture.tenant);
      const roleId = user.roles[0].role_id;
      const permissions = scoped.table('role_permissions').where({ role_id: roleId });
      const [refund, credit] = await Promise.all([
        scoped.table('permissions').where({ resource: 'algapay', action: 'refund', msp: true }).first('permission_id'),
        scoped.table('permissions').where({ resource: 'credit', action: 'create', msp: true }).first('permission_id'),
      ]);
      const denied = { kind: 'rejected', code: 'permission_denied' };
      await permissions.clone().where(refund).delete();
      expect(await read()).toEqual(mode === 'credit' || mode === 'split' ? receipt : denied);

      await permissions.clone().where(credit).delete();
      expect(await read()).toEqual(denied);
      await scoped.table('role_permissions').insert({ tenant: fixture.tenant, role_id: roleId, ...refund });
      expect(await read()).toEqual(mode === 'credit' ? denied : receipt);

      await scoped.table('role_permissions').insert({ tenant: fixture.tenant, role_id: roleId, ...credit });
      expect(await read()).toEqual(receipt);
      expect(await rows()).toEqual(persisted);
    },
  );

  it('rechecks current user rights after waiting for the invoice lock, including on replay', async () => {
    const original = await request();
    expect(await submitAlgaPayAdjustmentAction(original)).toMatchObject({ kind: 'reserved' });
    const persisted = await rows();
    const [replay] = await behindInvoiceLock([() => submitAlgaPayAdjustmentAction(original)], async trx => {
      await tenantDb(trx, fixture.tenant).table('user_roles').where({ user_id: user.user_id }).delete();
    });
    expect(replay).toHaveProperty('messageKey', `${key}.permissionDenied`);
    expect(await rows()).toEqual(persisted);
  });

  it('requires both rights for a split and refuses a portal user and closed admission', async () => {
    const original = await request();
    const cashOnly = (await staff(db, fixture.tenant, true, false)).user;
    const creditOnly = (await staff(db, fixture.tenant, false, true)).user;
    const portal = (await staff(db, fixture.tenant, true, true, 'client')).user;
    const before = await rows();
    const outside = await outsideLedger();
    for (const principal of [cashOnly, creditOnly, portal]) {
      await submissionActor.run(principal, async () => {
        expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.permissionDenied`);
      });
    }
    context.admission.mockResolvedValue({ status: 'evaluated', enabled: false });
    expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.disabled`);
    context.base.mockResolvedValue(false);
    expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.disabled`);
    expect(await rows()).toEqual(before);
    expect(await outsideLedger()).toEqual(outside);
    expectInert();
  });

  it('rechecks role-based client scope with current memberships even when the session carries old roles', async () => {
    const original = await request();
    const tenant = fixture.tenant;
    const { roleId } = await staff(db, tenant, true, true);
    const otherClient = await createClient(db, tenant, 'Allowed client');
    const [rejected] = await behindInvoiceLock([() => submitAlgaPayAdjustmentAction(original)], async trx => {
      const actorUserId = user.user_id;
      const bundle = await createAuthorizationBundle(trx, { tenant, name: 'Current client scope', actorUserId });
      await upsertBundleRule(trx, {
        tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'client', action: 'read',
        templateKey: 'selected_clients', config: { selectedClientIds: [otherClient] }, actorUserId,
      });
      await publishBundleRevision(trx, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId });
      await createBundleAssignment(trx, {
        tenant, bundleId: bundle.bundleId, targetType: 'role', targetId: roleId, actorUserId,
      });
      const memberships = tenantDb(trx, tenant).table('user_roles');
      await memberships.clone().where({ user_id: actorUserId }).delete();
      await memberships.insert({ tenant, user_id: actorUserId, role_id: roleId });
    });
    expect(rejected).toEqual(sourceUnavailable);
    expect((await rows()).adjustments).toEqual([]);
  });

  it('rejects submissions after invoice ownership evidence changes under a competing transaction', async () => {
    const original = await request();
    const [stale] = await behindInvoiceLock([() => submitAlgaPayAdjustmentAction(original)], async trx => {
      const scoped = tenantDb(trx, fixture.tenant);
      const [{ billing_profile_id }] = await scoped.table('client_billing_profiles').insert({
        tenant: fixture.tenant, client_id: fixture.clientId, name: 'Changed profile',
      }).returning('billing_profile_id');
      await scoped.table('invoices').where({ invoice_id: fixture.source.invoiceId }).update({ billing_profile_id });
    });
    expect(stale).toHaveProperty('messageKey', `${key}.staleQuote`);
    expect((await rows()).adjustments).toEqual([]);
  });

  it('accepts and reserves a new repayment once when admission is open', async () => {
    const original = await request(quoteInput(fixture, 'repayment'));
    const outside = await outsideLedger();
    const receipt = await submitAlgaPayAdjustmentAction(original);
    expect(receipt).toMatchObject({ kind: 'reserved', legs: [{ kind: 'cash', amount: 15000 }] });
    const stored = await rows();
    expect(stored.adjustments).toHaveLength(1);
    expect(stored.legs).toMatchObject([{ kind: 'cash' }]);
    expect(stored.attempts).toHaveLength(1);
    expect(stored.commands).toMatchObject([{ operation: 'refund.create', idempotency_key: stored.legs[0].leg_id }]);

    expect(await submitAlgaPayAdjustmentAction(original)).toEqual(receipt);
    expect(await submitAlgaPayAdjustmentAction({ ...original, reason: 'Changed reason' }))
      .toHaveProperty('messageKey', `${key}.submissionConflict`);
    if (!('kind' in receipt) || receipt.kind !== 'reserved') throw new Error('Expected a repayment reservation');
    expect(await authorizeAlgaPayAdjustmentOperation(db, user, fixture.tenant, {
      kind: 'convert', adjustmentId: receipt.adjustmentId, legId: receipt.legs[0].legId,
    })).toBe(false);
    expect(await rows()).toEqual(stored);
    expect(await outsideLedger()).toEqual(outside);
    expectInert();
  });

  it('refuses a new repayment and writes nothing while admission is closed', async () => {
    const original = await request(quoteInput(fixture, 'repayment'));
    const before = await rows();
    const outside = await outsideLedger();
    context.admission.mockResolvedValue({ status: 'evaluated', enabled: false });
    expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.disabled`);
    expect(await rows()).toEqual(before);
    expect(await outsideLedger()).toEqual(outside);
    expectInert();
  });

  it('requires live staff scope and both permissions to convert the current definitively failed cash attempt', async () => {
    const accepted = await submitAlgaPayAdjustmentAction(await request(quoteInput(fixture, 'refund')));
    if (!('kind' in accepted) || accepted.kind !== 'reserved') throw new Error('Expected a refund reservation');
    const { adjustmentId } = accepted;
    const [cash] = accepted.legs;
    const input = { adjustmentId, legId: cash.legId, failedAttemptId: cash.workId };
    const { tenant, source } = fixture;
    const ledger = algapayAdjustmentTables(db, tenant);
    const ids = { adjustment_id: adjustmentId, leg_id: cash.legId };
    const attempt = { ...ids, attempt_id: cash.workId };
    const denied = { kind: 'rejected', code: 'permission_denied' };
    const foreignTenant = await createTenant(db, 'Foreign conversion scope');
    const foreign = (await staff(db, foreignTenant, true, true)).user;
    const portal = (await staff(db, tenant, true, true, 'client')).user;
    const refundOnly = (await staff(db, tenant, true, false)).user;
    const creditOnly = (await staff(db, tenant, false, true)).user;
    const restricted = (await staff(db, tenant, true, true)).user;
    const otherClient = await createClient(db, tenant, 'Outside conversion scope');
    const bundle = await createAuthorizationBundle(db, { tenant, name: 'Conversion scope', actorUserId: user.user_id });
    await upsertBundleRule(db, {
      tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, resourceType: 'client', action: 'read',
      templateKey: 'selected_clients', config: { selectedClientIds: [otherClient] }, actorUserId: user.user_id,
    });
    await publishBundleRevision(db, { tenant, bundleId: bundle.bundleId, revisionId: bundle.revisionId, actorUserId: user.user_id });
    await createBundleAssignment(db, {
      tenant, bundleId: bundle.bundleId, targetType: 'user', targetId: restricted.user_id, actorUserId: user.user_id,
    });

    for (const state of ['reserved', 'processing', 'unknown', 'succeeded', 'failed'] as const) {
      await ledger.legs().update(ids, { state });
      await ledger.attempts().update(attempt, { state });
      expect(await convertAlgaPayAdjustmentLegAction(input)).toMatchObject({ code: 'ineligible' });
    }

    const now = new Date();
    const refundId = randomUUID();
    const transactionId = randomUUID();
    const command = await refundCommands().first();
    await refundCommands().where({ command_id: command.command_id }).update({
      status: 'succeeded', payload: { ...command.payload, remote_refund_id: refundId, remote_transaction_id: transactionId },
    });
    const original = await algapayTables(db, tenant).transactionIdentities()
      .where({ connection_id: source.connectionId, transaction_id: command.payload.original_transaction_id }).first();
    await tenantDb(db, tenant).table('algapay_transaction_identities').insert({
      tenant, connection_id: source.connectionId, transaction_id: transactionId,
      delegation_id: original?.delegation_id, original_transaction_id: command.payload.original_transaction_id,
      transaction_kind: 'refund_failed', amount_minor: 15000, currency_code: 'USD', applied_at: now,
      metadata: { refund_id: refundId, payment_id: command.payload.payment_id, status: 'failed' },
    });
    await ledger.legs().update(ids, { resolved_at: now });
    await ledger.attempts().update(attempt, {
      resolved_at: now, failure_code: 'refund_failed', remote_ref: refundId,
      outcome_evidence: { status: 'failed', refund_id: refundId, transaction_id: transactionId },
    });
    const release = { ...input, resolution: 'Finance approved abandonment' };
    expect(await releaseAlgaPayAdjustmentLegAction({ ...release, resolution: ' ' })).toMatchObject({ code: 'invalid_input' });
    expect(await releaseAlgaPayAdjustmentLegAction(release)).toMatchObject({ code: 'ineligible' });
    for (const actor of [foreign, portal, creditOnly, restricted]) {
      expect(await submissionActor.run(actor, () => releaseAlgaPayAdjustmentLegAction(release))).toEqual(denied);
    }
    context.admission.mockResolvedValueOnce({ status: 'evaluated', enabled: false });
    expect(await releaseAlgaPayAdjustmentLegAction(release)).toMatchObject({ code: 'disabled' });
    context.base.mockResolvedValueOnce(false);
    expect(await releaseAlgaPayAdjustmentLegAction(release)).toMatchObject({ code: 'disabled' });
    const stored = await rows();
    const outside = await outsideLedger();
    for (const actor of [foreign, portal, refundOnly, creditOnly, restricted]) {
      expect(await submissionActor.run(actor, () => convertAlgaPayAdjustmentLegAction(input))).toEqual(denied);
    }
    expect(await convertAlgaPayAdjustmentLegAction({ ...input, adjustmentId: randomUUID() })).toEqual(denied);
    expect(await convertAlgaPayAdjustmentLegAction({ ...input, legId: randomUUID() })).toEqual(denied);
    expect(await convertAlgaPayAdjustmentLegAction({ ...input, failedAttemptId: randomUUID() })).toMatchObject({ code: 'stale_attempt' });
    const forged = { ...input, amount: 1, tenant: foreignTenant };
    expect(await convertAlgaPayAdjustmentLegAction(forged)).toMatchObject({ code: 'invalid_input' });

    context.admission.mockResolvedValueOnce({ status: 'evaluated', enabled: false });
    expect(await convertAlgaPayAdjustmentLegAction(input)).toMatchObject({ code: 'disabled' });
    context.base.mockResolvedValueOnce(false);
    expect(await convertAlgaPayAdjustmentLegAction(input)).toMatchObject({ code: 'disabled' });
    const [rejected] = await behindInvoiceLock([() => convertAlgaPayAdjustmentLegAction(input)], async trx => {
      await tenantDb(trx, tenant).table('user_roles').where({ user_id: user.user_id }).delete();
    });
    expect(rejected).toEqual(denied);
    expect(await rows()).toEqual(stored);
    expect(await outsideLedger()).toEqual(outside);

    const authorized = (await staff(db, tenant, true, true)).user;
    const converted = await submissionActor.run(authorized, () => convertAlgaPayAdjustmentLegAction(input));
    expect(converted).toMatchObject({ kind: 'conversion_accepted' });
    expect(await submissionActor.run(authorized, () => convertAlgaPayAdjustmentLegAction(input))).toEqual(converted);
    expect(await convertAlgaPayAdjustmentLegAction(input)).toEqual(denied);
    expectInert();
  });

  it('keeps repayment reserved without price or tax correction and checks admission on replay', async () => {
    const original = await request(quoteInput(fixture, 'repayment'));
    const splitRepayment = { ...original, cash: 10000, futureCredit: 5000 };
    expect(await quoteAlgaPayAdjustmentAction(splitRepayment)).toHaveProperty('messageKey', `${key}.invalidInput`);
    expect(await submitAlgaPayAdjustmentAction(splitRepayment)).toHaveProperty('messageKey', `${key}.invalidSubmission`);
    expect(await submitAlgaPayAdjustmentAction(original)).toMatchObject({
      kind: 'reserved', legs: [{ kind: 'cash', amount: 15000 }],
    });
    const stored = await rows();
    expect(stored.adjustments).toMatchObject([{ mode: 'repayment', discounted_base_minor: '0', tax_minor: '0' }]);
    expect(stored.components).toEqual([]);
    expect(stored.allocations).toEqual([]);
    const remaining = await quoteAlgaPayAdjustmentAction(quoteInput(fixture, 'credit'));
    expect(remaining).toMatchObject({ quote: { capacity: { payment: { remaining: 35000 }, invoice: { remaining: 50000 } } } });
    context.admission.mockResolvedValue({ status: 'evaluated', enabled: false });
    expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.disabled`);
    expect(await rows()).toEqual(stored);
  });

  it('rejects invalid gross, over-precision, inconsistent or zero split legs and stale refund authority', async () => {
    const original = await request();
    const before = await rows();
    const outside = await outsideLedger();
    for (const update of [{ gross: 0 }, { gross: -1 }, { gross: 15000.25 }, { cash: 9000 }, { cash: 0, futureCredit: 15000 }]) {
      expect(await submitAlgaPayAdjustmentAction({ ...original, ...update })).toHaveProperty('messageKey', `${key}.invalidSubmission`);
    }
    const overLimit = {
      ...original, gross: 50001, cash: 45001, futureCredit: 5000,
      selection: { kind: 'lines' as const, lines: [{ lineId: fixture.lineId, kind: 'gross' as const, gross: 50001 }] },
    };
    expect(await submitAlgaPayAdjustmentAction(overLimit)).toHaveProperty('messageKey', `${key}.staleQuote`);
    await tenantDb(db, fixture.tenant).table('algapay_connections').where({ connection_id: fixture.source.connectionId })
      .update({ capabilities: { enabled: { refunds: true }, writer_generation: 2 } });
    expect(await submitAlgaPayAdjustmentAction(original)).toHaveProperty('messageKey', `${key}.refundWriterUnavailable`);
    expect(await rows()).toEqual(before);
    expect(await outsideLedger()).toEqual(outside);
    expectInert();
  });

  it('persists tax, notes and a fractional component that consumes quantity and discount at zero gross', async () => {
    const scoped = tenantDb(db, fixture.tenant);
    const invoice_id = fixture.source.invoiceId;
    const pennyLine = randomUUID();
    await scoped.table('invoices').where({ invoice_id }).update({ subtotal: 46000, tax: 4000 });
    await scoped.table('invoice_charges').where({ invoice_id, item_id: fixture.lineId }).update({
      net_amount: 45999, total_price: 49999, tax_amount: 4000, is_taxable: true,
      tax_treatment: 'taxable', tax_region: 'TEST', tax_rate: '10',
    });
    await scoped.table('invoice_charges').insert([
      {
        tenant: fixture.tenant, invoice_id, item_id: pennyLine, description: 'Discounted item',
        quantity: 1, unit_price: 11, net_amount: 11, total_price: 11, tax_amount: 0,
        is_taxable: false, tax_treatment: 'non_taxable',
      },
      {
        tenant: fixture.tenant, invoice_id, item_id: randomUUID(), description: 'Original discount',
        quantity: 1, unit_price: -10, net_amount: -10, total_price: -10, tax_amount: 0,
        is_discount: true, discount_type: 'fixed', applies_to_item_id: pennyLine,
      },
    ]);
    const input = {
      ...quoteInput(fixture, 'split'),
      staffNotes: 'Original invoice reviewed', clientSafeText: 'Charge corrected',
      selection: { kind: 'lines' as const, lines: [
        { kind: 'gross' as const, gross: 15000, lineId: fixture.lineId },
        { kind: 'quantity' as const, quantity: '0.1', lineId: pennyLine },
      ] },
    };
    const original = await request(input);
    const receipt = await submitAlgaPayAdjustmentAction(original);
    expect(receipt).toMatchObject({ kind: 'reserved' });
    const persisted = await rows();
    expect(persisted.adjustments).toMatchObject([
      { staff_notes: input.staffNotes, client_safe_text: input.clientSafeText, tax_minor: '1200', discount_minor: '1' },
    ]);
    const penny = persisted.components.find(row => row.source_item_id === pennyLine);
    expect(penny).toMatchObject({ quantity: '0.1', gross_minor: '0', discount_minor: '1' });
    expect(persisted.allocations.filter(part => part.component_id === penny?.component_id))
      .toMatchObject([{ gross_minor: '0', discount_minor: '1' }]);
    const taxable = persisted.components.find(row => row.source_item_id === fixture.lineId);
    expect(taxable?.tax_components).toMatchObject([{ taxId: expect.stringContaining('internal:TEST:'), amount: 1200 }]);
    expect(persisted.allocations.filter(part => part.component_id === taxable?.component_id)
      .map(part => Number(part.tax_minor)).sort((a, b) => a - b)).toEqual([400, 800]);
    expect(await submitAlgaPayAdjustmentAction({
      ...original, selection: { ...input.selection, lines: [...input.selection.lines].reverse() },
    })).toEqual(receipt);
    expect(await quoteAlgaPayAdjustmentAction(quoteInput(fixture, 'credit')))
      .toMatchObject({ quote: { capacity: { invoice: { remaining: 35000 } } } });
  });

  it('does not disclose another tenant’s receipt and permits the same key in an independent tenant', async () => {
    const original = await request();
    const receipt = await submitAlgaPayAdjustmentAction(original);
    expect(receipt).toMatchObject({ kind: 'reserved' });
    const other = await db.transaction(async trx => {
      const tenant = await createTenant(trx, 'Independent adjustment tenant');
      return { source: await settlement(trx, tenant), staff: (await staff(trx, tenant, true, true)).user };
    });
    await submissionActor.run(other.staff, async () => {
      expect(await submitAlgaPayAdjustmentAction(original)).toEqual(sourceUnavailable);
      const independent = await request(quoteInput(other.source), original.submissionKey);
      const accepted = await submitAlgaPayAdjustmentAction(independent);
      expect(accepted).toMatchObject({ kind: 'reserved' });
      expect(accepted).not.toEqual(receipt);
      expect((await rows(other.source.tenant)).adjustments).toHaveLength(1);
    });
  });
});
