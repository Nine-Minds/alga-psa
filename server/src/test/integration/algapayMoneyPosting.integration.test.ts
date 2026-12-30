import {
  createAlgaPayExternalReferenceResolver, deriveAlgaPayCustomerRef, deriveAlgaPayInvoiceExternalRef,
} from '@alga-psa/billing/services/algapay/publishPolicy';
import { resolveInvoiceCollectionOwner } from '@alga-psa/billing/services/invoiceCollectionOwner';
import { inspectAlgaPayAdjustmentSettlements, calculateSettlementCapacity } from '@alga-psa/billing/services/algapay/adjustmentQuote';
import '../../../test-utils/nextApiMock';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { AutopayService } from '../../../../ee/server/src/lib/payments/AutopayService';
import { StripePaymentProvider } from '../../../../ee/server/src/lib/payments/StripePaymentProvider';
import { startInvoiceAutopay as kickoffTemporalAutopay } from '../../../../ee/server/src/lib/temporal/invoiceAutopay';
import { chargeInvoiceWithAutopayNow, startInvoiceAutopay } from '@alga-psa/billing/services/autopayBridge';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import knex, { type Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import {
  AlgaPayClient,
  ALGAPAY_SCHEMA_VERSION,
  type AlgaPayEventEnvelope,
  type AlgaPayRetryConfig,
  type CreatePaymentRequestRequest,
  type Payment,
  type Refund,
} from '@alga-psa/shared/lib/algapay';
import {
  AlgaPayConnectionService,
  AlgaPaySyncEngine,
  algaPayCredentialsSecretName,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  guardAlgaPayDelegatedInvoiceMutationInTx,
  hasAlgaPayPendingPayment,
  lookupAlgaPayInvoiceHostedLink,
  pinInvoiceDelegation,
  registerAlgaPayMoneyPostingHandlers,
  registerAlgaPayRefundHandlers,
  getAlgaPayInvoiceTimeline,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { algapayAdjustmentTables, runWithTenant } from '@alga-psa/db';
import type { IUserWithRoles } from '@alga-psa/types';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/actions/creditActions';
import { releaseAlgaPayRepayment } from '@alga-psa/billing/services/algapay/repaymentCollection';
import { registerAlgaPayDelegationMutationHandlers } from '@alga-psa/billing/services/algapay/delegationMutationHandlers';
import { registerAlgaPayDeliveryHandlers } from '@alga-psa/billing/services/algapay/deliveryHandlers';
import { evaluateAlgaPayConfirmationPreconditions, registerAlgaPayConfirmationHandlers } from '@alga-psa/billing/services/algapay/confirmationHandlers';
import { getAlgaPayInvoiceEmailCollection, verifyDirectDelegatedCollection } from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { computeBalanceDue } from '@alga-psa/billing/lib/balanceDue';
import { issueRefundCredit } from '@alga-psa/billing/services/algapay/issueRefundCredit';
import { describeInvoicePaymentSources } from '@alga-psa/billing/lib/payments/paymentSources';
import { findLocalVoidBlocker } from '@alga-psa/billing/lib/invoiceVoidCore';
import { SyncMappingLedger } from '@alga-psa/billing/services/accountingSync/syncMappingLedger';
import { SyncOperationsRepository } from '@alga-psa/billing/services/accountingSync/syncOperationsRepository';
import { drainRecordPaymentOps } from '@alga-psa/billing/services/accountingSync/paymentPushApplier';
import { applyExternalPaymentChange } from '@alga-psa/billing/services/accountingSync/paymentApplier';
import type { AccountingSyncCycleStats } from '@alga-psa/billing/services/accountingSync/accountingSync.types';
import type { SyncExceptionService } from '@alga-psa/billing/services/accountingSync/syncExceptions.types';
import type { AccountingExportAdapter } from '@alga-psa/types';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * Migrated Pro PostgreSQL + S1 AlgaPay sandbox simulator integration tests for Slice S11
 * (plan pl-9b55ce36, feature F011, test T007).
 *
 * Proves:
 *  - T007 full scenario:
 *    1. Replay duplicate payment events (`payment.processing` -> `payment.succeeded`, plus
 *       duplicate `payment.succeeded` across different `event_id`s with same `transaction_id` +
 *       `allocation_id`) -> exactly one gross `invoice_payments` row, one processing fee record,
 *       and one `PAYMENT_RECORDED` + `PAYMENT_APPLIED` workflow emission.
 *    2. Accounting sync export + QBO echo suppression (exact SyncToken, bumped SyncToken, and
 *       21-char truncated reference echo) with zero duplicate AR rows, zero false outside-payment
 *       mismatches, and `'algapay'` payment source preservation.
 *    3. Restore / missing-range recovery via paginated `GET /v1/snapshot` after `410 cursor_expired`,
 *       recovering missed settled payments and reversals once without duplicating already-posted ones.
 *    4. Partial refund (`refund.succeeded`) followed by late ACH return (`payment.returned` with
 *       return fee): verifies gross balances, separate processing + return fees, immutable original
 *       `invoice_payments` row, offsetting reversal rows naming `original_transaction_id`, single
 *       workflow emissions (`PAYMENT_REFUNDED`, `PAYMENT_REVERSED`), and reconciliation history.
 *  - Pending ACH suppression (`collection_pending`) and recovery on `payment.failed`.
 *  - `refund.failed`, `dispute.opened`, `dispute.resolved` (`won` and `lost`), `payout.paid`, `payout.failed`.
 *  - Conflict quarantine: wrong currency, unknown/mismatched identity (including missing
 *    `original_transaction_id`), overpayment, and completed payment on a voided (`cancelled`) invoice
 *    (preserved in AR while keeping lifecycle status and recording durable discrepancy + history).
 *  - Transaction rollback safety (zero post-commit workflow events or sync pushes on DB rollback).
 *
 * Run: npx vitest run --root server src/test/integration/algapayMoneyPosting.integration.test.ts
 */

vi.unmock('@alga-psa/auth/rbac');
vi.mock('@alga-psa/db', async importOriginal => ({
  ...await importOriginal<object>(),
  createTenantKnex: async () => ({ knex: db }),
  getConnection: async () => db,
}));
vi.mock('@enterprise/lib/payments', async () => ({
  SavedPaymentMethodService: undefined,
  AutopayService: (await import('../../../../ee/server/src/lib/payments/AutopayService')).AutopayService,
}));
vi.mock('../../../../ee/server/src/lib/temporal/invoiceAutopay', () => ({
  startInvoiceAutopay: vi.fn(async () => undefined),
  signalInvoiceAutopay: vi.fn(async () => true),
  signalProfileAutopayChanged: vi.fn(),
}));
vi.mock('@alga-psa/core/server', async importOriginal => ({
  ...await importOriginal<object>(),
  featureFlagsAreDisabled: () => false,
  featureFlags: {
    isEnabled: async (key: string) => key === 'alga-pay',
    evaluate: async () => ({ status: 'evaluated', enabled: true }),
  },
}));

const publishedWorkflowEvents: Array<{
  eventType: string;
  payload: Record<string, unknown>;
  ctx: Record<string, unknown>;
  idempotencyKey?: string;
}> = [];

const connectedQboByTenant = new Map<string, string>();

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishWorkflowEvent: vi.fn(async (event: any) => {
    publishedWorkflowEvents.push(event);
    return { published: true };
  }),
}));

vi.mock('@alga-psa/billing/services/accountingSync/connectedAccountingIntegration', () => ({
  resolveConnectedAccountingIntegration: vi.fn(async (_knex: unknown, tenantId: string) => {
    const realm = connectedQboByTenant.get(tenantId);
    if (!realm) return null;
    return { adapterType: 'quickbooks_online', targetRealm: realm };
  }),
}));

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_money_test_${randomUUID().replaceAll('-', '')}`;
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 'money-posting-integration-install',
};

async function control<T = any>(path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(`${controlUrl}/control/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as { ok: boolean; result?: T; error?: string };
  if (!json.ok) throw new Error(`control ${path}: ${json.error}`);
  return json.result as T;
}

function memorySecrets() {
  const data = new Map<string, string>();
  const store: AlgaPaySecretStore = {
    get: async (t, n) => data.get(`${t}/${n}`),
    set: async (t, n, v) => void data.set(`${t}/${n}`, v),
    delete: async (t, n) => void data.delete(`${t}/${n}`),
  };
  return { store, data };
}

async function createInvoice(
  tenant: string,
  options: { totalAmount?: number; status?: string; currencyCode?: string } = {},
): Promise<{ invoiceId: string; clientId: string }> {
  const clientId = await createClient(db, tenant, `Money client ${randomUUID().slice(0, 6)}`);
  const invoiceId = randomUUID();
  await db('invoices').insert({
    tenant,
    invoice_id: invoiceId,
    invoice_number: `INV-${invoiceId.slice(0, 8)}`,
    invoice_date: host.clock.now(),
    due_date: host.clock.now(),
    finalized_at: host.clock.now(),
    total_amount: options.totalAmount ?? 345000,
    credit_applied: 0,
    status: options.status ?? 'sent',
    client_id: clientId,
    currency_code: options.currencyCode ?? 'USD',
  });
  return { invoiceId, clientId };
}

function makePaymentRequestBody(
  externalReference: string,
  overrides: Partial<CreatePaymentRequestRequest> = {},
): CreatePaymentRequestRequest {
  return {
    external_reference: externalReference,
    revision: 1,
    customer_reference: `cust_${externalReference.slice(0, 8)}`,
    display_reference: `INV-${externalReference.slice(0, 8)}`,
    amount: 345000,
    currency: 'USD',
    due_date: '2027-01-15',
    time_zone: 'America/New_York',
    allowed_methods: ['ach_debit', 'card'],
    collection: {
      mode: 'manual',
      authority_until: new Date(host.clock.now().getTime() + 24 * 60 * 60 * 1000).toISOString(),
    },
    delivery: {
      original: 'psa',
      reminders: 'algapay',
      receipts: 'psa',
    },
    ...overrides,
  };
}

function createEmptySyncStats(): AccountingSyncCycleStats {
  return {
    opsProcessed: 0,
    opsFailed: 0,
    paymentsApplied: 0,
    paymentsReversed: 0,
    paymentsSkipped: 0,
    unmappedIgnored: 0,
    exceptionsCreated: 0,
    creditsApplied: 0,
    creditsReversed: 0,
    creditsSkipped: 0,
    voidsApplied: 0,
    voidsSkipped: 0,
    invoicesPulled: 0,
  };
}

function createRecordingExceptionService() {
  const recorded: Array<Record<string, unknown>> = [];
  const service: SyncExceptionService = {
    createOrUpdate: vi.fn(async (input: any) => {
      recorded.push(input);
      return { id: randomUUID(), created: true };
    }),
    resolveByEntity: vi.fn(async () => 0),
  } as unknown as SyncExceptionService;
  return { service, recorded };
}

