import { randomUUID } from 'node:crypto';
import type { Knex } from 'knex';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { IUserWithRoles } from '@alga-psa/types';
import { algapayAdjustmentTables, tenantDb } from '@alga-psa/db';
import { hasPermission } from '@alga-psa/auth/rbac';
import {
  createAuthorizationBundle, createBundleAssignment, publishBundleRevision, upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  discoverAlgaPayCollectionsAdjustmentsAction, discoverAlgaPayInvoiceAdjustmentsAction, quoteAlgaPayAdjustmentAction,
} from '@alga-psa/billing/actions/algapayAdjustmentActions';
import { getAlgaPayInvoiceTimelineAction } from '@alga-psa/billing/actions/algapayOperationsActions';
import { adjustmentQuoteInput } from '@alga-psa/billing/services/algapay/adjustmentActionInput';
import {
  ALGAPAY_ADJUSTMENTS_FLAG, authorizeAlgaPayAdjustmentOperation,
} from '@alga-psa/billing/services/algapay/adjustmentAuthorization';
import { quoteAlgaPayAdjustment } from '@alga-psa/billing/services/algapay/adjustmentQuote';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';

const context = vi.hoisted(() => ({
  user: null as IUserWithRoles | null,
  trx: null as Knex.Transaction | null,
  base: vi.fn<(key: string) => Promise<boolean>>(),
  admission: vi.fn<(key: string) => Promise<{ status: 'evaluated' | 'unavailable'; enabled: boolean }>>(),
  connect: vi.fn(),
  dispatch: vi.fn(),
  publish: vi.fn(),
}));

vi.unmock('@alga-psa/auth');
vi.unmock('@alga-psa/auth/rbac');
vi.mock('../../../../packages/auth/src/lib/getCurrentUser', async original => ({
  ...await original<object>(),
  getCurrentUserWithRevocationCheck: async () => context.user,
}));
vi.mock('@alga-psa/core/server', async original => ({
  ...await original<object>(),
  featureFlags: { isEnabled: context.base, evaluate: context.admission },
}));
vi.mock('@alga-psa/db', async original => ({
  ...await original<object>(),
  createTenantKnex: async () => {
    context.connect();
    return { knex: context.trx, tenant: context.user?.tenant };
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

async function settlement(trx: Knex.Transaction, tenant: string) {
  const db = tenantDb(trx, tenant);
  const clientId = await createClient(trx, tenant, `Settlement client ${randomUUID()}`);
  const [{ billing_profile_id: profileId }] = await db.table('client_billing_profiles')
    .insert({ tenant, client_id: clientId, name: 'Original profile' }).returning('billing_profile_id');
  const invoiceId = randomUUID();
  const lineId = randomUUID();
  const connectionId = randomUUID();
  const mappingId = randomUUID();
  const delegationId = randomUUID();
  const paymentId = randomUUID();
  const allocationId = `allocation_${randomUUID()}`;
  const transactionReference = `transaction_${randomUUID()}`;
  const remotePaymentId = `payment_${randomUUID()}`;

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
  await db.table('algapay_connections').insert({ tenant, connection_id: connectionId, installation_ref: connectionId, tenant_ref: tenant });
  await db.table('algapay_merchant_mappings').insert({
    tenant, mapping_id: mappingId, connection_id: connectionId, merchant_ref: mappingId, provider: 'algapay',
  });
  await db.table('algapay_invoice_delegations').insert({
    tenant, delegation_id: delegationId, connection_id: connectionId, mapping_id: mappingId, invoice_id: invoiceId,
    merchant_ref: mappingId, provider: 'algapay',
  });
  await db.table('invoice_payments').insert({
    tenant, invoice_id: invoiceId, payment_id: paymentId, status: 'completed', payment_method: 'algapay', amount: 50000, payment_date: date,
    metadata: {
      algapay_connection_id: connectionId, algapay_delegation_id: delegationId,
      algapay_payment_id: remotePaymentId, algapay_transaction_id: transactionReference, algapay_allocation_id: allocationId,
    },
  });
  await db.table('algapay_transaction_identities').insert({
    tenant, connection_id: connectionId, delegation_id: delegationId, transaction_id: transactionReference,
    transaction_kind: 'payment', amount_minor: 50000, currency_code: 'USD', applied_at: postedAt,
    metadata: { status: 'succeeded', method: 'card', payment_id: remotePaymentId, alga_payment_id: paymentId },
  });
  await db.table('algapay_allocation_identities').insert({
    tenant, connection_id: connectionId, invoice_id: invoiceId, allocation_id: allocationId, transaction_id: transactionReference,
    alga_payment_id: paymentId, amount_minor: 50000, currency_code: 'USD', applied_at: postedAt,
  });
  return { source: { invoiceId, paymentId, allocationId, connectionId }, clientId, profileId, transactionReference, lineId, remotePaymentId, tenant, delegationId };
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

describeDb('AlgaPay adjustment staff action access (T003)', () => {
  let db: Knex;
  let trx: Knex.Transaction;
  let fixture: Settlement;
  let tenant: string;
  let roleId: string;

  async function grant(refund: boolean, credit: boolean, userType: 'internal' | 'client' = 'internal') {
    const scoped = tenantDb(trx, tenant);
    const userId = await createUser(trx, tenant, { user_type: userType });
    roleId = randomUUID();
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
    return context.user = { ...(await scoped.table('users').where({ user_id: userId }).first()), roles };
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
    vi.stubEnv('NEXT_PUBLIC_DISABLE_FEATURE_FLAGS', 'true');
    context.admission.mockClear();
    for (const result of await requestAll(fixture)) expect(result).toHaveProperty('messageKey', `${key}.disabled`);
    expect(context.admission).not.toHaveBeenCalled();
    expect(context.connect).not.toHaveBeenCalled();
  });

  it('rejects unauthenticated requests and portal users with the relevant rights', async () => {
    const results = await Promise.allSettled([...discover(fixture), quoteAlgaPayAdjustmentAction(quoteInput(fixture))]);
    for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { name: 'AuthenticationError' } });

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
          source: fixture.source, method: 'card', settledAt: date.toISOString(),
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
        expect(result).toMatchObject({ kind: 'quoted', quote: { mode } });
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