describeDb('AlgaPay S11 money posting, fees, pending ACH, echo suppression & snapshot repair (T007)', () => {
  const secrets = memorySecrets();
  let connService: AlgaPayConnectionService;
  let syncStore: ReturnType<typeof createKnexAlgaPaySyncStore>;
  const prevEdition = process.env.EDITION;

  function makeClientFactory() {
    return (
      accessToken?: string,
      opts?: { writerGeneration?: number; retry?: AlgaPayRetryConfig },
    ) =>
      new AlgaPayClient({
        environment: 'sandbox',
        baseUrl: apiBaseUrl,
        accessToken,
        writerGeneration: opts?.writerGeneration,
        clock: () => host.clock.now(),
        sleep: async () => undefined,
        retry: { maxAttempts: 1, timeoutMs: 5_000, ...(opts?.retry ?? {}) },
      });
  }

  function makeMoneyEngine(
    extra: Partial<ConstructorParameters<typeof AlgaPaySyncEngine>[0]> = {},
  ) {
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    return new AlgaPaySyncEngine({
      store: syncStore,
      secrets: secrets.store,
      config: CONFIG,
      registry,
      clock: () => host.clock.now(),
      rng: () => 0.5,
      clientFactory: makeClientFactory(),
      ...extra,
    });
  }

  async function connectTenant(tenant: string): Promise<{
    connectionId: string;
    remoteConnectionId: string;
    accessToken: string;
  }> {
    const started = await connService.start(tenant);
    const connId = started.view.connectionId;
    const handle = await readAlgaPayPollHandle(secrets.store, tenant, connId);
    await control('algapay/actions/approve-onboarding', { pollHandle: handle });
    await connService.poll(tenant, connId);
    const row = await db('algapay_connections')
      .where({ tenant, connection_id: connId })
      .first();
    const rawCreds = (await secrets.store.get(tenant, algaPayCredentialsSecretName(connId)))!;
    const creds = JSON.parse(rawCreds) as { access_token: string };
    return {
      connectionId: connId,
      remoteConnectionId: row.capabilities.remote_connection_id as string,
      accessToken: creds.access_token,
    };
  }

  async function publishDelegatedInvoice(params: {
    tenant: string;
    connectionId: string;
    accessToken: string;
    invoiceId: string;
    amount?: number;
    currency?: string;
    repaymentProfile?: { profileId: string; clientId: string };
  }): Promise<{ delegationId: string; requestId: string }> {
    const amount = params.amount ?? 345000;
    const currency = params.currency ?? 'USD';
    const pinned = await pinInvoiceDelegation(syncStore, CONFIG, {
      tenant: params.tenant,
      invoiceId: params.invoiceId,
      state: 'open',
      effectiveAmountMinor: amount,
    });
    const client = makeClientFactory()(params.accessToken, { writerGeneration: 1 });
    const req = await client.createPaymentRequest(
      makePaymentRequestBody(params.invoiceId, {
        amount, currency,
        ...(params.repaymentProfile ? {
          external_reference: deriveAlgaPayInvoiceExternalRef(CONFIG, params.tenant, params.invoiceId),
          customer_reference: deriveAlgaPayCustomerRef(CONFIG, params.tenant, {
            billingProfileId: params.repaymentProfile.profileId, clientId: params.repaymentProfile.clientId,
          }),
        } : {}),
      }),
      { idempotencyKey: `pub_${params.invoiceId}` },
    );
    await db('algapay_invoice_delegations')
      .where({ tenant: params.tenant, delegation_id: pinned.delegation.delegation_id })
      .update({
        remote_request_id: req.request_id,
        hosted_url: req.hosted_url,
        state: 'open',
        revision: req.revision,
        authority_expires_at: new Date(req.collection.authority_until),
        effective_amount_minor: amount,
      });
    return { delegationId: pinned.delegation.delegation_id, requestId: req.request_id };
  }

  beforeAll(async () => {
    process.env.EDITION = 'ee';
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    host = new EmulatorHost({
      emulators: [algapay],
      controlPort: 0,
      ports: { algapay: 0 },
      seed: 111,
    });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;
    syncStore = createKnexAlgaPaySyncStore(db, () => host.clock.now());
    connService = new AlgaPayConnectionService({
      store: createKnexAlgaPayConnectionStore(db, () => host.clock.now()),
      secrets: secrets.store,
      config: CONFIG,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory(),
    });
  }, 180_000);

  beforeEach(async () => {
    publishedWorkflowEvents.length = 0;
    connectedQboByTenant.clear();
    host.clock.resetOffset();
    await control('algapay/faults/lost-response/disarm').catch(() => undefined);
    await control('algapay/faults/operation-fault/disarm').catch(() => undefined);
    await control('algapay/faults/event-anomaly/disarm').catch(() => undefined);
  });

  afterAll(async () => {
    process.env.EDITION = prevEdition;
    await host?.stop();
    await db?.destroy();
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
        database: 'postgres',
      },
      pool: { min: 0, max: 1 },
    });
    try {
      await admin.raw('DROP DATABASE IF EXISTS ??', [databaseName]);
    } finally {
      await admin.destroy();
    }
  });

  async function adjustmentFixture(
    paid: number, amount: number, mode: 'refund' | 'repayment' | 'split', requestAmount = paid,
  ) {
    const tenant = await createTenant(db, 'S13 refund');
    const connection = await connectTenant(tenant);
    const { connectionId, remoteConnectionId, accessToken } = connection;
    const { invoiceId, clientId } = await createInvoice(tenant, { totalAmount: 50000 });
    const actor = await createUser(db, tenant);
    const [{ billing_profile_id: profileId }] = await db('client_billing_profiles')
      .insert({ tenant, client_id: clientId, name: 'Original profile', is_default: true }).returning('billing_profile_id');
    await db('invoices').where({ tenant, invoice_id: invoiceId })
      .update({ billing_profile_id: profileId, invoice_type: 'standard', subtotal: 45000, tax: 5000 });
    const [{ item_id: itemId }] = await db('invoice_charges').insert({
      tenant, invoice_id: invoiceId, description: 'Original service', quantity: 1,
      unit_price: 45000, net_amount: 45000, tax_amount: 5000, total_price: 50000, tax_treatment: 'taxable',
    }).returning('item_id');
    const { requestId, delegationId } = await publishDelegatedInvoice({
      tenant, connectionId, accessToken, invoiceId, amount: requestAmount,
      ...(mode === 'repayment' ? { repaymentProfile: { profileId, clientId } } : {}),
    });
    const checkout = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId, requestId, method: 'card', amount: paid,
    });
    const { payment } = await control<{ payment: Payment }>('algapay/actions/complete-collection-attempt', {
      connectionId: remoteConnectionId, attemptId: checkout.attempt.attempt_id,
    });
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    if (mode === 'repayment') {
      registerAlgaPayDelegationMutationHandlers(registry);
      registerAlgaPayDeliveryHandlers(registry);
      registerAlgaPayConfirmationHandlers(registry);
    }
    const releaseFaults: {
      get?: (remote: Awaited<ReturnType<AlgaPayClient['getPaymentRequest']>>) =>
        Awaited<ReturnType<AlgaPayClient['getPaymentRequest']>>;
      create?: (remote: Awaited<ReturnType<AlgaPayClient['createPaymentRequest']>>) =>
        Awaited<ReturnType<AlgaPayClient['createPaymentRequest']>>;
    } = {};
    const externalReferenceResolver = mode === 'repayment' ? createAlgaPayExternalReferenceResolver(CONFIG) : undefined;
    const engine = makeMoneyEngine({
      registry, isCollectionEnabled: async () => true, externalReferenceResolver,
      clientFactory: (token, options) => {
        const client = makeClientFactory()(token, options);
        const get = client.getPaymentRequest.bind(client);
        const create = client.createPaymentRequest.bind(client);
        client.getPaymentRequest = async (...args) => {
          const response = await get(...args);
          return releaseFaults.get?.(response) ?? response;
        };
        client.createPaymentRequest = async (...args) => {
          const response = await create(...args);
          return releaseFaults.create?.(response) ?? response;
        };
        return client;
      },
    });
    await engine.pollEvents(tenant, connectionId);

    const source = await db('invoice_payments').where({ tenant, invoice_id: invoiceId }).first();
    const sourceAllocation = await db('algapay_allocation_identities')
      .where({ tenant, connection_id: connectionId, allocation_id: payment.allocation_id }).first();
    expect(Number(source.amount)).toBe(paid);
    expect(sourceAllocation.alga_payment_id).toBe(source.payment_id);

    const ledger = algapayAdjustmentTables(db, tenant);
    const credit = mode === 'split' ? 5000 : 0;
    const gross = amount + credit;
    const amounts = (value: number) => ({
      gross_minor: value,
      discounted_base_minor: value * 0.9,
      tax_minor: value * 0.1,
      discount_minor: value * 0.05,
    });
    const componentMoney = (value: number) => ({
      ...amounts(value),
      tax_components: [{ taxId: 'original_sales_tax', amount: value * 0.1 }],
      accounting_dimensions: {},
    });
    const [adjustment] = await ledger.adjustments().insert({
      ...amounts(gross),
      ...(mode === 'repayment' ? { discounted_base_minor: 0, tax_minor: 0, discount_minor: 0 } : {}),
      connection_id: connectionId, source_invoice_id: invoiceId, source_payment_id: source.payment_id,
      source_transaction_id: payment.transaction_id, source_allocation_id: payment.allocation_id,
      client_id: clientId, billing_profile_id: profileId, currency_code: 'USD', mode,
      actor_user_id: actor, reason: 'Synthetic adjustment', cash_minor: amount, credit_minor: credit,
      submission_key: randomUUID(), payload_fingerprint: 'test', quote_version: 'test',
    });
    const adjustment_id = adjustment.adjustment_id;
    const legData = { adjustment_id, connection_id: connectionId, billing_profile_id: profileId };
    const [leg] = await ledger.legs().insert({ ...legData, kind: 'cash', reserved_minor: amount });
    const creditLeg = credit ? (await ledger.legs().insert({ ...legData, kind: 'credit', reserved_minor: credit }))[0] : null;
    if (mode !== 'repayment') {
      const [component] = await ledger.components().insert({
        ...componentMoney(gross),
        adjustment_id, source_invoice_id: invoiceId, source_item_id: itemId, quantity: 1,
      });
      await ledger.componentAllocations().insert([
        { ...componentMoney(amount), adjustment_id, component_id: component.component_id, leg_id: leg.leg_id },
        ...(creditLeg ? [{
          ...componentMoney(credit), adjustment_id, component_id: component.component_id, leg_id: creditLeg.leg_id,
        }] : []),
      ]);
    }

    const payload = {
      version: 1, invoice_id: invoiceId, payment_id: payment.payment_id,
      original_transaction_id: payment.transaction_id, amount, currency: 'USD',
      reason: adjustment.reason, initiator_reference: leg.leg_id,
    };
    const { command } = await syncStore.connectionTransaction(tenant, connectionId, tx => tx.insertCommand(tenant, {
      connectionId, delegationId, operation: 'refund.create', idempotencyKey: leg.leg_id, payload,
    }));
    const [attempt] = await ledger.attempts().insert({
      adjustment_id, leg_id: leg.leg_id, connection_id: connectionId,
      attempt_number: 1, command_id: command.command_id,
    });
    const issuance = creditLeg ? await (async () => {
      const [creditAttempt] = await ledger.attempts().insert({
        adjustment_id, leg_id: creditLeg.leg_id, connection_id: connectionId, attempt_number: 1,
      });
      return issueRefundCredit(db, {
        tenant, adjustmentId: adjustment_id, legId: creditLeg.leg_id, attemptId: creditAttempt.attempt_id,
      });
    })() : null;

    // An already available credit for the same customer/profile must survive untouched.
    const [grant] = await db('transactions').insert({
      tenant, client_id: clientId, billing_profile_id: profileId, currency_code: 'USD',
      amount: 1234, type: 'credit_issuance', status: 'completed',
    }).returning('transaction_id');
    await db('credit_tracking').insert({
      tenant, client_id: clientId, billing_profile_id: profileId, currency_code: 'USD',
      transaction_id: grant.transaction_id, amount: 1234, remaining_amount: 1234,
    });
    const originalCredit = await credits();

    function credits() {
      return db('credit_tracking').where({ tenant, client_id: clientId }).orderBy('credit_id');
    }
    const commandQuery = () => db('algapay_command_outbox').where({ tenant, command_id: command.command_id });
    const ack = (refund: Refund) => commandQuery().update({
      status: 'succeeded',
      payload: { ...payload, remote_refund_id: refund.refund_id, remote_transaction_id: refund.transaction_id,
        remote_allocation_id: refund.allocation_id, remote_external_reference: refund.external_reference, remote_request_id: refund.request_id },
    });
    async function providerRefund({ refundAmount = amount, idempotencyKey = leg.leg_id } = {}) {
      return makeClientFactory()(accessToken, { writerGeneration: 1 }).createRefund({
        payment_id: payment.payment_id, amount: refundAmount, currency: 'USD',
        reason: adjustment.reason,
        ...(idempotencyKey === leg.leg_id ? { initiator_reference: leg.leg_id } : {}),
      }, { idempotencyKey });
    }
    let syntheticSequence = 9000;
    async function deliver(
      refund: Omit<Refund, 'external_reference' | 'request_id'> & { external_reference: string | null; request_id: string | null },
      status: 'succeeded' | 'failed' = 'succeeded',
      route = { tenant, connectionId },
    ) {
      const event: AlgaPayEventEnvelope = {
        event_id: randomUUID(), sequence: ++syntheticSequence, schema_version: ALGAPAY_SCHEMA_VERSION, revision: 1,
        occurred_at: host.clock.now().toISOString(), type: `refund.${status}`,
        request_id: refund.request_id, external_reference: refund.external_reference,
        payload: {
          refund_id: refund.refund_id, transaction_id: refund.transaction_id, allocation_id: refund.allocation_id,
          original_transaction_id: refund.original_transaction_id, payment_id: refund.payment_id,
          amount: refund.amount, currency: refund.currency, reason: refund.reason, status,
        },
      };
      const callbacks: Array<() => Promise<void>> = [];
      const outcome = await syncStore.connectionTransaction(route.tenant, route.connectionId, async tx => {
        await tx.insertEventInbox(route.tenant, {
          connection_id: route.connectionId, event_id: event.event_id, sequence: event.sequence,
          schema_version: 1, event_type: event.type, external_reference: event.external_reference,
          request_id: event.request_id, request_revision: event.revision,
          occurred_at: new Date(event.occurred_at), payload: event.payload, status: 'received', applied_at: null,
        });
        const result = await registry.resolveEventHandler(event.type)!({
          ...route, event, tx, clock: () => host.clock.now(), externalReferenceResolver,
          onAfterCommit: callback => { callbacks.push(callback); },
        });
        if (result && result.status !== 'ignored') {
          await tx.updateEventInboxStatus(
            route.tenant, route.connectionId, event.event_id, result.status,
            result.status === 'applied' ? host.clock.now() : null,
          );
        }
        return result;
      });
      for (const callback of callbacks) await callback();
      return outcome;
    }
    const payments = () => db('invoice_payments').where({ tenant, invoice_id: invoiceId });
    const effects = () => ledger.effects().findMany({ leg_id: leg.leg_id });
    const invoice = () => db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    const cashCommands = () => db('algapay_command_outbox').where({ tenant, connection_id: connectionId, operation: 'refund.create' });
    return {
      tenant, connectionId, invoiceId, clientId, profileId, delegationId, source, sourceAllocation, engine, issuance,
      ledger, leg, attempt, commandQuery, ack, providerRefund, deliver, payments, effects, invoice, cashCommands,
      credits, originalCredit, adjustment, actor, requestId, remoteConnectionId, accessToken, releaseFaults,
    };
  }

  it('keeps a first refund parked for ambiguous acknowledgment reserved when money evidence arrives', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    const refund = await f.providerRefund();
    await f.commandQuery().update({
      status: 'failed', attempt_count: 0, last_error_code: 'refund_ack_identity_conflict',
    });

    await expect(f.deliver(refund)).resolves.toEqual({ status: 'ignored' });
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);

    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'reserved' });
    expect(await db('algapay_transaction_identities').where({
      tenant: f.tenant, transaction_id: refund.transaction_id,
    }).first()).toMatchObject({ transaction_kind: 'refund_awaiting_identity', applied_at: null });
    expect(await f.cashCommands()).toHaveLength(1);
  });

  it('defers an in-flight refund with no envelope route until acknowledgment and snapshot recovery', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    await f.commandQuery().update({ status: 'in_flight' });
    const refund = await f.providerRefund();

    await expect(f.deliver({ ...refund, request_id: null, external_reference: null })).resolves.toEqual({ status: 'ignored' });
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    expect(Number((await f.invoice()).credit_applied)).toBe(0);
    expect(await db('algapay_transaction_identities').where({
      tenant: f.tenant, transaction_id: refund.transaction_id,
    }).first()).toMatchObject({
      delegation_id: f.delegationId, transaction_kind: 'refund_awaiting_identity', applied_at: null,
    });
    await f.commandQuery().update({ status: 'pending', next_attempt_at: host.clock.now() });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(1);
    expect((await f.commandQuery().first()).payload.remote_refund_id).toBe(refund.refund_id);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);

    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);

    expect((await f.effects()).map(effect => effect.effect_kind).sort()).toEqual(['cash_reversal', 'consumed_adjustment']);
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, 50000]);
    const invoice = await f.invoice();
    expect(invoice.status).toBe('paid');
    expect(Number(invoice.credit_applied)).toBe(10000);
    expect(await f.cashCommands()).toHaveLength(1);
  });

  it('quarantines supplied envelope identities that contradict the in-flight refund settlement', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    await f.commandQuery().update({ status: 'in_flight' });
    const refund = await f.providerRefund();

    await expect(f.deliver({ ...refund, request_id: 'different_request', external_reference: null }))
      .resolves.toMatchObject({ status: 'quarantined', discrepancyCode: 'refund_identity_conflict' });
    await expect(f.deliver({ ...refund, external_reference: 'different_invoice' }))
      .resolves.toMatchObject({ status: 'quarantined', discrepancyCode: 'refund_identity_conflict' });
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.effects()).toEqual([]);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'reserved' });
  });

  it('posts a genuinely unmatched refund with no envelope route through the legacy path', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    await f.commandQuery().update({ status: 'in_flight' });
    const refund = await f.providerRefund({ refundAmount: 5000, idempotencyKey: randomUUID() });

    await expect(f.deliver({ ...refund, request_id: null, external_reference: null })).resolves.toEqual({ status: 'applied' });
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-5000, 50000]);
    expect(await f.effects()).toEqual([]);
    expect(Number((await f.invoice()).credit_applied)).toBe(0);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'reserved' });
  });

  it('recovers the refund pair when a snapshot supplies a missing event external reference', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    await f.commandQuery().update({ status: 'in_flight' });
    const refund = await f.providerRefund();
    await expect(f.deliver({ ...refund, external_reference: null })).resolves.toEqual({ status: 'ignored' });
    expect(await f.effects()).toEqual([]);
    await f.ack(refund);

    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);

    expect((await f.effects()).map(effect => effect.effect_kind).sort()).toEqual(['cash_reversal', 'consumed_adjustment']);
    expect((await f.payments()).map(row => Number(row.amount)).sort((a, b) => a - b)).toEqual([-10000, 50000]);
    const invoice = await f.invoice();
    expect(invoice.status).toBe('paid');
    expect(Number(invoice.credit_applied)).toBe(10000);
    expect(await f.cashCommands()).toHaveLength(1);
  });

  it('quarantines a deferred refund ID that contradicts the acknowledgment during snapshot recovery', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    await f.commandQuery().update({ status: 'in_flight' });
    const refund = await f.providerRefund();
    await expect(f.deliver({ ...refund, refund_id: 'different_refund' })).resolves.toEqual({ status: 'ignored' });
    await f.ack(refund);

    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);

    expect(await f.effects()).toEqual([]);
    expect(await f.payments()).toEqual([f.source]);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'reserved' });
    expect(await db('algapay_reconciliation_discrepancies').where({
      tenant: f.tenant, connection_id: f.connectionId, dedupe_key: `refund_identity:${refund.transaction_id}`,
    }).first()).toMatchObject({ conflict_kind: 'identity' });
    expect(await f.cashCommands()).toHaveLength(1);
  });

  async function grantRepaymentRelease(tenant: string, userId: string) {
    const roleId = randomUUID();
    await db('roles').insert({ tenant, role_id: roleId, role_name: roleId, msp: true, client: false });
    await db('user_roles').insert({ tenant, user_id: userId, role_id: roleId });
    const permission = await db('permissions').where({ tenant, resource: 'algapay', action: 'refund' }).first()
      ?? (await db('permissions').insert({
        tenant, permission_id: randomUUID(), resource: 'algapay', action: 'refund', msp: true, client: false,
      }).returning('*'))[0];
    await db('role_permissions').insert({ tenant, role_id: roleId, permission_id: permission.permission_id });
  }

  async function enableDirectMandate(f: Awaited<ReturnType<typeof adjustmentFixture>>) {
    // Use the real EE table definitions on this suite's isolated migrated database.
    const migration = createRequire(import.meta.url);
    await migration('../../../../ee/server/migrations/20251124120000_create_payment_provider_tables.cjs').up(db);
    await migration('../../../../ee/server/migrations/20260926091000_create_autopay_tables.cjs').up(db);
    const tenant = f.tenant;
    const [{ payment_method_id }] = await db('payment_methods').insert({
      tenant, client_id: f.clientId, billing_profile_id: f.profileId, type: 'credit_card',
      last4: '4242', provider_type: 'stripe', external_payment_method_id: 'pm_s19_fixture',
      external_customer_id: 'cus_s19_fixture', status: 'active',
    }).returning('payment_method_id');
    await db('payment_provider_configs').insert({
      tenant, provider_type: 'stripe', is_enabled: true, settings: { autopayEnabled: true },
    });
    await db('billing_profile_autopay').insert({
      tenant, client_id: f.clientId, billing_profile_id: f.profileId, is_enabled: true, payment_method_id,
    });
    const service = await AutopayService.create(tenant);
    const provider = vi.spyOn(StripePaymentProvider.prototype, 'chargeSavedPaymentMethod')
      .mockResolvedValue({ status: 'processing', paymentIntentId: 'pi_s19_fixture' });
    const attempts = () => db('invoice_autopay_attempts').where({ tenant, invoice_id: f.invoiceId });
    return {
      provider,
      async expectBlocked() {
        vi.mocked(kickoffTemporalAutopay).mockClear();
        await startInvoiceAutopay(db, tenant, f.invoiceId);
        expect(await chargeInvoiceWithAutopayNow(tenant, f.invoiceId)).toBe(false);
        await AutopayService.startInvoiceAutopay(tenant, f.invoiceId);
        expect(await AutopayService.chargeInvoiceNow(tenant, f.invoiceId)).toBe(false);
        expect(kickoffTemporalAutopay).not.toHaveBeenCalled();
        expect(await service.prepareInvoiceAutopay(f.invoiceId)).toEqual({ status: 'skip', reason: 'not_direct_owner' });
        expect(await attempts().whereIn('status', ['scheduled', 'processing'])).toHaveLength(0);

        // A job queued before the hold may still reach a worker.
        const attemptId = randomUUID();
        await attempts().insert({
          tenant, invoice_id: f.invoiceId, attempt_id: attemptId, billing_profile_id: f.profileId,
          payment_method_id, attempt_number: 1, scheduled_for: new Date(), status: 'scheduled',
          amount: 50000, currency: 'USD', provider_type: 'stripe', idempotency_key: attemptId,
        });
        expect(await service.executeAttempt(attemptId)).toEqual({ status: 'cancelled', reason: 'not_direct_owner' });
        expect(await attempts().where({ attempt_id: attemptId }).first()).toMatchObject({
          status: 'cancelled', payment_intent_id: null,
        });
        expect(await service.createRetryAttempt(attemptId, new Date().toISOString())).toEqual({ status: 'skip' });
        expect(await attempts().whereIn('status', ['scheduled', 'processing'])).toHaveLength(0);
        expect(provider).not.toHaveBeenCalled();
      },
      async expectOrdinaryAutopay() {
        const ordinary = await createInvoice(tenant, { totalAmount: 50000 });
        await db('invoices').where({ tenant, invoice_id: ordinary.invoiceId }).update({
          client_id: f.clientId, billing_profile_id: f.profileId,
        });
        vi.mocked(kickoffTemporalAutopay).mockClear();
        await startInvoiceAutopay(db, tenant, ordinary.invoiceId);
        expect(kickoffTemporalAutopay).toHaveBeenCalledWith(tenant, ordinary.invoiceId);
        const scheduled = await service.prepareInvoiceAutopay(ordinary.invoiceId);
        if (!('attemptId' in scheduled)) throw new Error(`Expected ordinary autopay schedule, got ${scheduled.reason}`);
        expect(await db('invoice_autopay_attempts').where({ tenant, attempt_id: scheduled.attemptId }).first())
          .toMatchObject({ status: 'scheduled', amount: 50000 });
        expect(await service.executeAttempt(scheduled.attemptId)).toMatchObject({ status: 'processing' });
        expect(provider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          attemptId: scheduled.attemptId, amount: 50000,
        }), expect.any(Function));
      },
    };
  }

  it.each([
    { paid: 50000, amount: 50000, mode: 'refund', net: 0, offset: 50000, due: 0, scheduler: '' },
    { paid: 50000, amount: 10000, mode: 'refund', net: 40000, offset: 10000, due: 0, scheduler: '' },
    { paid: 30000, amount: 10000, mode: 'refund', net: 20000, offset: 10000, due: 20000, scheduler: '' },
    { paid: 50000, amount: 7500, mode: 'repayment', net: 42500, offset: 0, due: 7500, scheduler: '' },
    { paid: 50000, amount: 50000, mode: 'repayment', net: 0, offset: 0, due: 50000, scheduler: 'enabled-mandate scheduler' },
    { paid: 30000, amount: 10000, mode: 'repayment', net: 20000, offset: 0, due: 30000, scheduler: '' },
  ] as const)('T014/T021 $mode $amount out of $paid paid leaves $due due $scheduler', async ({ paid, amount, mode, net, offset, due, scheduler }) => {
    const f = await adjustmentFixture(paid, amount, mode);
    const { tenant, connectionId, invoiceId } = f;
    const lines = () => db('invoice_charges').where({ tenant, invoice_id: invoiceId }).orderBy('item_id');
    const originalLines = await lines();
    const refund = await f.providerRefund();
    await f.ack(refund);

    if (paid === 30000) {
      // Snapshot carries its own reversal ID, distinct from the event's refund ID.
      await f.engine.repairFromSnapshot(tenant, connectionId);
    } else if (amount !== 10000) {
      await f.engine.pollEvents(tenant, connectionId);
    }
    const [first, duplicate] = await Promise.all([f.deliver(refund), f.deliver(refund)]);
    expect(first).toEqual({ status: 'applied' });
    expect(duplicate).toEqual(first);
    await f.engine.repairFromSnapshot(tenant, connectionId);

    const payments = await f.payments();
    expect(payments).toHaveLength(2);
    expect(payments.find(row => row.payment_id === f.source.payment_id)).toEqual(f.source);
    const negative = payments.find(row => Number(row.amount) < 0);
    expect(negative?.metadata).toMatchObject({
      algapay_original_payment_id: f.source.payment_id,
      algapay_original_transaction_id: refund.original_transaction_id,
      algapay_allocation_id: refund.allocation_id,
      algapay_adjustment_leg_id: f.leg.leg_id,
    });
    expect(Number(negative?.amount)).toBe(-amount);
    expect(await db('algapay_allocation_identities').where({
      tenant, connection_id: connectionId, allocation_id: f.sourceAllocation.allocation_id,
    }).first()).toEqual(f.sourceAllocation);
    const totalPaid = payments.reduce((sum, row) => sum + Number(row.amount), 0);
    const invoice = await f.invoice();
    expect(totalPaid).toBe(net);
    expect(Number(invoice.total_amount)).toBe(50000);
    expect(Number(invoice.tax)).toBe(5000);
    expect(Number(invoice.subtotal)).toBe(45000);
    expect(await lines()).toEqual(originalLines);
    expect(Number(invoice.credit_applied)).toBe(offset);
    expect(computeBalanceDue({ totalPaid, totalAmount: Number(invoice.total_amount), creditApplied: Number(invoice.credit_applied) })).toBe(due);
    expect(invoice.status).toBe(due === 0 ? 'paid' : net > 0 ? 'partially_applied' : 'sent');
    const delegation = await db('algapay_invoice_delegations').where({ tenant, delegation_id: f.delegationId }).first();
    expect(Number(delegation.pending_amount_minor)).toBe(due);
    if (mode !== 'repayment') {
      expect(delegation.state).toBe(due === 0 ? 'paid' : net > 0 ? 'partially_paid' : 'open');
      expect(delegation.coordination_state.repayment_hold_adjustment_id).toBeFalsy();
    }

    const effects = await f.effects();
    expect(effects).toHaveLength(offset ? 2 : 1);
    const cash = effects.find(effect => effect.effect_kind === 'cash_reversal')!;
    expect(cash).toMatchObject({ reversal_payment_id: negative?.payment_id, source_effect_key: f.leg.leg_id });
    const reversals = await db('transactions').where({ tenant, invoice_id: invoiceId, type: 'payment_reversal' });
    expect(reversals).toHaveLength(1);
    expect(reversals[0].transaction_id).toBe(cash.transaction_id);
    const notes = await db('invoices').where({ tenant, client_id: f.clientId, invoice_type: 'credit_note' });
    const allocations = await db('credit_allocations').where({ tenant, invoice_id: invoiceId });
    expect(notes).toHaveLength(offset ? 1 : 0);
    expect(allocations).toHaveLength(offset ? 1 : 0);
    if (offset) {
      const correction = effects.find(effect => effect.effect_kind === 'consumed_adjustment')!;
      expect(allocations[0]).toMatchObject({
        allocation_id: correction.credit_allocation_id, transaction_id: correction.transaction_id,
        billing_profile_id: f.profileId,
      });
      expect(Number(allocations[0].amount)).toBe(offset);
      expect(Number(notes[0].total_amount)).toBe(-offset);
      expect(Number(notes[0].tax)).toBe(-offset * 0.1);
      const transaction = await db('transactions').where({ tenant, transaction_id: correction.transaction_id }).first();
      expect(transaction.metadata).toMatchObject({
        algapay_consumed_credit_note_id: notes[0].invoice_id,
        components: [{ discount_minor: offset * 0.05, tax_components: [{ amount: offset * 0.1 }] }],
      });
    }
    expect(await f.credits()).toEqual(f.originalCredit);
    expect(await f.cashCommands()).toHaveLength(1);
    const timeline = await getAlgaPayInvoiceTimeline(db, tenant, invoiceId, { clock: () => host.clock.now() });
    expect(timeline?.timeline.filter(event => event.kind === 'refund_succeeded')).toEqual([
      expect.objectContaining({ amountMinor: amount, reference: refund.refund_id }),
    ]);
    expect(publishedWorkflowEvents.filter(e => e.eventType === 'PAYMENT_REFUNDED')).toHaveLength(1);

    if (mode === 'repayment') {
      const direct = scheduler ? await enableDirectMandate(f) : null;
      await direct?.expectBlocked();
      expect(delegation.coordination_state.repayment_hold_adjustment_id).toBe(f.adjustment.adjustment_id);
      const user: IUserWithRoles = { ...(await db('users').where({ tenant, user_id: f.actor }).first()), roles: [] };
      const credit = f.originalCredit[0];
      // Credit posted after reopening remains spendable except for the original unpaid portion.
      await db('credit_tracking').where({ tenant, credit_id: credit.credit_id })
        .update({ amount: due, remaining_amount: due });
      await db('transactions').where({ tenant, transaction_id: credit.transaction_id }).update({ amount: due });
      const autoApply = () => runWithTenant(tenant, () =>
        applyCreditToInvoiceInternal(tenant, user, f.clientId, invoiceId, due, { systemPolicy: true }));
      expect(await autoApply()).toEqual({ appliedAmount: due - amount });
      expect(await autoApply()).toEqual({ appliedAmount: 0 });
      expect(Number((await f.credits())[0].remaining_amount)).toBe(amount);

      await f.engine.dispatchOutbox(tenant, connectionId, { operations: ['payment_request.read_status'] });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db)).toMatchObject({ status: 'unavailable' });
      expect(await verifyDirectDelegatedCollection(db, tenant, invoiceId)).toBeNull();
      expect(await getAlgaPayInvoiceEmailCollection(db, tenant, invoiceId, 'reminder')).toMatchObject({
        balanceDue: amount, reason: 'reconciliation_required',
      });
      const refreshed = await db('algapay_invoice_delegations').where({ tenant, delegation_id: f.delegationId }).first();
      expect(refreshed.hosted_url).toBeNull();
      expect(refreshed.coordination_state.repayment_hold_adjustment_id).toBe(f.adjustment.adjustment_id);
      const client = makeClientFactory()(f.accessToken, { writerGeneration: 1 });
      expect((await client.getPaymentRequest(f.requestId)).state).toBe('paid');
      await expect(control('algapay/actions/start-guest-checkout', {
        connectionId: f.remoteConnectionId, requestId: f.requestId, method: 'card', amount,
      })).rejects.toThrow();

      const release = (actor = user, scope = tenant, expectedRevision = refreshed.revision) =>
        releaseAlgaPayRepayment(db, actor, scope, { adjustmentId: f.adjustment.adjustment_id, expectedRevision });
      expect(await release()).toEqual({ status: 'unavailable' });
      const foreignTenant = await createTenant(db, 'Other repayment tenant');
      expect(await release({ ...user, tenant: foreignTenant }, foreignTenant)).toEqual({ status: 'unavailable' });
      await grantRepaymentRelease(tenant, user.user_id);
      expect(await release(user, tenant, refreshed.revision + 1)).toEqual({ status: 'stale' });
      await syncStore.connectionTransaction(tenant, connectionId, async tx => {
        const reservation = await tx.insertAttemptReservation(tenant, {
          connection_id: connectionId, delegation_id: f.delegationId, attempt_ref: 'competing-attempt',
          revision: refreshed.revision, amount_minor: amount, currency_code: 'USD', status: 'reserved',
          expires_at: new Date(host.clock.now().getTime() + 60000),
        });
        expect(reservation.created).toBe(true);
      });
      expect(await release()).toEqual({ status: 'reconciliation_required' });
      await db('algapay_attempt_reservations').where({ tenant, delegation_id: f.delegationId }).update({ status: 'released' });

      const connection = await syncStore.findById(tenant, connectionId);
      expect(evaluateAlgaPayConfirmationPreconditions({
        now: host.clock.now(), connection, delegation: refreshed,
        request: { request_id: f.requestId, revision: refreshed.revision, amount, currency: 'USD',
          deadline: new Date(host.clock.now().getTime() + 60000).toISOString() },
        liveInvoice: await syncStore.getLiveInvoiceState(tenant, invoiceId),
        ownerResolution: { owner: 'algapay', reason: 'delegated' }, activeReservations: [], openCommands: [],
      })).toMatchObject({ decision: 'defer', reason: 'repayment_collection_held' });

      await syncStore.connectionTransaction(tenant, connectionId, async tx => {
        await tx.insertCommand(tenant, {
          connectionId, delegationId: f.delegationId, operation: 'payment_request.amend', idempotencyKey: 'queued-before-refund',
          payload: { version: 1, invoice_id: invoiceId, if_match_revision: refreshed.revision, amount },
        });
        await tx.insertCommand(tenant, {
          connectionId, delegationId: f.delegationId, operation: 'payment_request.renew', idempotencyKey: 'queued-renew',
          payload: { version: 1, invoice_id: invoiceId, if_match_revision: refreshed.revision },
        });
        await tx.insertCommand(tenant, {
          connectionId, delegationId: f.delegationId, operation: 'delivery.create', idempotencyKey: 'queued-reminder',
          payload: { version: 1, invoice_id: invoiceId, delegation_id: f.delegationId, delivery_id: randomUUID(),
            communication_key: 'reminder', communication_type: 'reminder', owner: 'algapay',
            send_reference: 'queued-reminder', remote_request_id: f.requestId },
        });
      });
      await f.engine.dispatchOutbox(tenant, connectionId, {
        operations: ['payment_request.amend', 'payment_request.renew', 'delivery.create'],
      });
      const queued = await db('algapay_command_outbox').where({ tenant, delegation_id: f.delegationId })
        .whereIn('idempotency_key', ['queued-before-refund', 'queued-renew', 'queued-reminder']);
      expect(queued).toHaveLength(3);
      for (const command of queued) expect(command).toMatchObject({
        status: 'cancelled', last_error_code: 'repayment_collection_held',
      });
      await syncStore.connectionTransaction(tenant, connectionId, async tx => {
        await tx.updateDelegationReconciliation(tenant, connectionId, f.delegationId, {
          coordination_state: {
            ...refreshed.coordination_state,
            repayment_remote_status: { ...refreshed.coordination_state.repayment_remote_status, amount_paid: paid + 1 },
          },
        });
      });
      expect(await release()).toEqual({ status: 'reconciliation_required' });
      await syncStore.connectionTransaction(tenant, connectionId, tx =>
        tx.updateDelegationReconciliation(tenant, connectionId, f.delegationId, {
          coordination_state: refreshed.coordination_state,
        }));
      const dispatch = () => f.engine.dispatchOutbox(tenant, connectionId, { operations: ['payment_request.release_repayment'] });
      const reserve = async () => {
        const result = await release();
        expect(result.status).toBe('queued');
        if (result.status !== 'queued') throw new Error('Expected a release command');
        return result;
      };
      const [firstRelease, competingRelease] = await Promise.all([reserve(), reserve()]);
      expect(competingRelease).toEqual(firstRelease);
      let reservation = firstRelease;
      const row = () => db('algapay_command_outbox').where({ tenant, command_id: reservation.commandId }).first();
      if (amount === 7500) {
        await control('algapay/faults/lost-response/arm', { operation: 'POST /payment-requests', mode: 'destroy' });
        expect((await dispatch()).retried).toBe(1);
        expect(await release()).toEqual(reservation);
        expect(await verifyDirectDelegatedCollection(db, tenant, invoiceId)).toBeNull();
        const saved = (await row()).payload.body;
        await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ credit_applied: 1 });
        await db('algapay_command_outbox').where({ tenant, command_id: reservation.commandId })
          .update({ next_attempt_at: host.clock.now() });
        expect((await dispatch()).parked).toBe(1);
        const rejected = await row();
        expect(rejected.payload).toMatchObject({ body: saved, issuance_resolution: 'withdrawn' });
        expect(await client.getPaymentRequest(rejected.payload.withdrawal.request_id)).toMatchObject({ state: 'withdrawn' });
        expect((await syncStore.findDelegationById(tenant, f.delegationId))?.remote_request_id).toBe(f.requestId);
        await db('invoices').where({ tenant, invoice_id: invoiceId }).update({ credit_applied: 0 });
        const corrected = await Promise.all([reserve(), reserve()]);
        expect(corrected[0]).toEqual(corrected[1]);
        expect(corrected[0].commandId).not.toBe(reservation.commandId);
        reservation = corrected[0];

        // A replay of POST returns the original open snapshot even if checkout
        // started while the response was lost. Only GET sees the active attempt.
        await control('algapay/faults/lost-response/arm', { operation: 'POST /payment-requests', mode: 'destroy' });
        expect((await dispatch()).retried).toBe(1);
        const pending = await row();
        const issued = await client.createPaymentRequest(pending.payload.body, {
          idempotencyKey: pending.idempotency_key, writerGeneration: 1,
        });
        const remote = { connectionId: f.remoteConnectionId, requestId: issued.request_id };
        const { attempt } = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
          ...remote, method: 'card', amount: 2500,
        });
        const retry = async () => {
          await db('algapay_command_outbox').where({ tenant, command_id: pending.command_id })
            .update({ next_attempt_at: host.clock.now() });
          return dispatch();
        };
        expect((await retry()).deferred).toBe(1);
        expect(await syncStore.findDelegationById(tenant, f.delegationId)).toMatchObject({
          remote_request_id: f.requestId, hosted_url: null,
          coordination_state: { repayment_hold_adjustment_id: f.adjustment.adjustment_id },
        });
        expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db)).toMatchObject({ status: 'unavailable' });
        expect(await reserve()).toEqual(reservation);
        expect((await client.getPaymentRequest(issued.request_id)).active_attempt_id).toBe(attempt.attempt_id);
        await control('algapay/actions/fail-collection-attempt', { ...remote, attemptId: attempt.attempt_id });
        expect((await retry()).parked).toBe(1);
        expect((await client.getPaymentRequest(issued.request_id)).state).toBe('withdrawn');
        expect((await row()).payload.issuance_resolution).toBe('withdrawn');
        reservation = await reserve();
        expect(reservation.commandId).not.toBe(pending.command_id);
      } else if (amount === 50000) {
        for (const field of ['external_reference', 'customer_reference'] as const) {
          f.releaseFaults.get = remote => ({ ...remote, [field]: 'unrelated-reference' });
          expect((await dispatch()).parked).toBe(1);
          const failed = await row();
          expect(failed).toMatchObject({ status: 'failed', last_error_code: 'repayment_release_reconciliation_required' });
          expect(failed.payload.body).toBeUndefined();
          delete f.releaseFaults.get;
          const corrected = await reserve();
          expect(corrected.commandId).not.toBe(reservation.commandId);
          reservation = corrected;
        }
        await control('algapay/faults/operation-fault/arm', {
          operation: 'POST /payment-requests', status: 422, code: 'validation_error',
        });
        expect((await dispatch()).parked).toBe(1);
        expect((await row()).payload.issuance_resolution).toBe('rejected');
        expect(await release()).toMatchObject({
          status: 'unsupported', reason: 'fresh_manual_request_contract_required',
        });
        await syncStore.connectionTransaction(tenant, connectionId, tx =>
          tx.updateDelegationReconciliation(tenant, connectionId, f.delegationId, {
            coordination_state: { ...refreshed.coordination_state, last_reconciled_at: '2030-01-01T00:00:00.000Z' },
          }));
        reservation = await reserve();
      } else {
        f.releaseFaults.create = remote => ({ ...remote, collection: { ...remote.collection, mode: 'automatic' } });
        expect((await dispatch()).parked).toBe(1);
        const rejected = await row();
        expect(rejected.payload).toMatchObject({ issuance_resolution: 'withdrawn' });
        expect(await client.getPaymentRequest(rejected.payload.withdrawal.request_id)).toMatchObject({ state: 'withdrawn' });
        expect((await syncStore.findDelegationById(tenant, f.delegationId))?.hosted_url).toBeNull();
        delete f.releaseFaults.create;
        reservation = await reserve();

        f.releaseFaults.create = remote => ({ ...remote, request_id: f.requestId });
        expect((await dispatch()).parked).toBe(1);
        expect((await row()).payload.withdrawal).toMatchObject({ request_id: f.requestId, recheck_post: true });
        expect((await client.getPaymentRequest(f.requestId)).state).toBe('paid');
        delete f.releaseFaults.create;
        expect(await reserve()).toEqual(reservation);
        expect((await dispatch()).parked).toBe(1);
        const recovered = await row();
        expect(recovered.payload.issuance_resolution).toBe('withdrawn');
        expect(recovered.payload.withdrawal.request_id).not.toBe(f.requestId);
        expect(await client.getPaymentRequest(recovered.payload.withdrawal.request_id)).toMatchObject({ state: 'withdrawn' });
        reservation = await reserve();
      }
      expect(await dispatch()).toMatchObject({ succeeded: 1 });
      expect(await release()).toEqual({ status: 'released', commandId: reservation.commandId });
      const replacement = await syncStore.findDelegationById(tenant, f.delegationId);
      const requestId = replacement?.remote_request_id;
      expect(requestId).toBeTruthy();
      expect(requestId).not.toBe(f.requestId);
      expect(replacement?.hosted_url).toBeTruthy();
      expect(replacement?.coordination_state?.repayment_retired_request_ids).toContain(f.requestId);
      expect(await client.getPaymentRequest(requestId!)).toMatchObject({
        state: 'open', amount, amount_remaining: amount, authorization_reference: null, collection: { mode: 'manual' },
      });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db)).toMatchObject({
        status: 'ready', remoteRequestId: requestId,
      });
      expect(await autoApply()).toEqual({ appliedAmount: 0 });
      expect(await resolveInvoiceCollectionOwner({
        tenantId: tenant, invoiceId, knex: db, purpose: 'autopay', failClosedOnDirectLookupError: true,
      })).toMatchObject({ owner: 'none', reason: 'algapay-collection-conflict' });
      expect(await verifyDirectDelegatedCollection(db, tenant, invoiceId)).toBeNull();
      expect(evaluateAlgaPayConfirmationPreconditions({
        now: host.clock.now(), connection, delegation: replacement!,
        request: { request_id: requestId!, revision: replacement!.revision, amount, currency: 'USD',
          deadline: new Date(host.clock.now().getTime() + 60000).toISOString() },
        liveInvoice: await syncStore.getLiveInvoiceState(tenant, invoiceId),
        ownerResolution: { owner: 'algapay', reason: 'delegated' }, activeReservations: [], openCommands: [],
      })).toMatchObject({ decision: 'defer', reason: 'repayment_collection_held' });
      if (direct) {
        await direct.expectBlocked();
        await direct.expectOrdinaryAutopay();
        direct.provider.mockRestore();
        const remote = { connectionId: f.remoteConnectionId, requestId };
        const { attempt } = await control('algapay/actions/request-confirmation', { ...remote, amount });
        const confirmation = vi.spyOn(AlgaPayClient.prototype, 'submitConfirmation');
        try {
          await f.engine.pollEvents(tenant, connectionId);
          const commands = () => db('algapay_command_outbox').where({ tenant, delegation_id: f.delegationId });
          expect(await commands().where({ operation: 'confirmation.approve' })).toHaveLength(0);
          expect(await commands().where({ operation: 'confirmation.defer', status: 'pending' })).toHaveLength(1);
          expect(await f.engine.dispatchOutbox(tenant, connectionId, { operations: ['confirmation.defer'] }))
            .toMatchObject({ succeeded: 1 });
          expect(confirmation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
            attempt_id: attempt.attempt_id, decision: 'defer',
          }), expect.any(Object));
          expect(await db('algapay_attempt_reservations').where({ tenant, attempt_ref: attempt.attempt_id }))
            .toHaveLength(0);
          expect(await client.getPaymentRequest(requestId!)).toMatchObject({ amount_paid: 0, active_attempt_id: null });
        } finally {
          confirmation.mockRestore();
        }
      }
      await f.engine.repairFromSnapshot(tenant, connectionId);
      await f.deliver(refund);
      expect((await syncStore.findDelegationById(tenant, f.delegationId))?.remote_request_id).toBe(requestId);

      await syncStore.connectionTransaction(tenant, connectionId, tx => tx.insertCommand(tenant, {
        connectionId, delegationId: f.delegationId, operation: 'payment_request.renew', idempotencyKey: 'retired-request-renew',
        payload: { version: 1, invoice_id: invoiceId, if_match_revision: refreshed.revision },
      }));
      expect(await f.engine.dispatchOutbox(tenant, connectionId, { operations: ['payment_request.renew'] }))
        .toMatchObject({ cancelled: 1 });

      const settleReplacement = async (paymentAmount: number) => {
        const checkout = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
          connectionId: f.remoteConnectionId, requestId, method: 'card', amount: paymentAmount,
        });
        const { payment } = await control<{ payment: Payment }>('algapay/actions/complete-collection-attempt', {
          connectionId: f.remoteConnectionId, attemptId: checkout.attempt.attempt_id,
        });
        await f.engine.pollEvents(tenant, connectionId);
        return payment;
      };
      const partial = amount === 7500 ? 2500 : 0;
      if (partial) {
        await settleReplacement(partial);
        expect((await syncStore.findDelegationById(tenant, f.delegationId))?.coordination_state?.repayment_outstanding_minor)
          .toBe(amount - partial);
        expect(await autoApply()).toEqual({ appliedAmount: 0 });
      }
      const payment = await settleReplacement(amount - partial);
      expect((await syncStore.getLiveInvoiceState(tenant, invoiceId))?.balance_due).toBe(0);
      expect((await syncStore.findDelegationById(tenant, f.delegationId))?.coordination_state?.repayment_outstanding_minor).toBe(0);
      const quoteSources = await db.transaction(trx =>
        inspectAlgaPayAdjustmentSettlements(trx, tenant, invoiceId, payment.transaction_id));
      expect(quoteSources).toHaveLength(1);
      expect(calculateSettlementCapacity(quoteSources[0].state, 'refund').maximumGross).toBe(amount - partial);
      if (partial) {
        // The emulator can reopen a paid historical request on a later return.
        // It must never become the delegation's current checkout again.
        await control('algapay/actions/return-payment', {
          connectionId: f.remoteConnectionId, paymentId: refund.payment_id,
        });
        await f.engine.repairFromSnapshot(tenant, connectionId);
        expect(await syncStore.findDelegationById(tenant, f.delegationId)).toMatchObject({
          remote_request_id: requestId, hosted_url: null, coordination_state: { reconciliation_required: true },
        });
        await f.engine.dispatchOutbox(tenant, connectionId, { operations: ['payment_request.withdraw_retired_repayment'] });
        expect((await client.getPaymentRequest(f.requestId)).state).toBe('withdrawn');
      }
    }
  }, 30_000);

  it('T021 blocks an idle partly paid repayment before refund dispatch and rejects the old checkout before status dispatch', async () => {
    const f = await adjustmentFixture(30000, 10000, 'repayment', 50000);
    const client = makeClientFactory()(f.accessToken, { writerGeneration: 1 });
    const old = await client.getPaymentRequest(f.requestId);
    expect(old).toMatchObject({ state: 'partially_paid', amount_remaining: 20000, active_attempt_id: null });
    expect(old.hosted_url).toBeTruthy();
    const refundCalls = vi.spyOn(AlgaPayClient.prototype, 'createRefund');
    const dispatchRefund = () => f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['refund.create'] });
    try {
      expect(await dispatchRefund()).toMatchObject({ deferred: 1 });
      expect(await f.commandQuery().first()).toMatchObject({
        status: 'pending', last_error_code: 'repayment_provider_withdrawal_required',
      });
      expect(refundCalls).not.toHaveBeenCalled();
      expect(await f.payments()).toEqual([f.source]);
      expect((await syncStore.getLiveInvoiceState(f.tenant, f.invoiceId))?.balance_due).toBe(20000);

      // Simulate independently confirmed withdrawal. The checkout control is the
      // emulator's provider-side action behind the original URL, keyed by request ID.
      await client.withdrawPaymentRequest(f.requestId, { reason: 'repayment_preflight' }, {
        ifMatch: old.revision, idempotencyKey: 'protect-before-repayment',
      });
      await f.commandQuery().update({ next_attempt_at: host.clock.now() });
      expect(await dispatchRefund()).toMatchObject({ succeeded: 1 });
      expect(refundCalls).toHaveBeenCalledTimes(1);
      await f.engine.pollEvents(f.tenant, f.connectionId);

      expect((await syncStore.getLiveInvoiceState(f.tenant, f.invoiceId))?.balance_due).toBe(30000);
      expect(await f.effects()).toHaveLength(1);
      const status = () => db('algapay_command_outbox').where({
        tenant: f.tenant, delegation_id: f.delegationId, operation: 'payment_request.read_status',
      }).first();
      expect(await status()).toMatchObject({ status: 'pending', attempt_count: 0 });
      expect(await client.getPaymentRequest(f.requestId)).toMatchObject({ hosted_url: old.hosted_url, state: 'withdrawn' });
      await expect(control('algapay/actions/start-guest-checkout', {
        connectionId: f.remoteConnectionId, requestId: f.requestId, method: 'card', amount: 20000,
      })).rejects.toThrow(/state "withdrawn"/);
      expect((await client.getPaymentRequest(f.requestId)).active_attempt_id).toBeNull();
      expect(await status()).toMatchObject({ status: 'pending', attempt_count: 0 });
      await f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['payment_request.read_status'] });
      const delegation = await syncStore.findDelegationById(f.tenant, f.delegationId);
      expect(delegation?.coordination_state?.repayment_remote_status).toMatchObject({
        state: 'withdrawn', amount_paid: 30000, amount_remaining: 0, active_attempt_id: null,
      });
      const user: IUserWithRoles = { ...(await db('users').where({ tenant: f.tenant, user_id: f.actor }).first()), roles: [] };
      await grantRepaymentRelease(f.tenant, user.user_id);
      expect(await releaseAlgaPayRepayment(db, user, f.tenant, {
        adjustmentId: f.adjustment.adjustment_id, expectedRevision: delegation!.revision,
      })).toMatchObject({ status: 'queued' });
      expect(await f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['payment_request.release_repayment'] }))
        .toMatchObject({ succeeded: 1 });
      const fresh = await syncStore.findDelegationById(f.tenant, f.delegationId);
      expect(fresh?.hosted_url).toBeTruthy();
      expect(fresh?.hosted_url).not.toBe(old.hosted_url);
      const requestId = fresh!.remote_request_id!;
      expect(requestId).not.toBe(f.requestId);
      expect(await client.getPaymentRequest(requestId)).toMatchObject({
        amount: 30000, authorization_reference: null, collection: { mode: 'manual' },
      });
      const { attempt } = await control('algapay/actions/start-guest-checkout', {
        connectionId: f.remoteConnectionId, requestId, method: 'card', amount: 30000,
      });
      const { payment } = await control<{ payment: Payment }>('algapay/actions/complete-collection-attempt', {
        connectionId: f.remoteConnectionId, attemptId: attempt.attempt_id,
      });
      await f.engine.pollEvents(f.tenant, f.connectionId);
      expect((await syncStore.getLiveInvoiceState(f.tenant, f.invoiceId))?.balance_due).toBe(0);
      const [quoteSource] = await db.transaction(trx =>
        inspectAlgaPayAdjustmentSettlements(trx, f.tenant, f.invoiceId, payment.transaction_id));
      // The original $300 settlement already used $100 of the invoice's $500
      // compensation capacity. A fresh settlement still has its full $300 available.
      expect(calculateSettlementCapacity(quoteSource.state, 'refund').maximumGross).toBe(30000);
    } finally {
      refundCalls.mockRestore();
    }
  }, 30000);

  it('T021 preserves an in-flight stale checkout and withdraws the old request once idle', async () => {
    const f = await adjustmentFixture(30000, 10000, 'repayment', 50000);
    const remote = { connectionId: f.remoteConnectionId, requestId: f.requestId };
    const { attempt } = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
      ...remote, method: 'card', amount: 20000,
    });
    const refund = await f.providerRefund();
    await f.ack(refund);
    expect(await f.deliver(refund)).toEqual({ status: 'applied' });
    const client = makeClientFactory()(f.accessToken, { writerGeneration: 1 });
    expect(await verifyDirectDelegatedCollection(db, f.tenant, f.invoiceId)).toBeNull();
    expect(await getAlgaPayInvoiceEmailCollection(db, f.tenant, f.invoiceId, 'reminder')).toMatchObject({
      balanceDue: 30000, reason: 'reconciliation_required',
    });

    await f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['payment_request.read_status'] });
    const delegation = () => syncStore.findDelegationById(f.tenant, f.delegationId);
    expect((await delegation())?.coordination_state?.repayment_remote_status?.active_attempt_id).toBe(attempt.attempt_id);

    const user: IUserWithRoles = { ...(await db('users').where({ tenant: f.tenant, user_id: f.actor }).first()), roles: [] };
    await grantRepaymentRelease(f.tenant, user.user_id);
    expect(await releaseAlgaPayRepayment(db, user, f.tenant, {
      adjustmentId: f.adjustment.adjustment_id, expectedRevision: (await delegation())!.revision,
    })).toEqual({ status: 'reconciliation_required' });

    const withdraw = () => f.engine.dispatchOutbox(f.tenant, f.connectionId, { operations: ['payment_request.withdraw'] });
    expect((await withdraw()).retried).toBe(1);
    expect((await client.getPaymentRequest(f.requestId)).active_attempt_id).toBe(attempt.attempt_id);
    await control('algapay/actions/fail-collection-attempt', { ...remote, attemptId: attempt.attempt_id });
    await db('algapay_command_outbox').where({ tenant: f.tenant, operation: 'payment_request.withdraw' })
      .update({ next_attempt_at: host.clock.now() });
    expect((await withdraw()).succeeded).toBe(1);
    expect((await client.getPaymentRequest(f.requestId)).state).toBe('withdrawn');
    expect(await delegation()).toMatchObject({
      hosted_url: null, coordination_state: { repayment_hold_adjustment_id: f.adjustment.adjustment_id },
    });
    await expect(control('algapay/actions/start-guest-checkout', {
      ...remote, method: 'card', amount: 20000,
    })).rejects.toThrow();
  }, 30000);

  it.each(['event', 'snapshot'] as const)('retains %s evidence before acknowledgment and replays it on the original command', async path => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    await control('algapay/faults/lost-response/arm', { operation: 'POST /refunds', mode: 'destroy' });
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).retried).toBe(1);
    expect((await f.commandQuery().first()).payload.remote_transaction_id).toBeUndefined();
    if (path === 'event') await f.engine.pollEvents(f.tenant, f.connectionId);
    else await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await f.effects()).toHaveLength(0);
    expect(await f.payments()).toHaveLength(1);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'reserved' });
    const deferred = await db('algapay_transaction_identities').where({
      tenant: f.tenant, transaction_kind: 'refund_awaiting_identity',
    }).first();
    expect(deferred).toMatchObject({ applied_at: null });
    await f.commandQuery().update({ next_attempt_at: host.clock.now() });
    const dispatch = await f.engine.dispatchOutbox(f.tenant, f.connectionId);
    expect(dispatch.succeeded).toBe(1);
    expect(await f.effects()).toHaveLength(2);
    expect(await f.payments()).toHaveLength(2);
    expect(await f.cashCommands()).toHaveLength(1);
    expect((await f.commandQuery().first()).payload.remote_transaction_id).toBe(deferred.transaction_id);
    if (path === 'event') {
      expect(await db('algapay_event_inbox').where({ tenant: f.tenant, event_id: deferred.first_event_id }).first())
        .toMatchObject({ status: 'applied' });
    }
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    expect(await f.effects()).toHaveLength(2);
  }, 30_000);

  it('keeps cash reserved through acknowledgment and quarantines conflicting evidence', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    expect((await f.engine.dispatchOutbox(f.tenant, f.connectionId)).succeeded).toBe(1);
    const refund = await f.providerRefund(); // Idempotent response for test assertions.
    const anotherTenant = await createTenant(db, 'S13 unrelated tenant');
    for (const wrong of [
      { amount: refund.amount + 1 }, { currency: 'EUR' }, { payment_id: 'another_payment' },
      { original_transaction_id: 'another_settlement' }, { request_id: 'another_request' },
      { allocation_id: f.sourceAllocation.allocation_id }, { refund_id: 'another_refund' },
      { transaction_id: 'another_reversal' },
    ]) {
      await expect(f.deliver({ ...refund, ...wrong })).resolves.toMatchObject({ status: 'quarantined' });
    }
    const otherConnection = await connectTenant(anotherTenant);
    await expect(f.deliver(refund, 'succeeded', {
      tenant: anotherTenant, connectionId: otherConnection.connectionId,
    })).resolves.toMatchObject({ status: 'quarantined', discrepancyCode: 'original_transaction_not_found' });
    expect(await db('algapay_adjustment_effects').where({ tenant: anotherTenant })).toEqual([]);
    expect(await f.effects()).toHaveLength(0);
    expect(await f.payments()).toHaveLength(1);
    expect(await f.ledger.legs().findOne({ leg_id: f.leg.leg_id })).toMatchObject({ state: 'reserved' });
    await f.engine.pollEvents(f.tenant, f.connectionId);
    expect(await f.effects()).toHaveLength(2);
  }, 30_000);

  it.each(['failed', 'succeeded'] as const)('keeps a split future credit independent of %s cash', async status => {
    const f = await adjustmentFixture(50000, 10000, 'split');
    const refund = status === 'succeeded' ? await f.providerRefund() : {
      refund_id: 'failed_refund', transaction_id: 'failed_refund_transaction', allocation_id: 'failed_refund_allocation',
      payment_id: f.source.metadata.algapay_payment_id, original_transaction_id: f.sourceAllocation.transaction_id,
      external_reference: f.invoiceId, request_id: (await db('algapay_invoice_delegations')
        .where({ tenant: f.tenant, delegation_id: f.delegationId }).first()).remote_request_id,
      amount: 10000, currency: 'USD', reason: 'Synthetic failure', status,
      created_at: host.clock.now().toISOString(), settled_at: null,
    };
    await f.ack(refund);
    await f.deliver(refund, status);
    await f.deliver(refund, status);
    expect(await f.effects()).toHaveLength(status === 'failed' ? 0 : 2);
    expect(await f.payments()).toHaveLength(status === 'failed' ? 1 : 2);
    expect(Number((await f.invoice()).credit_applied)).toBe(status === 'failed' ? 0 : 10000);
    expect(await f.ledger.attempts().findOne({ attempt_id: f.attempt.attempt_id }))
      .toMatchObject({ state: status, outcome_evidence: { status, refund_id: refund.refund_id } });
    expect(await f.credits()).toEqual(f.originalCredit);
    expect(Number(f.originalCredit.find(row => row.credit_id === f.issuance?.creditTrackingId)?.remaining_amount)).toBe(5000);
  }, 30_000);

  it('rolls back the reversal, cursor and intents when a consumed correction fails, then replays without another refund', async () => {
    const f = await adjustmentFixture(50000, 10000, 'refund');
    const refund = await f.providerRefund();
    await f.ack(refund);
    const before = await db('algapay_event_cursors').where({ tenant: f.tenant, connection_id: f.connectionId }).first();
    const admin = knex({
      client: 'pg',
      connection: {
        host: process.env.DB_HOST || '127.0.0.1',
        port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER_ADMIN || 'postgres',
        password: await getSecret('postgres_password', 'DB_PASSWORD_ADMIN', 'postpass123'),
        database: databaseName,
      },
      pool: { min: 0, max: 1 },
    });
    try {
      await admin.raw("ALTER TABLE transactions ADD CONSTRAINT s13_fail_consumed_correction CHECK (type <> 'price_adjustment') NOT VALID");
      await expect(f.engine.pollEvents(f.tenant, f.connectionId)).rejects.toThrow(/s13_fail_consumed_correction/);
      expect(await f.payments()).toHaveLength(1);
      expect(await f.effects()).toHaveLength(0);
      expect(await db('transactions').where({ tenant: f.tenant, type: 'payment_reversal' })).toHaveLength(0);
      expect(await db('invoices').where({ tenant: f.tenant, invoice_type: 'credit_note' })).toHaveLength(0);
      expect(await db('algapay_event_cursors').where({ tenant: f.tenant, connection_id: f.connectionId }).first()).toEqual(before);
      expect(publishedWorkflowEvents.filter(e => e.eventType === 'PAYMENT_REFUNDED')).toHaveLength(0);
    } finally {
      try {
        await admin.raw('ALTER TABLE transactions DROP CONSTRAINT IF EXISTS s13_fail_consumed_correction');
      } finally {
        await admin.destroy();
      }
    }
    await f.engine.repairFromSnapshot(f.tenant, f.connectionId);
    await f.engine.pollEvents(f.tenant, f.connectionId);
    expect(await f.effects()).toHaveLength(2);
    expect(await f.payments()).toHaveLength(2);
    expect(await f.cashCommands()).toHaveLength(1);
    expect(publishedWorkflowEvents.filter(e => e.eventType === 'PAYMENT_REFUNDED')).toHaveLength(1);
  }, 30_000);

  it('T007: deduplicates payment.processing -> payment.succeeded & duplicate events, suppresses pending ACH, exports to QBO without echo, recovers via snapshot, and posts partial refund + late ACH return with immutable history', async () => {
    const tenant = await createTenant(db, `T007 Tenant ${randomUUID().slice(0, 6)}`);
    const realmId = `realm_qbo_${randomUUID().slice(0, 8)}`;
    connectedQboByTenant.set(tenant, realmId);

    const { connectionId, remoteConnectionId, accessToken } = await connectTenant(tenant);
    const engine = makeMoneyEngine();

    // ── Phase 1: Pending ACH -> Settled -> Duplicate Replay ──────────────────
    const { invoiceId: inv1, clientId: client1 } = await createInvoice(tenant, {
      totalAmount: 345000,
      currencyCode: 'USD',
    });
    const { delegationId: del1, requestId: req1 } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId: inv1,
      amount: 345000,
    });

    // Map client + invoice in QBO so settled AlgaPay payment auto-enqueues record_payment push.
    const ledger = new SyncMappingLedger(db, tenant, 'quickbooks_online');
    await ledger.insert({
      algaEntityType: 'client',
      algaEntityId: client1,
      externalEntityId: 'qbo_cust_1',
      targetRealm: realmId,
      syncStatus: 'synced',
    });
    await ledger.insert({
      algaEntityType: 'invoice',
      algaEntityId: inv1,
      externalEntityId: 'qbo_inv_1',
      targetRealm: realmId,
      syncStatus: 'synced',
    });

    // Seed an active attempt reservation to prove settlement resolves it.
    const startedCheckout = await control<{
      attempt: { attempt_id: string };
      payment: { payment_id: string; transaction_id: string; allocation_id: string };
    }>(
      'algapay/actions/start-guest-checkout',
      { connectionId: remoteConnectionId, requestId: req1, method: 'ach_debit', amount: 345000 },
    );
    await db('algapay_attempt_reservations').insert({
      tenant,
      connection_id: connectionId,
      delegation_id: del1,
      attempt_ref: startedCheckout.attempt.attempt_id,
      revision: 1,
      amount_minor: 345000,
      currency_code: 'USD',
      status: 'confirmed',
      expires_at: new Date(host.clock.now().getTime() + 15 * 60 * 1000),
    });

    // Poll payment.processing -> receivables MUST remain untouched, pending ACH suppresses checkout & overdue.
    const pollProcessing = await engine.pollEvents(tenant, connectionId);
    expect(pollProcessing.eventsApplied).toBeGreaterThanOrEqual(1);

    const paymentsWhilePending = await db('invoice_payments').where({ tenant, invoice_id: inv1 });
    expect(paymentsWhilePending).toHaveLength(0);
    const invWhilePending = await db('invoices').where({ tenant, invoice_id: inv1 }).first();
    expect(invWhilePending.status).toBe('sent');
    expect(await hasAlgaPayPendingPayment(db, tenant, inv1)).toBe(true);

    const hostedWhilePending = await lookupAlgaPayInvoiceHostedLink(tenant, inv1, db, {
      now: host.clock.now(),
    });
    expect(hostedWhilePending).toMatchObject({ status: 'unavailable', reason: 'payment_pending' });

    const overdueGuard = await db.transaction((trx) =>
      guardAlgaPayDelegatedInvoiceMutationInTx({
        trx,
        tenant,
        invoiceId: inv1,
        mutationKind: 'status_change',
        targetStatus: 'overdue',
        now: host.clock.now(),
      }),
    );
    expect(overdueGuard).toMatchObject({ delegated: true, allowed: false, code: 'payment_pending' });

    // Complete guest ACH checkout -> poll payment.succeeded.
    const completedCheckout = await control<{ payment: { payment_id: string; transaction_id: string; allocation_id: string; fee_amount: number } }>(
      'algapay/actions/complete-collection-attempt',
      { connectionId: remoteConnectionId, attemptId: startedCheckout.attempt.attempt_id },
    );
    const pollSucceeded = await engine.pollEvents(tenant, connectionId);
    expect(pollSucceeded.eventsApplied).toBeGreaterThanOrEqual(1);

    // Replay a duplicate payment.succeeded with a DIFFERENT event_id but the SAME transaction_id & allocation_id.
    const dupEvent: AlgaPayEventEnvelope = {
      event_id: `evt_dup_txn_${randomUUID().slice(0, 8)}`,
      sequence: pollSucceeded.lastSequence + 1,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'payment.succeeded',
      external_reference: inv1,
      request_id: req1,
      revision: 1,
      payload: {
        payment_id: completedCheckout.payment.payment_id,
        transaction_id: completedCheckout.payment.transaction_id,
        allocation_id: completedCheckout.payment.allocation_id,
        attempt_id: startedCheckout.attempt.attempt_id,
        method: 'ach_debit',
        amount: 345000,
        fee_amount: completedCheckout.payment.fee_amount,
        net_amount: 345000 - completedCheckout.payment.fee_amount,
        currency: 'USD',
        original_transaction_id: null,
      },
    };
    const handler = engine.registry.resolveEventHandler('payment.succeeded')!;
    const afterCommit: Array<() => Promise<void>> = [];
    await syncStore.connectionTransaction(tenant, connectionId, async (tx) => {
      await handler({
        tenant,
        connectionId,
        event: dupEvent,
        tx,
        clock: () => host.clock.now(),
        rootKnex: db,
        onAfterCommit: (cb) => afterCommit.push(cb),
      });
    });
    for (const cb of afterCommit) await cb();

    // Assert exactly ONE gross AR row, ONE fee record, resolved reservation, pending ACH cleared, ONE workflow emit.
    const paymentsAfterSettle = await db('invoice_payments').where({ tenant, invoice_id: inv1 });
    expect(paymentsAfterSettle).toHaveLength(1);
    expect(Number(paymentsAfterSettle[0].amount)).toBe(345000);
    expect(paymentsAfterSettle[0].payment_method).toBe('algapay');
    expect(paymentsAfterSettle[0].metadata).toMatchObject({
      origin: 'algapay',
      algapay_transaction_id: completedCheckout.payment.transaction_id,
      algapay_allocation_id: completedCheckout.payment.allocation_id,
    });
    const originalPaymentId = paymentsAfterSettle[0].payment_id as string;

    const invAfterSettle = await db('invoices').where({ tenant, invoice_id: inv1 }).first();
    expect(invAfterSettle.status).toBe('paid');
    expect(await hasAlgaPayPendingPayment(db, tenant, inv1)).toBe(false);

    const reservationRow = await db('algapay_attempt_reservations')
      .where({ tenant, connection_id: connectionId, attempt_ref: startedCheckout.attempt.attempt_id })
      .first();
    expect(reservationRow.status).toBe('resolved');

    const feesAfterSettle = await db('algapay_fee_records').where({ tenant, invoice_id: inv1 });
    expect(feesAfterSettle).toHaveLength(1);
    expect(feesAfterSettle[0].fee_kind).toBe('processing');
    expect(Number(feesAfterSettle[0].amount_minor)).toBe(completedCheckout.payment.fee_amount);

    const recordedEvents = publishedWorkflowEvents.filter((e) => e.eventType === 'PAYMENT_RECORDED');
    const appliedEvents = publishedWorkflowEvents.filter((e) => e.eventType === 'PAYMENT_APPLIED');
    expect(recordedEvents).toHaveLength(1);
    expect(appliedEvents).toHaveLength(1);
    expect(recordedEvents[0].idempotencyKey).toBe(`payment_recorded:${originalPaymentId}`);

    // ── Phase 2: Accounting Sync Export + Echo Suppression ───────────────────
    const opsRepo = new SyncOperationsRepository(db);
    const pendingOps = await opsRepo.listPending(tenant, 'quickbooks_online', {
      operation: 'record_payment',
      targetRealm: realmId,
    });
    expect(pendingOps).toHaveLength(1);
    expect(pendingOps[0].alga_entity_id).toBe(originalPaymentId);

    const pushStats = createEmptySyncStats();
    const { service: pushExceptions, recorded: pushRecordedExceptions } = createRecordingExceptionService();
    const mockAdapter: AccountingExportAdapter = {
      adapterType: 'quickbooks_online',
      capabilities: () => ({
        supportedExportTypes: ['invoice', 'payment'],
        supportsOutboundPayment: true,
        supportsOutboundCredit: true,
        supportsOutboundVoid: true,
        supportsInboundSync: true,
      }),
      providerOperations: async () => ({
        readDocument: async () => ({ Id: 'qbo_inv_1' }),
        recordPayment: async () => ({ externalPaymentId: 'qbo_pay_101', syncToken: '0' }),
      }),
    } as unknown as AccountingExportAdapter;

    await drainRecordPaymentOps({
      knex: db,
      tenantId: tenant,
      adapterType: 'quickbooks_online',
      targetRealm: realmId,
      ops: opsRepo,
      ledger,
      exceptions: pushExceptions,
      stats: pushStats,
      adapter: mockAdapter,
    });
    expect(pushStats.opsProcessed).toBe(1);
    expect(pushRecordedExceptions).toHaveLength(0);

    // Verify pushed AlgaPay payment is STILL classified as source: 'algapay' (NOT 'quickbooks')!
    const sourcesAfterPush = await describeInvoicePaymentSources(db, tenant, inv1);
    expect(sourcesAfterPush).toHaveLength(1);
    expect(sourcesAfterPush[0].source).toBe('algapay');
    const voidBlocker = await findLocalVoidBlocker(db, tenant, {
      invoice_id: inv1,
      client_id: client1,
      status: 'paid',
      finalized_at: host.clock.now().toISOString(),
      total_amount: 345000,
    });
    expect(voidBlocker?.message).toContain('AlgaPay');

    // Feed QBO CDC echo (1: same SyncToken '0', 2: bumped SyncToken '1') -> both MUST be suppressed!
    const pullStats = createEmptySyncStats();
    const { service: pullExceptions, recorded: pullRecordedExceptions } = createRecordingExceptionService();
    await applyExternalPaymentChange(
      {
        knex: db,
        tenantId: tenant,
        adapterType: 'quickbooks_online',
        targetRealm: realmId,
        ledger,
        exceptions: pullExceptions,
        stats: pullStats,
      },
      {
        externalId: 'qbo_pay_101',
        syncToken: '0',
        deleted: false,
        payload: {
          Id: 'qbo_pay_101',
          TotalAmt: 3450,
          PaymentRefNum: completedCheckout.payment.transaction_id.slice(0, 21),
          CurrencyRef: { value: 'USD' },
          Line: [{ Amount: 3450, LinkedTxn: [{ TxnId: 'qbo_inv_1', TxnType: 'Invoice' }] }],
        },
      },
    );
    await applyExternalPaymentChange(
      {
        knex: db,
        tenantId: tenant,
        adapterType: 'quickbooks_online',
        targetRealm: realmId,
        ledger,
        exceptions: pullExceptions,
        stats: pullStats,
      },
      {
        externalId: 'qbo_pay_101',
        syncToken: '1',
        deleted: false,
        payload: {
          Id: 'qbo_pay_101',
          TotalAmt: 3450,
          PaymentRefNum: completedCheckout.payment.transaction_id.slice(0, 21),
          CurrencyRef: { value: 'USD' },
          Line: [{ Amount: 3450, LinkedTxn: [{ TxnId: 'qbo_inv_1', TxnType: 'Invoice' }] }],
        },
      },
    );
    // Feed an unmapped echo with 21-char truncated reference -> absorbed cleanly without over-application error!
    await applyExternalPaymentChange(
      {
        knex: db,
        tenantId: tenant,
        adapterType: 'quickbooks_online',
        targetRealm: realmId,
        ledger,
        exceptions: pullExceptions,
        stats: pullStats,
      },
      {
        externalId: 'qbo_pay_101_unmapped_echo',
        syncToken: '0',
        deleted: false,
        payload: {
          Id: 'qbo_pay_101_unmapped_echo',
          TotalAmt: 3450,
          PaymentRefNum: completedCheckout.payment.transaction_id.slice(0, 21),
          CurrencyRef: { value: 'USD' },
          Line: [{ Amount: 3450, LinkedTxn: [{ TxnId: 'qbo_inv_1', TxnType: 'Invoice' }] }],
        },
      },
    );

    expect(pullStats.paymentsSkipped).toBe(3);
    expect(pullStats.paymentsApplied).toBe(0);
    expect(pullStats.paymentsReversed).toBe(0);
    expect(pullRecordedExceptions).toHaveLength(0);
    expect(await db('invoice_payments').where({ tenant, invoice_id: inv1 })).toHaveLength(1);

    // ── Phase 3: Partial Refund + Late ACH Return on Invoice 1 ───────────────
    const apiClient = makeClientFactory()(accessToken, { writerGeneration: 1 });
    await apiClient.createRefund(
      {
        payment_id: completedCheckout.payment.payment_id,
        amount: 45000,
        currency: 'USD',
        reason: 'Partial SLA service credit refund',
      },
      { idempotencyKey: `ref_${inv1}_1` },
    );

    await engine.pollEvents(tenant, connectionId);

    const paymentsAfterRefund = await db('invoice_payments')
      .where({ tenant, invoice_id: inv1 })
      .orderBy('created_at', 'asc');
    expect(paymentsAfterRefund).toHaveLength(2);
    // Original row MUST remain immutable!
    expect(paymentsAfterRefund[0].payment_id).toBe(originalPaymentId);
    expect(Number(paymentsAfterRefund[0].amount)).toBe(345000);
    expect(paymentsAfterRefund[0].status).toBe('completed');
    // Offsetting refund row names original_transaction_id.
    expect(Number(paymentsAfterRefund[1].amount)).toBe(-45000);
    expect(paymentsAfterRefund[1].status).toBe('reversed');
    expect(paymentsAfterRefund[1].metadata).toMatchObject({
      origin: 'algapay',
      algapay_original_transaction_id: completedCheckout.payment.transaction_id,
    });
    const invAfterRefund = await db('invoices').where({ tenant, invoice_id: inv1 }).first();
    expect(invAfterRefund.status).toBe('partially_applied');
    expect(publishedWorkflowEvents.filter((e) => e.eventType === 'PAYMENT_REFUNDED')).toHaveLength(1);

    // Now post a late ACH return on the same payment with a $15.00 return fee.
    await control('algapay/actions/return-payment', {
      connectionId: remoteConnectionId,
      paymentId: completedCheckout.payment.payment_id,
      returnCode: 'R01',
      returnReason: 'Insufficient Funds',
      returnFeeAmount: 1500,
    });
    await engine.pollEvents(tenant, connectionId);

    const paymentsAfterReturn = await db('invoice_payments')
      .where({ tenant, invoice_id: inv1 })
      .orderBy('created_at', 'asc');
    expect(paymentsAfterReturn).toHaveLength(3);
    expect(Number(paymentsAfterReturn[0].amount)).toBe(345000); // untouched!
    expect(Number(paymentsAfterReturn[1].amount)).toBe(-45000);
    expect(Number(paymentsAfterReturn[2].amount)).toBe(-345000);
    expect(paymentsAfterReturn[2].metadata).toMatchObject({
      origin: 'algapay',
      algapay_original_transaction_id: completedCheckout.payment.transaction_id,
      return_code: 'R01',
    });

    // Fees recorded separately: processing (250) + return (1500).
    const allFeesInv1 = await db('algapay_fee_records')
      .where({ tenant, invoice_id: inv1 })
      .orderBy('fee_kind', 'asc');
    expect(allFeesInv1.map((f) => ({ kind: f.fee_kind, amt: Number(f.amount_minor) }))).toEqual([
      { kind: 'processing', amt: completedCheckout.payment.fee_amount },
      { kind: 'return', amt: 1500 },
    ]);

    // Over-reversal (45000 + 345000 > 345000) recorded a durable discrepancy with append-only history.
    const overReversalDisc = await db('algapay_reconciliation_discrepancies')
      .where({ tenant, invoice_id: inv1, conflict_kind: 'reversal_mismatch' })
      .first();
    expect(overReversalDisc).toBeDefined();
    expect(overReversalDisc.status).toBe('open');
    expect(Array.isArray(overReversalDisc.history)).toBe(true);
    expect(overReversalDisc.history.length).toBeGreaterThanOrEqual(1);

    expect(publishedWorkflowEvents.filter((e) => e.eventType === 'PAYMENT_REVERSED')).toHaveLength(1);

    // ── Phase 4: Missing-Range Recovery via Paginated GET /v1/snapshot ───────
    const { invoiceId: inv2 } = await createInvoice(tenant, { totalAmount: 180000 });
    const { requestId: req2 } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId: inv2,
      amount: 180000,
    });
    const chk2 = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: req2,
      method: 'card',
      amount: 180000,
    });
    const done2 = await control<{ payment: { payment_id: string; transaction_id: string } }>(
      'algapay/actions/complete-collection-attempt',
      { connectionId: remoteConnectionId, attemptId: chk2.attempt.attempt_id },
    );
    await apiClient.createRefund(
      {
        payment_id: done2.payment.payment_id,
        amount: 30000,
        currency: 'USD',
        reason: 'Missed-range partial refund',
      },
      { idempotencyKey: `ref_${inv2}_1` },
    );

    // Simulate restore/outage where the local event cursor expired before polling inv2's events.
    await control('algapay/actions/expire-event-cursor', {
      connectionId: remoteConnectionId,
    });

    const recordedBeforeSnapshot = publishedWorkflowEvents.filter(
      (e) => e.eventType === 'PAYMENT_RECORDED',
    ).length;
    const refundedBeforeSnapshot = publishedWorkflowEvents.filter(
      (e) => e.eventType === 'PAYMENT_REFUNDED',
    ).length;

    const repairPoll = await engine.pollEvents(tenant, connectionId, {
      autoRepair: true,
    });
    expect(repairPoll.repairsTriggered).toBe(1);

    // Inv1 MUST NOT be duplicated by snapshot repair!
    expect(await db('invoice_payments').where({ tenant, invoice_id: inv1 })).toHaveLength(3);

    // Inv2 MUST have recovered its settled payment (+180000) and partial refund (-30000) once!
    const inv2Payments = await db('invoice_payments')
      .where({ tenant, invoice_id: inv2 })
      .orderBy('amount', 'desc');
    expect(inv2Payments).toHaveLength(2);
    expect(Number(inv2Payments[0].amount)).toBe(180000);
    expect(Number(inv2Payments[1].amount)).toBe(-30000);
    const inv2Row = await db('invoices').where({ tenant, invoice_id: inv2 }).first();
    expect(inv2Row.status).toBe('partially_applied');
    expect(
      publishedWorkflowEvents.filter((e) => e.eventType === 'PAYMENT_RECORDED').length -
        recordedBeforeSnapshot,
    ).toBe(1);
    expect(
      publishedWorkflowEvents.filter((e) => e.eventType === 'PAYMENT_REFUNDED').length -
        refundedBeforeSnapshot,
    ).toBe(1);
  });

  it('handles payment.failed (clearing pending ACH), refund.failed, dispute.opened/won/lost, and payout.paid/failed', async () => {
    const tenant = await createTenant(db, `Lifecycle Tenant ${randomUUID().slice(0, 6)}`);
    const { connectionId, remoteConnectionId, accessToken } = await connectTenant(tenant);
    const engine = makeMoneyEngine();

    // 1. payment.processing -> payment.failed clears pending ACH & emits PAYMENT_FAILED once.
    const { invoiceId: invFail } = await createInvoice(tenant, { totalAmount: 95000 });
    const { requestId: reqFail } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId: invFail,
      amount: 95000,
    });
    const failAttempt = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: reqFail,
      method: 'ach_debit',
      amount: 95000,
    });
    await engine.pollEvents(tenant, connectionId);
    expect(await hasAlgaPayPendingPayment(db, tenant, invFail)).toBe(true);

    await control('algapay/actions/fail-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: failAttempt.attempt.attempt_id,
      failureCode: 'insufficient_funds',
      failureMessage: 'Bank declined debit',
    });
    await engine.pollEvents(tenant, connectionId);

    expect(await hasAlgaPayPendingPayment(db, tenant, invFail)).toBe(false);
    expect(await db('invoice_payments').where({ tenant, invoice_id: invFail })).toHaveLength(0);
    expect(publishedWorkflowEvents.filter((e) => e.eventType === 'PAYMENT_FAILED')).toHaveLength(1);
    const overdueAfterFail = await db.transaction((trx) =>
      guardAlgaPayDelegatedInvoiceMutationInTx({
        trx,
        tenant,
        invoiceId: invFail,
        mutationKind: 'status_change',
        targetStatus: 'overdue',
      }),
    );
    expect(overdueAfterFail.allowed).toBe(true);

    // 2. Settle two invoices to test refund.failed, dispute won/lost, and payouts.
    const { invoiceId: invWon } = await createInvoice(tenant, { totalAmount: 50000 });
    const { requestId: reqWon } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId: invWon,
      amount: 50000,
    });
    const chkWon = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: reqWon,
      method: 'card',
      amount: 50000,
    });
    const doneWon = await control<{ payment: { payment_id: string; transaction_id: string; fee_amount: number } }>(
      'algapay/actions/complete-collection-attempt',
      { connectionId: remoteConnectionId, attemptId: chkWon.attempt.attempt_id },
    );

    const { invoiceId: invLost } = await createInvoice(tenant, { totalAmount: 60000 });
    const { requestId: reqLost } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId: invLost,
      amount: 60000,
    });
    const chkLost = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: reqLost,
      method: 'card',
      amount: 60000,
    });
    const doneLost = await control<{ payment: { payment_id: string; transaction_id: string } }>(
      'algapay/actions/complete-collection-attempt',
      { connectionId: remoteConnectionId, attemptId: chkLost.attempt.attempt_id },
    );
    await engine.pollEvents(tenant, connectionId);

    // Helper to dispatch an event directly through the registered handler + post-commit hooks.
    const dispatchEvent = async (event: AlgaPayEventEnvelope) => {
      const h = engine.registry.resolveEventHandler(event.type)!;
      const cbs: Array<() => Promise<void>> = [];
      const outcome = await syncStore.connectionTransaction(tenant, connectionId, async (tx) => {
        await tx.insertEventInbox(tenant, {
          connection_id: connectionId,
          event_id: event.event_id,
          sequence: event.sequence,
          schema_version: 1,
          event_type: event.type,
          external_reference: event.external_reference,
          request_id: event.request_id,
          request_revision: event.revision,
          occurred_at: new Date(event.occurred_at),
          payload: event.payload as Record<string, unknown>,
          status: 'received',
          applied_at: null,
        });
        return h({
          tenant,
          connectionId,
          event,
          tx,
          clock: () => host.clock.now(),
          rootKnex: db,
          onAfterCommit: (cb) => cbs.push(cb),
        });
      });
      for (const cb of cbs) await cb();
      return outcome;
    };

    // 3. refund.failed does not touch invoice_payments.
    await dispatchEvent({
      event_id: 'evt_refund_fail_1',
      sequence: 9001,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'refund.failed',
      external_reference: invWon,
      request_id: reqWon,
      revision: 1,
      payload: {
        refund_id: 'ref_fail_1',
        payment_id: doneWon.payment.payment_id,
        transaction_id: 'txn_ref_fail_1',
        allocation_id: 'alloc_ref_fail_1',
        original_transaction_id: doneWon.payment.transaction_id,
        amount: 10000,
        currency: 'USD',
        reason: 'Bank rejected refund',
        status: 'failed',
        failure_reason: 'Account closed',
      },
    });
    expect(await db('invoice_payments').where({ tenant, invoice_id: invWon })).toHaveLength(1);

    // 4. dispute.opened -> dispute.resolved (won): no AR reversal, discrepancy resolved.
    await dispatchEvent({
      event_id: 'evt_dsp_open_won',
      sequence: 9002,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.opened',
      external_reference: invWon,
      request_id: reqWon,
      revision: 1,
      payload: {
        dispute_id: 'dsp_won_1',
        payment_id: doneWon.payment.payment_id,
        transaction_id: 'txn_dsp_open_won',
        allocation_id: 'alloc_dsp_open_won',
        original_transaction_id: doneWon.payment.transaction_id,
        amount: 50000,
        currency: 'USD',
        reason: 'general',
        status: 'opened',
        evidence_due_by: new Date(host.clock.now().getTime() + 7 * 86400_000).toISOString(),
      },
    });
    expect(await db('invoice_payments').where({ tenant, invoice_id: invWon })).toHaveLength(1);
    const openDisputeRow = await db('algapay_disputes')
      .where({ tenant, dispute_id: 'dsp_won_1' })
      .first();
    expect(openDisputeRow.status).toBe('opened');

    // Currency-mismatched dispute.resolved (won) must quarantine BEFORE mutating dispute, delegation, or discrepancy state.
    const wonBadCurrOutcome = await dispatchEvent({
      event_id: 'evt_dsp_res_won_bad_curr',
      sequence: 90025,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.resolved',
      external_reference: invWon,
      request_id: reqWon,
      revision: 1,
      payload: {
        dispute_id: 'dsp_won_1',
        payment_id: doneWon.payment.payment_id,
        transaction_id: 'txn_dsp_res_won_bad_curr',
        allocation_id: 'alloc_dsp_res_won_bad_curr',
        original_transaction_id: doneWon.payment.transaction_id,
        amount: 50000,
        currency: 'EUR',
        reason: 'general',
        status: 'won',
        evidence_due_by: null,
      },
    });
    expect(wonBadCurrOutcome).toMatchObject({
      status: 'quarantined',
      discrepancyCode: 'currency_mismatch',
    });
    expect(
      (await db('algapay_disputes').where({ tenant, dispute_id: 'dsp_won_1' }).first()).status,
    ).toBe('opened');
    const delWonAfterBadCurr = await db('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invWon })
      .first();
    expect(delWonAfterBadCurr.coordination_state?.active_dispute?.dispute_id).toBe('dsp_won_1');
    expect(
      (
        await db('algapay_reconciliation_discrepancies')
          .where({ tenant, dedupe_key: 'dispute:dsp_won_1' })
          .first()
      ).status,
    ).toBe('open');
    expect(
      await db('algapay_reconciliation_discrepancies')
        .where({ tenant, dedupe_key: 'currency:txn_dsp_res_won_bad_curr', conflict_kind: 'currency' })
        .first(),
    ).toBeDefined();

    await dispatchEvent({
      event_id: 'evt_dsp_res_won',
      sequence: 9003,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.resolved',
      external_reference: invWon,
      request_id: reqWon,
      revision: 1,
      payload: {
        dispute_id: 'dsp_won_1',
        payment_id: doneWon.payment.payment_id,
        transaction_id: 'txn_dsp_res_won',
        allocation_id: 'alloc_dsp_res_won',
        original_transaction_id: doneWon.payment.transaction_id,
        amount: 50000,
        currency: 'USD',
        reason: 'general',
        status: 'won',
        evidence_due_by: null,
      },
    });
    expect(await db('invoice_payments').where({ tenant, invoice_id: invWon })).toHaveLength(1);
    const wonDisputeRow = await db('algapay_disputes')
      .where({ tenant, dispute_id: 'dsp_won_1' })
      .first();
    expect(wonDisputeRow.status).toBe('won');
    const wonDisc = await db('algapay_reconciliation_discrepancies')
      .where({ tenant, dedupe_key: 'dispute:dsp_won_1' })
      .first();
    expect(wonDisc.status).toBe('resolved');
    expect(wonDisc.history).toHaveLength(2);

    // Replayed dispute.resolved (won) must NOT append duplicate resolution history entries.
    await dispatchEvent({
      event_id: 'evt_dsp_res_won_replay',
      sequence: 90035,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.resolved',
      external_reference: invWon,
      request_id: reqWon,
      revision: 1,
      payload: {
        dispute_id: 'dsp_won_1',
        payment_id: doneWon.payment.payment_id,
        transaction_id: 'txn_dsp_res_won',
        allocation_id: 'alloc_dsp_res_won',
        original_transaction_id: doneWon.payment.transaction_id,
        amount: 50000,
        currency: 'USD',
        reason: 'general',
        status: 'won',
        evidence_due_by: null,
      },
    });
    const wonDiscAfterReplay = await db('algapay_reconciliation_discrepancies')
      .where({ tenant, dedupe_key: 'dispute:dsp_won_1' })
      .first();
    expect(wonDiscAfterReplay.status).toBe('resolved');
    expect(wonDiscAfterReplay.history).toHaveLength(2);

    // 5. dispute.opened -> currency-mismatched dispute.resolved (lost) -> valid dispute.resolved (lost).
    await dispatchEvent({
      event_id: 'evt_dsp_open_lost',
      sequence: 9004,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.opened',
      external_reference: invLost,
      request_id: reqLost,
      revision: 1,
      payload: {
        dispute_id: 'dsp_lost_1',
        payment_id: doneLost.payment.payment_id,
        transaction_id: 'txn_dsp_open_lost',
        allocation_id: 'alloc_dsp_open_lost',
        original_transaction_id: doneLost.payment.transaction_id,
        amount: 60000,
        currency: 'USD',
        reason: 'fraudulent',
        status: 'opened',
      },
    });

    // Currency-mismatched dispute.resolved (lost) must quarantine BEFORE marking dispute lost,
    // clearing active_dispute, or appending a false 'offsetting AR reversal posted' audit entry.
    const lostBadCurrOutcome = await dispatchEvent({
      event_id: 'evt_dsp_res_lost_bad_curr',
      sequence: 90045,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.resolved',
      external_reference: invLost,
      request_id: reqLost,
      revision: 1,
      payload: {
        dispute_id: 'dsp_lost_1',
        payment_id: doneLost.payment.payment_id,
        transaction_id: 'txn_dsp_res_lost_bad_curr',
        allocation_id: 'alloc_dsp_res_lost_bad_curr',
        original_transaction_id: doneLost.payment.transaction_id,
        amount: 60000,
        currency: 'EUR',
        reason: 'fraudulent',
        status: 'lost',
        evidence_due_by: null,
      },
    });
    expect(lostBadCurrOutcome).toMatchObject({
      status: 'quarantined',
      discrepancyCode: 'currency_mismatch',
    });
    expect(
      (await db('algapay_disputes').where({ tenant, dispute_id: 'dsp_lost_1' }).first()).status,
    ).toBe('opened');
    const delLostAfterBadCurr = await db('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invLost })
      .first();
    expect(delLostAfterBadCurr.coordination_state?.active_dispute?.dispute_id).toBe('dsp_lost_1');
    expect(delLostAfterBadCurr.coordination_state?.last_dispute_outcome).not.toBe('lost');
    const lostDiscBeforeValid = await db('algapay_reconciliation_discrepancies')
      .where({ tenant, dedupe_key: 'dispute:dsp_lost_1' })
      .first();
    expect(lostDiscBeforeValid.history).toHaveLength(1);
    expect(JSON.stringify(lostDiscBeforeValid.history)).not.toContain('offsetting AR reversal posted');
    expect(await db('invoice_payments').where({ tenant, invoice_id: invLost })).toHaveLength(1);
    expect(
      await db('algapay_reconciliation_discrepancies')
        .where({ tenant, dedupe_key: 'currency:txn_dsp_res_lost_bad_curr', conflict_kind: 'currency' })
        .first(),
    ).toBeDefined();

    await dispatchEvent({
      event_id: 'evt_dsp_res_lost',
      sequence: 9005,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.resolved',
      external_reference: invLost,
      request_id: reqLost,
      revision: 1,
      payload: {
        dispute_id: 'dsp_lost_1',
        payment_id: doneLost.payment.payment_id,
        transaction_id: 'txn_dsp_res_lost',
        allocation_id: 'alloc_dsp_res_lost',
        original_transaction_id: doneLost.payment.transaction_id,
        amount: 60000,
        currency: 'USD',
        reason: 'fraudulent',
        status: 'lost',
        evidence_due_by: null,
      },
    });
    const lostPayments = await db('invoice_payments')
      .where({ tenant, invoice_id: invLost })
      .orderBy('amount', 'desc');
    expect(lostPayments).toHaveLength(2);
    expect(Number(lostPayments[0].amount)).toBe(60000);
    expect(Number(lostPayments[1].amount)).toBe(-60000);
    expect(publishedWorkflowEvents.filter((e) => e.eventType === 'PAYMENT_REVERSED')).toHaveLength(1);

    // 6. payout.paid (no duplicate payment processing fees) & payout.failed (creates open discrepancy).
    const paidPayout = await control<{ payout: { payout_id: string } }>('algapay/actions/emit-payout', {
      connectionId: remoteConnectionId,
      paymentIds: [doneWon.payment.payment_id],
      status: 'paid',
    });
    const failedPayout = await control<{ payout: { payout_id: string } }>('algapay/actions/emit-payout', {
      connectionId: remoteConnectionId,
      paymentIds: [doneLost.payment.payment_id],
      status: 'failed',
      failureReason: 'Settlement bank rejected transfer',
    });
    await engine.pollEvents(tenant, connectionId);

    const payoutRows = await db('algapay_payouts')
      .where({ tenant, connection_id: connectionId })
      .orderBy('payout_id', 'asc');
    expect(payoutRows).toHaveLength(2);
    expect(payoutRows.find((p) => p.payout_id === paidPayout.payout.payout_id)?.status).toBe('paid');
    expect(payoutRows.find((p) => p.payout_id === failedPayout.payout.payout_id)?.failure_reason).toBe(
      'Settlement bank rejected transfer',
    );
    // Payout fee equaled already-recorded processing fee -> zero duplicate payout fee rows!
    const payoutFeeRows = await db('algapay_fee_records').where({
      tenant,
      connection_id: connectionId,
      fee_kind: 'payout',
    });
    expect(payoutFeeRows).toHaveLength(0);

    const payoutFailedDisc = await db('algapay_reconciliation_discrepancies')
      .where({ tenant, dedupe_key: `payout_failed:${failedPayout.payout.payout_id}` })
      .first();
    expect(payoutFailedDisc).toBeDefined();
    expect(payoutFailedDisc.status).toBe('open');
  });

  it('quarantines currency, identity (including missing original_transaction_id), overpayment, and non-payable voided-invoice conflicts while always recording completed external payments', async () => {
    const tenant = await createTenant(db, `Conflict Tenant ${randomUUID().slice(0, 6)}`);
    const { connectionId, accessToken } = await connectTenant(tenant);
    const engine = makeMoneyEngine();

    const dispatch = async (event: AlgaPayEventEnvelope) => {
      const h = engine.registry.resolveEventHandler(event.type)!;
      const cbs: Array<() => Promise<void>> = [];
      const outcome = await syncStore.connectionTransaction(tenant, connectionId, async (tx) => {
        await tx.insertEventInbox(tenant, {
          connection_id: connectionId,
          event_id: event.event_id,
          sequence: event.sequence,
          schema_version: 1,
          event_type: event.type,
          external_reference: event.external_reference,
          request_id: event.request_id,
          request_revision: event.revision,
          occurred_at: new Date(event.occurred_at),
          payload: event.payload as Record<string, unknown>,
          status: 'received',
          applied_at: null,
        });
        return h({
          tenant,
          connectionId,
          event,
          tx,
          clock: () => host.clock.now(),
          rootKnex: db,
          onAfterCommit: (cb) => cbs.push(cb),
        });
      });
      for (const cb of cbs) await cb();
      return outcome;
    };

    // 1. payment.processing -> currency-mismatched payment.succeeded (EUR settled on USD invoice):
    //    quarantined, ZERO AR rows inserted, transaction_kind updated to 'payment_quarantined',
    //    collection_pending cleared (while keeping reconciliation_required = true), and reordered
    //    payment.failed must not overwrite the quarantined transaction identity.
    const { invoiceId: invCurr } = await createInvoice(tenant, {
      totalAmount: 20000,
      currencyCode: 'USD',
    });
    const { requestId: reqCurr } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId: invCurr,
      amount: 20000,
    });
    await dispatch({
      event_id: 'evt_curr_processing',
      sequence: 100,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'payment.processing',
      external_reference: invCurr,
      request_id: reqCurr,
      revision: 1,
      payload: {
        payment_id: 'pay_eur_1',
        transaction_id: 'txn_eur_1',
        allocation_id: 'alloc_eur_1',
        attempt_id: 'att_eur_1',
        method: 'ach_debit',
        amount: 20000,
        fee_amount: 0,
        net_amount: 20000,
        currency: 'EUR',
        original_transaction_id: null,
      },
    });
    expect(await hasAlgaPayPendingPayment(db, tenant, invCurr)).toBe(true);
    expect(
      (await db('algapay_transaction_identities').where({ tenant, transaction_id: 'txn_eur_1' }).first())
        .transaction_kind,
    ).toBe('payment_processing');

    const currOutcome = await dispatch({
      event_id: 'evt_curr_mismatch',
      sequence: 101,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'payment.succeeded',
      external_reference: invCurr,
      request_id: reqCurr,
      revision: 1,
      payload: {
        payment_id: 'pay_eur_1',
        transaction_id: 'txn_eur_1',
        allocation_id: 'alloc_eur_1',
        attempt_id: 'att_eur_1',
        method: 'ach_debit',
        amount: 20000,
        fee_amount: 600,
        net_amount: 19400,
        currency: 'EUR',
        original_transaction_id: null,
      },
    });
    expect(currOutcome).toMatchObject({ status: 'quarantined', discrepancyCode: 'currency_mismatch' });
    expect(await db('invoice_payments').where({ tenant, invoice_id: invCurr })).toHaveLength(0);
    const currTxnAfter = await db('algapay_transaction_identities')
      .where({ tenant, transaction_id: 'txn_eur_1' })
      .first();
    expect(currTxnAfter.transaction_kind).toBe('payment_quarantined');
    expect(currTxnAfter.applied_at).toBeNull();
    const currDelAfter = await db('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invCurr })
      .first();
    expect(currDelAfter.state).toBe('open');
    expect(currDelAfter.coordination_state?.pending_payment).toBeNull();
    expect(currDelAfter.coordination_state?.reconciliation_required).toBe(true);
    expect(await hasAlgaPayPendingPayment(db, tenant, invCurr)).toBe(false);

    // Reordered payment.failed after currency quarantine must NOT overwrite payment_quarantined.
    await dispatch({
      event_id: 'evt_curr_reordered_fail',
      sequence: 1015,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'payment.failed',
      external_reference: invCurr,
      request_id: reqCurr,
      revision: 1,
      payload: {
        payment_id: 'pay_eur_1',
        transaction_id: 'txn_eur_1',
        allocation_id: 'alloc_eur_1',
        attempt_id: 'att_eur_1',
        method: 'ach_debit',
        amount: 20000,
        fee_amount: 0,
        net_amount: 0,
        currency: 'EUR',
        original_transaction_id: null,
        failure_code: 'reordered_failure',
        failure_message: 'Out-of-order failure event',
      },
    });
    const currTxnAfterFail = await db('algapay_transaction_identities')
      .where({ tenant, transaction_id: 'txn_eur_1' })
      .first();
    expect(currTxnAfterFail.transaction_kind).toBe('payment_quarantined');

    // 2. Missing original_transaction_id on return -> quarantined cleanly without FK crash.
    const missingOrigOutcome = await dispatch({
      event_id: 'evt_missing_orig',
      sequence: 102,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'payment.returned',
      external_reference: invCurr,
      request_id: reqCurr,
      revision: 1,
      payload: {
        payment_id: 'pay_unknown',
        transaction_id: 'txn_ret_orphan',
        allocation_id: 'alloc_ret_orphan',
        attempt_id: null,
        method: 'ach_debit',
        amount: 20000,
        fee_amount: 1500,
        net_amount: -21500,
        currency: 'USD',
        original_transaction_id: 'txn_never_existed',
        return_code: 'R01',
        return_reason: 'Insufficient Funds',
      },
    });
    expect(missingOrigOutcome).toMatchObject({
      status: 'quarantined',
      discrepancyCode: 'original_transaction_not_found',
    });

    // 3. Completed payment on a voided ('cancelled') invoice -> preserved in AR, status stays 'cancelled', discrepancy queued!
    const { invoiceId: invVoid } = await createInvoice(tenant, {
      totalAmount: 40000,
      status: 'cancelled',
      currencyCode: 'USD',
    });
    const { requestId: reqVoid } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId: invVoid,
      amount: 40000,
    });
    await dispatch({
      event_id: 'evt_void_paid',
      sequence: 103,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'payment.succeeded',
      external_reference: invVoid,
      request_id: reqVoid,
      revision: 1,
      payload: {
        payment_id: 'pay_void_1',
        transaction_id: 'txn_void_1',
        allocation_id: 'alloc_void_1',
        attempt_id: null,
        method: 'card',
        amount: 40000,
        fee_amount: 1190,
        net_amount: 38810,
        currency: 'USD',
        original_transaction_id: null,
      },
    });
    const voidPayments = await db('invoice_payments').where({ tenant, invoice_id: invVoid });
    expect(voidPayments).toHaveLength(1);
    expect(Number(voidPayments[0].amount)).toBe(40000);
    const voidInvoiceAfter = await db('invoices').where({ tenant, invoice_id: invVoid }).first();
    expect(voidInvoiceAfter.status).toBe('cancelled');
    const voidDisc = await db('algapay_reconciliation_discrepancies')
      .where({ tenant, invoice_id: invVoid, conflict_kind: 'non_payable_invoice' })
      .first();
    expect(voidDisc).toBeDefined();
    expect(voidDisc.status).toBe('open');

    // 4. Overpayment (50000 settled on 30000 invoice) -> gross 50000 recorded AND overpayment discrepancy persisted.
    const { invoiceId: invOver } = await createInvoice(tenant, {
      totalAmount: 30000,
      currencyCode: 'USD',
    });
    const { requestId: reqOver } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId: invOver,
      amount: 30000,
    });
    await dispatch({
      event_id: 'evt_overpay_1',
      sequence: 104,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'payment.succeeded',
      external_reference: invOver,
      request_id: reqOver,
      revision: 1,
      payload: {
        payment_id: 'pay_over_1',
        transaction_id: 'txn_over_1',
        allocation_id: 'alloc_over_1',
        attempt_id: null,
        method: 'card',
        amount: 50000,
        fee_amount: 1480,
        net_amount: 48520,
        currency: 'USD',
        original_transaction_id: null,
      },
    });
    const overPayments = await db('invoice_payments').where({ tenant, invoice_id: invOver });
    expect(overPayments).toHaveLength(1);
    expect(Number(overPayments[0].amount)).toBe(50000);
    const overDisc = await db('algapay_reconciliation_discrepancies')
      .where({ tenant, invoice_id: invOver, conflict_kind: 'overpayment' })
      .first();
    expect(overDisc).toBeDefined();
    expect(Number(overDisc.expected_amount_minor)).toBe(30000);
    expect(Number(overDisc.actual_amount_minor)).toBe(50000);

    // 5. Observability reports open review discrepancies without payer PII.
    const obs = await engine.getObservability(tenant);
    expect(obs.connections[0].reconciliationDiscrepancies.openReviewDiscrepancies).toBe(4);
    expect(obs.totals.reconciliationDiscrepancyCount).toBeGreaterThanOrEqual(4);
  });

  it('never fires post-commit workflow events when the sync transaction rolls back', async () => {
    const tenant = await createTenant(db, `Rollback Tenant ${randomUUID().slice(0, 6)}`);
    const { connectionId, accessToken } = await connectTenant(tenant);
    const { invoiceId } = await createInvoice(tenant, { totalAmount: 15000 });
    const { requestId } = await publishDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      invoiceId,
      amount: 15000,
    });

    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    const baseHandler = registry.resolveEventHandler('payment.succeeded')!;
    registry.registerEventHandler(
      'payment.succeeded',
      async (ctx) => {
        await baseHandler(ctx);
        throw new Error('simulated_db_failure_after_ar_write');
      },
      { replace: true },
    );

    const failingEngine = new AlgaPaySyncEngine({
      store: syncStore,
      secrets: secrets.store,
      config: CONFIG,
      registry,
      clock: () => host.clock.now(),
      clientFactory: makeClientFactory(),
    });

    const remoteConnId = (
      await db('algapay_connections').where({ tenant, connection_id: connectionId }).first()
    ).capabilities.remote_connection_id as string;

    const chk = await control<{ attempt: { attempt_id: string } }>('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnId,
      requestId,
      method: 'card',
      amount: 15000,
    });
    await control('algapay/actions/complete-collection-attempt', {
      connectionId: remoteConnId,
      attemptId: chk.attempt.attempt_id,
    });

    await expect(failingEngine.pollEvents(tenant, connectionId)).rejects.toThrow(
      'simulated_db_failure_after_ar_write',
    );
    expect(await db('invoice_payments').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);
    expect(publishedWorkflowEvents).toHaveLength(0);
  });
});
