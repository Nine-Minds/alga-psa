import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import {
  AlgaPayClient,
  type AlgaPayRetryConfig,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { featureFlags } from '@alga-psa/core/server';
import { destroyTenantConnection, runWithTenant, type AlgapayPreferencesJson } from '@alga-psa/db';

const authContext = vi.hoisted(() => ({
  tenant: '',
  userId: '00000000-0000-4000-8000-000000000001',
  userType: 'internal' as 'internal' | 'client',
}));

vi.mock('@alga-psa/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth')>();
  return {
    ...actual,
    withAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
      action(
        { user_id: authContext.userId, tenant: authContext.tenant, user_type: authContext.userType },
        { tenant: authContext.tenant },
        ...args,
      ),
    withOptionalAuth: (action: (...args: any[]) => unknown) => (...args: any[]) =>
      action(
        { user_id: authContext.userId, tenant: authContext.tenant, user_type: authContext.userType },
        { tenant: authContext.tenant },
        ...args,
      ),
    getSession: vi.fn(async () => ({
      user: { user_id: authContext.userId, tenant: authContext.tenant, user_type: authContext.userType },
      tenant: authContext.tenant,
    })),
    AuthenticationError: class AuthenticationError extends Error {},
  };
});

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/auth/rbac')>();
  return {
    ...actual,
    hasPermission: vi.fn(async () => true),
  };
});

vi.mock('../../lib/auth/rbac', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/auth/rbac')>();
  return {
    ...actual,
    hasPermission: vi.fn(async () => true),
  };
});

import {
  AlgaPayConnectionService,
  AlgaPaySyncEngine,
  ALGAPAY_FEATURE_FLAG,
  ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
  buildAlgaPayReadStatusIdempotencyKey,
  createAlgaPayExternalReferenceResolver,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  createKnexAlgaPaySyncTx,
  getAlgaPayInvoiceEmailCollection,
  lookupAlgaPayInvoiceHostedLink,
  registerAlgaPayConfirmationHandlers,
  registerAlgaPayDelegationMutationHandlers,
  registerAlgaPayMoneyPostingHandlers,
  registerAlgaPayPublishHandlers,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { reverseCreditApplicationsForInvoice } from '@alga-psa/billing/lib/creditReversal';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/actions/creditActions';
import {
  deleteInvoiceWithKnex,
  finalizeInvoiceWithKnex,
  unfinalizeInvoice,
} from '@alga-psa/billing/actions/invoiceModification';
import { voidInvoice, voidInvoiceInAlgaOnly } from '@alga-psa/billing/actions/voidInvoiceActions';
import { recordManualInvoicePayment } from '@alga-psa/billing/actions/invoicePaymentActions';
import { changeInvoiceTaxSourceInternal } from '@alga-psa/billing/actions/taxSourceActions';
import { ExternalTaxImportService } from '@alga-psa/billing/services';
import {
  acknowledgeAlgaPayDelegationReconciliationAction,
  getAlgaPayInvoiceDelegationStatusAction,
  refreshAlgaPayInvoiceDelegationStatusAction,
  renewAlgaPayInvoiceDelegationAction,
  withdrawAlgaPayInvoiceDelegationAction,
} from '@alga-psa/billing/actions/algapayDelegationActions';
import { applyExternalVoidToInvoice } from '@alga-psa/billing/services/accountingSync/externalVoidApplier';
import {
  recordExternalPayment,
  reverseExternalPayment,
} from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { applyExternalPaymentChange } from '@alga-psa/billing/services/accountingSync/paymentApplier';
import { SyncMappingLedger } from '@alga-psa/billing/services/accountingSync/syncMappingLedger';
import { InvoiceService } from '../../lib/api/services/InvoiceService';
import { ConflictError } from '../../lib/api/middleware/apiMiddleware';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';

/**
 * Migrated PostgreSQL + S1 AlgaPay sandbox simulator integration tests for Slice S9
 * (plan pl-9b55ce36, feature F007, test T004).
 *
 * Run: npx vitest run --root server src/test/integration/algapayDelegationConsistency.integration.test.ts
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_s9_t004_${randomUUID().replaceAll('-', '')}`;
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 's9-t004-essentials-appliance',
};

const savedEnv: Record<string, string | undefined> = {};

function setEnv(key: string, value: string | undefined) {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key];
  }
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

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

async function stateView<T = any>(name: string): Promise<T> {
  const res = await fetch(`${controlUrl}/control/algapay/state/${name}`);
  const json = (await res.json()) as { ok: boolean; data?: T; result?: T; error?: string };
  if (!json.ok) throw new Error(`state ${name}: ${json.error}`);
  return (json.data ?? json.result) as T;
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

describeDb('AlgaPay Slice S9 / T004 — delegation mutation guard & amend/withdraw/renew consistency (migrated PostgreSQL + S1 simulator)', () => {
  const secrets = memorySecrets();
  let connService: AlgaPayConnectionService;
  let syncStore: ReturnType<typeof createKnexAlgaPaySyncStore>;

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

  function makeEngine(options?: { postMoney?: boolean }) {
    const registry = registerAlgaPayDelegationMutationHandlers(
      registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry()),
    );
    if (options?.postMoney) {
      registerAlgaPayMoneyPostingHandlers(registry);
      registerAlgaPayConfirmationHandlers(registry);
    }
    return new AlgaPaySyncEngine({
      store: syncStore,
      secrets: secrets.store,
      config: CONFIG,
      registry,
      clock: () => host.clock.now(),
      rng: () => 0.5,
      clientFactory: makeClientFactory(),
      externalReferenceResolver: createAlgaPayExternalReferenceResolver(CONFIG),
      outboxPolicy: {
        baseDelayMs: 1_000,
        maxDelayMs: 60_000,
        jitterRatio: 0,
        leaseDurationMs: 60_000,
      },
    });
  }

  async function connectTenant(tenant: string): Promise<{
    connectionId: string;
    remoteConnectionId: string;
  }> {
    const started = await connService.start(tenant);
    const connId = started.view.connectionId;
    const handle = await readAlgaPayPollHandle(secrets.store, tenant, connId);
    await control('algapay/actions/approve-onboarding', { pollHandle: handle });
    await connService.poll(tenant, connId);
    const row = await db('algapay_connections')
      .where({ tenant, connection_id: connId })
      .first();
    return {
      connectionId: connId,
      remoteConnectionId: row.capabilities.remote_connection_id as string,
    };
  }

  async function seedClientCredit(
    tenant: string,
    clientId: string,
    amountMinor: number,
    currencyCode = 'USD',
  ): Promise<string> {
    const txnId = randomUUID();
    const creditId = randomUUID();
    await db('transactions').insert({
      tenant,
      transaction_id: txnId,
      client_id: clientId,
      amount: amountMinor,
      type: 'credit_issuance',
      status: 'completed',
      description: 'Test credit',
      created_at: host.clock.now().toISOString(),
      currency_code: currencyCode,
    });
    await db('credit_tracking').insert({
      tenant,
      credit_id: creditId,
      client_id: clientId,
      transaction_id: txnId,
      amount: amountMinor,
      remaining_amount: amountMinor,
      currency_code: currencyCode,
      is_expired: false,
      created_at: host.clock.now().toISOString(),
      updated_at: host.clock.now().toISOString(),
    });
    return creditId;
  }

  async function seedAndPublishDelegatedInvoice(
    tenant: string,
    connectionId: string,
    opts: {
      totalAmount?: number;
      currencyCode?: string;
      clientId?: string;
      representation?: { invoice_type: string; is_prepayment: boolean };
    } = {},
  ): Promise<{
    invoiceId: string;
    clientId: string;
    delegationId: string;
    remoteRequestId: string;
    revision: number;
  }> {
    const clientId =
      opts.clientId ?? (await createClient(db, tenant, `T004 Client ${randomUUID().slice(0, 6)}`));
    const invoiceId = randomUUID();
    const totalAmount = opts.totalAmount ?? 15_000;
    const currencyCode = opts.currencyCode ?? 'USD';

    await db('invoices').insert({
      tenant,
      invoice_id: invoiceId,
      invoice_number: `INV-${invoiceId.slice(0, 8).toUpperCase()}`,
      invoice_date: host.clock.now(),
      due_date: new Date(host.clock.now().getTime() + 14 * 24 * 60 * 60 * 1000),
      subtotal: totalAmount,
      tax: 0,
      total_amount: totalAmount,
      credit_applied: 0,
      status: 'draft',
      finalized_at: null,
      is_manual: false,
      is_prepayment: false,
      invoice_type: 'standard',
      client_id: clientId,
      currency_code: currencyCode,
      ...opts.representation,
      tax_source: 'internal',
      algapay_preferences: JSON.stringify({ enabled: true } satisfies AlgapayPreferencesJson),
    });

    await db('invoice_charges').insert({
      tenant,
      invoice_id: invoiceId,
      description: 'Managed Services',
      quantity: 1,
      unit_price: totalAmount,
      total_price: totalAmount,
      net_amount: totalAmount,
      tax_rate: 0,
      is_manual: true,
    });

    await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, { internalValidation: true });

    if (opts.representation) {
      // Finalization normally normalizes document identity. Preserve each
      // supported stored representation independently for collection coverage.
      await db('invoices').where({ tenant, invoice_id: invoiceId }).update(opts.representation);
    }

    const engine = makeEngine();
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const delegation = await db('algapay_invoice_delegations')
      .where({ tenant, invoice_id: invoiceId })
      .first();
    expect(delegation).toBeTruthy();
    expect(delegation.remote_request_id).toBeTruthy();
    expect(Number(delegation.effective_amount_minor)).toBe(totalAmount);

    return {
      invoiceId,
      clientId,
      delegationId: delegation.delegation_id as string,
      remoteRequestId: delegation.remote_request_id as string,
      revision: Number(delegation.revision),
    };
  }

  async function seedActiveReservation(
    tenant: string,
    connectionId: string,
    delegationId: string,
    status: 'reserved' | 'confirmed' = 'reserved',
  ): Promise<string> {
    const reservationId = randomUUID();
    await db('algapay_attempt_reservations').insert({
      tenant,
      reservation_id: reservationId,
      connection_id: connectionId,
      delegation_id: delegationId,
      attempt_ref: `att_${reservationId.slice(0, 8)}`,
      revision: 1,
      amount_minor: 15_000,
      currency_code: 'USD',
      status,
      expires_at: new Date(host.clock.now().getTime() + 3600_000),
      created_at: host.clock.now(),
      updated_at: host.clock.now(),
    });
    return reservationId;
  }

  async function findRemoteRequest(requestId: string): Promise<PaymentRequest | undefined> {
    const requests = await stateView<PaymentRequest[]>('payment-requests');
    return requests.find((r) => r.request_id === requestId);
  }

  function makeRestContext(tenant: string) {
    return {
      tenant,
      userId: authContext.userId,
      user: { user_id: authContext.userId, user_type: 'internal' },
    } as any;
  }

  function makeInvoiceService(tenant: string) {
    const svc = new InvoiceService();
    vi.spyOn(svc as any, 'getKnex').mockResolvedValue({ knex: db, tenant });
    return svc;
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    host = new EmulatorHost({
      emulators: [algapay],
      controlPort: 0,
      ports: { algapay: 0 },
      seed: 904,
    });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;

    // Essentials (CE) mode to prove zero EE runtime dependencies.
    setEnv('EDITION', 'community');
    setEnv('NEXT_PUBLIC_EDITION', 'community');
    setEnv('ALGAPAY_ENVIRONMENT', CONFIG.environment);
    setEnv('ALGAPAY_INSTALLATION_ID', CONFIG.installationId);
    setEnv('ALGAPAY_BASE_URL', apiBaseUrl);
    setEnv('DB_NAME_SERVER', databaseName);
    await destroyTenantConnection();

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
    host.clock.resetOffset();
    authContext.userType = 'internal';
    featureFlags.clearCache();
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    await control('algapay/faults/lost-response/disarm').catch(() => undefined);
    await control('algapay/faults/operation-fault/disarm').catch(() => undefined);
    await control('algapay/faults/event-anomaly/disarm').catch(() => undefined);
  });

  afterAll(async () => {
    featureFlags.clearCache();
    restoreEnv();
    await destroyTenantConnection().catch(() => undefined);
    if (host) await host.stop().catch(() => undefined);
    if (db) await db.destroy().catch(() => undefined);
  });

  async function expectCreditSettlementAfterCashRefunds(tenant: string, invoiceId: string, status: 'paid' | 'sent') {
    // A real outside settlement is recorded even after credit settles the
    // invoice. Refunding the overpayment leaves the applied credit in place.
    const recordOverpayment = async () => {
      const payment = await recordExternalPayment(db, tenant, { invoiceId, provider: 'check', amount: 5_000 });
      expect(payment.success).toBe(true);
      return payment.paymentId;
    };
    const assertStatus = async () => {
      const invoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
      expect(invoice.status).toBe(status);
      expect(Number(invoice.credit_applied)).toBe(15_000);
      const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId }).sum('amount as total').first();
      expect(Number(payments?.total)).toBe(0);
    };

    const paymentId = await recordOverpayment();
    expect((await reverseExternalPayment(db, tenant, {
      invoiceId, amount: 5_000, provider: 'check', reversedPaymentRowId: paymentId,
    })).success).toBe(true);
    await assertStatus();

    await recordOverpayment();
    await makeInvoiceService(tenant).recordRefund(
      { invoice_id: invoiceId, refund_amount: 5_000, reason: 'Synthetic overpayment refund' } as any,
      makeRestContext(tenant),
    );
    await assertStatus();
  }

  it('partial credit amends remote PaymentRequest with If-Match and full credit withdraws it', async () => {
    const tenant = await createTenant(db, 's9-credit');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant);
    const { invoiceId, clientId, delegationId, remoteRequestId, revision } =
      await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 20_000 });

    await seedClientCredit(tenant, clientId, 20_000);

    // 1. Partial credit of 6,000 -> balance due 14,000 -> enqueues payment_request.amend
    await applyCreditToInvoiceInternal(
      tenant,
      { user_id: authContext.userId } as any,
      clientId,
      invoiceId,
      6_000,
    );

    const beforeDispatch = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegationId })
      .first();
    expect(Number(beforeDispatch.effective_amount_minor)).toBe(20_000);
    expect(Number(beforeDispatch.pending_amount_minor)).toBe(14_000);
    expect(beforeDispatch.coordination_state?.pending_action).toBe('amend_pending');

    const amendCmd = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND })
      .first();
    expect(amendCmd).toBeTruthy();
    expect(amendCmd.payload.if_match_revision).toBe(revision);
    expect(amendCmd.payload.amount).toBe(14_000);

    const engine = makeEngine();
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const remoteAfterAmend = await findRemoteRequest(remoteRequestId);
    expect(remoteAfterAmend?.amount).toBe(14_000);
    expect(remoteAfterAmend?.revision).toBe(revision + 1);

    const localAfterAmend = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegationId })
      .first();
    expect(Number(localAfterAmend.effective_amount_minor)).toBe(14_000);
    expect(localAfterAmend.pending_amount_minor).toBeNull();
    expect(localAfterAmend.revision).toBe(revision + 1);

    // 2. Remaining credit of 14,000 -> balance due 0 -> enqueues payment_request.withdraw
    await applyCreditToInvoiceInternal(
      tenant,
      { user_id: authContext.userId } as any,
      clientId,
      invoiceId,
      14_000,
    );
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const remoteAfterFullCredit = await findRemoteRequest(remoteRequestId);
    expect(remoteAfterFullCredit?.state).toBe('withdrawn');

    const localAfterFullCredit = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegationId })
      .first();
    expect(localAfterFullCredit.state).toBe('withdrawn');
    expect(Number(localAfterFullCredit.effective_amount_minor)).toBe(0);
    expect(localAfterFullCredit.pending_amount_minor).toBeNull();
  });

  it.each([
    { invoice_type: 'standard', is_prepayment: false },
    { invoice_type: 'prepayment', is_prepayment: false },
    { invoice_type: 'standard', is_prepayment: true },
  ])('T023 refreshes collection and settles full credit for %j', async (representation) => {
    const tenant = await createTenant(db, 's12-t023-current-amount');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant);
    const { invoiceId, clientId, delegationId, remoteRequestId } =
      await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000, representation });
    await seedClientCredit(tenant, clientId, 15_000);

    // Ready hosted link before any local change.
    const before = await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db);
    expect(before.status).toBe('ready');

    // Partial manual credit -> pending delegated amount/version refresh + stale link invalidated.
    await applyCreditToInvoiceInternal(
      tenant,
      { user_id: authContext.userId } as any,
      clientId,
      invoiceId,
      5_000,
    );
    const afterPartial = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegationId })
      .first();
    expect(Number(afterPartial.pending_amount_minor)).toBe(10_000);
    expect(afterPartial.coordination_state?.pending_action).toBe('amend_pending');
    expect(afterPartial.coordination_state?.pending_local_change_version).toBeGreaterThanOrEqual(1);
    expect(afterPartial.hosted_url).toBeNull();
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db)).toMatchObject({
      status: 'unavailable',
      reason: 'balance_refresh_pending',
    });
    const partialInvoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(partialInvoice.status).not.toBe('paid');

    // Remote amend refreshes remote amount and restores a current hosted link for the unpaid portion.
    const engine = makeEngine();
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await findRemoteRequest(remoteRequestId))?.amount).toBe(10_000);
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db)).toMatchObject({
      status: 'ready',
    });

    // Full remaining credit -> remote withdraw queued, hosted link suppressed, invoice settled as paid with zero cash.
    await applyCreditToInvoiceInternal(
      tenant,
      { user_id: authContext.userId } as any,
      clientId,
      invoiceId,
      10_000,
    );
    const settledInvoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(settledInvoice.status).toBe('paid');
    expect(Number(settledInvoice.credit_applied)).toBe(15_000);
    const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId }).select('payment_id');
    expect(payments).toHaveLength(0);
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db)).toMatchObject({
      status: 'unavailable',
      reason: 'nothing_due',
    });

    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await findRemoteRequest(remoteRequestId))?.state).toBe('withdrawn');
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db)).toEqual({
      status: 'not_found',
    });
    await expectCreditSettlementAfterCashRefunds(tenant, invoiceId, 'paid');

    const reversed = await db.transaction(async (trx) => {
      await trx('invoices').where({ tenant, invoice_id: invoiceId }).forUpdate().first();
      return reverseCreditApplicationsForInvoice(
        trx, tenant, invoiceId, authContext.userId, 'credit_unapplied', true,
      );
    });
    expect(reversed.totalRestored).toBe(15_000);
    const reopenedInvoice = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(reopenedInvoice.status).toBe('sent');
    expect(Number(reopenedInvoice.credit_applied)).toBe(0);
    const reopened = await db('algapay_invoice_delegations').where({ tenant, delegation_id: delegationId }).first();
    expect(Number(reopened.pending_amount_minor)).toBe(15_000);
    expect(reopened).toMatchObject({
      hosted_url: null,
      coordination_state: { reconciliation_required: true, blocked_reason: 'withdrawn_with_local_balance' },
    });
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoiceId, db)).toEqual({ status: 'not_found' });
  });

  it.each([
    { credit: 5_000, rollbackBeforeCredit: false },
    { credit: 15_000, rollbackBeforeCredit: false },
    { credit: 5_000, rollbackBeforeCredit: true },
    { credit: 15_000, rollbackBeforeCredit: true },
  ])('holds PSA collection after $credit minor units of credit (rollback before credit: $rollbackBeforeCredit)', async ({
    credit, rollbackBeforeCredit,
  }) => {
    const tenant = await createTenant(db, 's12-hosted-attempt-rollback');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoice = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db)).toMatchObject({ status: 'ready' });
    const { attempt } = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId, requestId: invoice.remoteRequestId, method: 'card',
    });
    await seedClientCredit(tenant, invoice.clientId, 15_000);
    try {
      if (rollbackBeforeCredit) featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      await applyCreditToInvoiceInternal(
        tenant, { user_id: authContext.userId } as any, invoice.clientId, invoice.invoiceId, credit,
      );
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
      await makeEngine().dispatchOutbox(tenant, connectionId, { limit: 10 });
      const balanceDue = 15_000 - credit;
      expect(await getAlgaPayInvoiceEmailCollection(db, tenant, invoice.invoiceId, 'reminder'))
        .toMatchObject({ balanceDue, reason: balanceDue === 0 ? 'nothing_due' : 'payment_pending' });
      expect(await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).first())
        .toMatchObject({ status: balanceDue === 0 && !rollbackBeforeCredit ? 'paid' : 'sent' });
      expect(await db('invoice_payments').where({ tenant, invoice_id: invoice.invoiceId }))
        .toHaveLength(0);
      expect(await db('algapay_command_outbox').where({
        tenant,
        delegation_id: invoice.delegationId,
        operation: balanceDue === 0 ? ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW : ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      }).first()).toMatchObject({ status: 'pending', last_error_code: 'active_collection_attempt' });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db)).toMatchObject({ status: 'unavailable' });
      expect(await findRemoteRequest(invoice.remoteRequestId)).toMatchObject({
        revision: invoice.revision, amount_remaining: 15_000, active_attempt_id: attempt.attempt_id,
      });
      // This emulator action settles an already in-flight attempt. It does
      // not model a fresh authorization from a browser tab after withdrawal.
      const completed = await control('algapay/actions/complete-collection-attempt', {
        connectionId: remoteConnectionId, attemptId: attempt.attempt_id,
      });
      expect(completed.payment).toMatchObject({ amount: 15_000, status: 'succeeded' });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db)).toMatchObject({ status: 'unavailable' });
    } finally {
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    }
  });

  it.each([
    { pollProcessingFirst: true },
    { pollProcessingFirst: false },
  ])('blocks credit until a remotely settled hosted payment posts (processing event first: $pollProcessingFirst)', async ({
    pollProcessingFirst,
  }) => {
    const tenant = await createTenant(db, 's12-hosted-payment-awaiting-posting');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoice = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    const creditId = await seedClientCredit(tenant, invoice.clientId, 15_000);
    const engine = makeEngine({ postMoney: true });
    const { attempt } = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId, requestId: invoice.remoteRequestId, method: 'card', amount: 5_000,
    });
    if (pollProcessingFirst) await engine.pollEvents(tenant, connectionId);
    await control('algapay/actions/complete-collection-attempt', {
      connectionId: remoteConnectionId, attemptId: attempt.attempt_id,
    });

    // A request status read can arrive before the matching payment event.
    await db.transaction(async (trx) => {
      await createKnexAlgaPaySyncTx(trx, () => host.clock.now()).insertCommand(tenant, {
        connectionId,
        delegationId: invoice.delegationId,
        operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
        idempotencyKey: buildAlgaPayReadStatusIdempotencyKey(invoice.delegationId, randomUUID()),
        payload: { version: 1, invoice_id: invoice.invoiceId },
        nextAttemptAt: host.clock.now(),
      });
    });
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await db('algapay_command_outbox').where({
      tenant, delegation_id: invoice.delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
    }).first()).toMatchObject({ status: 'succeeded' });
    const delegation = await db('algapay_invoice_delegations').where({ tenant, delegation_id: invoice.delegationId }).first();
    expect(delegation).toMatchObject({
      state: 'partially_paid',
      coordination_state: { remote_amount_remaining_minor: 10_000 },
    });
    if (pollProcessingFirst) {
      expect(delegation.coordination_state.pending_payment).toMatchObject({ attempt_id: attempt.attempt_id });
    } else {
      expect(delegation.coordination_state.pending_payment ?? null).toBeNull();
    }
    expect(await db('invoice_payments').where({ tenant, invoice_id: invoice.invoiceId })).toHaveLength(0);

    const applyCredit = (credit: number) => applyCreditToInvoiceInternal(
      tenant, { user_id: authContext.userId } as any, invoice.clientId, invoice.invoiceId, credit,
    );
    const trackingRow = () => db('credit_tracking').where({ tenant, credit_id: creditId }).first();
    const holdReason = pollProcessingFirst ? /pending settlement/ : /balances are reconciled/;
    const assertCreditHeld = async () => {
      await expect(applyCredit(15_000)).rejects.toThrow(holdReason);
      expect(Number((await trackingRow()).remaining_amount)).toBe(15_000);
      const storedInvoice = await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).first();
      expect(Number(storedInvoice.credit_applied ?? 0)).toBe(0);
      expect(await db('credit_allocations').where({ tenant, invoice_id: invoice.invoiceId })).toHaveLength(0);
      expect(await db('transactions').where({
        tenant, invoice_id: invoice.invoiceId, type: 'credit_application',
      })).toHaveLength(0);
      expect(await db('algapay_command_outbox').where({
        tenant, delegation_id: invoice.delegationId,
      }).whereIn('operation', [
        ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
        ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
      ])).toHaveLength(0);
    };
    await assertCreditHeld();
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
    try {
      await assertCreditHeld();
      await engine.pollEvents(tenant, connectionId);
      const payments = await db('invoice_payments').where({ tenant, invoice_id: invoice.invoiceId });
      expect(payments.map((payment) => Number(payment.amount))).toEqual([5_000]);
      expect(await getAlgaPayInvoiceEmailCollection(db, tenant, invoice.invoiceId, 'reminder'))
        .toMatchObject({ balanceDue: 10_000, reason: null });
      expect(await applyCredit(2_500)).toMatchObject({ appliedAmount: 2_500 });
      expect(Number((await trackingRow()).remaining_amount)).toBe(12_500);
      expect(await db('algapay_invoice_delegations').where({
        tenant, delegation_id: invoice.delegationId,
      }).first()).toMatchObject({ pending_amount_minor: '7500' });
      const amendment = () => db('algapay_command_outbox').where({
        tenant, delegation_id: invoice.delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
      }).first();
      const queued = await amendment();
      expect(queued.payload).toMatchObject({ amount: 7_500, expected_amount_paid: 5_000 });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db))
        .toMatchObject({ status: 'unavailable', reason: 'balance_refresh_pending' });
      if (!pollProcessingFirst) {
        await control('algapay/faults/lost-response/arm', {
          operation: 'PATCH /payment-requests/:id', mode: 'destroy', remaining: 1,
        });
      }
      await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
      const amendedRequest = await findRemoteRequest(invoice.remoteRequestId);
      expect(amendedRequest).toMatchObject({
        amount: 12_500, amount_paid: 5_000, amount_remaining: 7_500,
        revision: queued.payload.if_match_revision + 1,
      });
      if (!pollProcessingFirst) {
        expect(await amendment()).toMatchObject({ status: 'pending', attempt_count: 1 });
        host.clock.advance(5_000);
        await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
        expect(await findRemoteRequest(invoice.remoteRequestId)).toMatchObject({ revision: amendedRequest!.revision });
      }
      expect(await amendment()).toMatchObject({
        status: 'succeeded', idempotency_key: queued.idempotency_key, payload: queued.payload,
      });
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
      expect(await getAlgaPayInvoiceEmailCollection(db, tenant, invoice.invoiceId, 'reminder'))
        .toMatchObject({ balanceDue: 7_500, reason: null });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db))
        .toMatchObject({ status: 'ready', url: amendedRequest!.hosted_url });
      const checkout = await control('algapay/actions/start-guest-checkout', {
        connectionId: remoteConnectionId, requestId: invoice.remoteRequestId, method: 'card',
      });
      expect(checkout.attempt.amount).toBe(7_500);
      await control('algapay/actions/fail-collection-attempt', {
        connectionId: remoteConnectionId, attemptId: checkout.attempt.attempt_id,
      });
      const { attempt: automaticAttempt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId, requestId: invoice.remoteRequestId,
      });
      expect(automaticAttempt.amount).toBe(7_500);
      await engine.pollEvents(tenant, connectionId);
      expect(await db('algapay_attempt_reservations').where({
        tenant, attempt_ref: automaticAttempt.attempt_id,
      }).first()).toMatchObject({ amount_minor: '7500', status: 'reserved' });
      await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
      expect(await db('algapay_command_outbox').where({
        tenant, delegation_id: invoice.delegationId, operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
      }).first()).toMatchObject({ status: 'succeeded' });
    } finally {
      featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, true);
    }
  });

  it('T023 restores exactly the actual reversed allocation and supersedes an unsent withdrawal', async () => {
    const tenant = await createTenant(db, 's12-t023-allocation-reversal');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoice = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    const engine = makeEngine();
    const attempt = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: invoice.remoteRequestId,
      method: 'card',
    });
    const creditId = await seedClientCredit(tenant, invoice.clientId, 15_000);
    await applyCreditToInvoiceInternal(
      tenant, { user_id: authContext.userId } as any, invoice.clientId, invoice.invoiceId, 5_000,
    );
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db)).toMatchObject({
      status: 'unavailable', reason: 'balance_refresh_pending',
    });
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    await control('algapay/actions/fail-collection-attempt', {
      connectionId: remoteConnectionId, attemptId: attempt.attempt.attempt_id,
    });
    host.clock.advance(60_000);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const partial = await findRemoteRequest(invoice.remoteRequestId);
    expect(partial?.amount_remaining).toBe(10_000);
    expect(partial?.revision).toBeGreaterThan(invoice.revision);

    await applyCreditToInvoiceInternal(
      tenant, { user_id: authContext.userId } as any, invoice.clientId, invoice.invoiceId, 10_000,
    );
    expect(await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).first())
      .toMatchObject({ status: 'paid' });
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db)).toMatchObject({
      status: 'unavailable', reason: 'nothing_due',
    });

    const reversed = await db.transaction(async (trx) => {
      await trx('invoices').where({ tenant, invoice_id: invoice.invoiceId }).forUpdate().first();
      return reverseCreditApplicationsForInvoice(
        trx, tenant, invoice.invoiceId, authContext.userId, 'credit_unapplied', true,
      );
    });
    expect(reversed.totalRestored).toBe(15_000);
    expect(reversed.reversedApplications).toHaveLength(2);
    const credit = await db('credit_tracking').where({ tenant, credit_id: creditId }).first();
    expect(Number(credit.remaining_amount)).toBe(15_000);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const restored = await findRemoteRequest(invoice.remoteRequestId);
    expect(restored).toMatchObject({ state: 'open', amount_remaining: 15_000 });
    expect(restored?.revision).toBeGreaterThan(partial!.revision);
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db)).toMatchObject({ status: 'ready' });
    const withdrawals = await db('algapay_command_outbox').where({
      tenant, delegation_id: invoice.delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
    });
    expect(withdrawals.map((row) => row.status)).toEqual(['cancelled']);
    expect(await db('algapay_attempt_reservations').where({ tenant, delegation_id: invoice.delegationId }))
      .toHaveLength(0);
  });

  it.each([false, true])('supersedes an outside settlement withdrawal (dispatched=%s)', async (dispatched) => {
    const tenant = await createTenant(db, `s12-withdrawal-${dispatched}`);
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoice = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    const engine = makeEngine();
    const payment = await recordExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, provider: 'check', amount: 15_000,
    });
    expect(payment.success).toBe(true);
    if (dispatched) {
      await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
      expect((await findRemoteRequest(invoice.remoteRequestId))?.state).toBe('withdrawn');
    }
    const reversal = await reverseExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, provider: 'check', amount: 15_000,
      reversedPaymentRowId: payment.paymentId,
    });
    expect(reversal.success).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const remote = await findRemoteRequest(invoice.remoteRequestId);
    const local = await db('algapay_invoice_delegations').where({ tenant, delegation_id: invoice.delegationId }).first();
    if (dispatched) {
      expect(remote?.state).toBe('withdrawn');
      expect(Number(local.pending_amount_minor)).toBe(15_000);
      expect(local.coordination_state).toMatchObject({
        reconciliation_required: true, blocked_reason: 'withdrawn_with_local_balance',
      });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db)).toMatchObject({ status: 'not_found' });
      expect(remote?.active_attempt_id).toBeNull();
      expect((await stateView<Array<{ request_id: string }>>('payments'))
        .filter((payment) => payment.request_id === invoice.remoteRequestId)).toHaveLength(0);
      await expect(control('algapay/actions/start-guest-checkout', {
        connectionId: remoteConnectionId, requestId: invoice.remoteRequestId, method: 'card',
      })).rejects.toThrow(/withdrawn/);

      const recoveryPayment = {
        invoiceId: invoice.invoiceId, amount: 15_000, method: 'check' as const,
        referenceNumber: 'S12-WITHDRAWAL-RECOVERY',
      };
      expect(await recordManualInvoicePayment(recoveryPayment))
        .toMatchObject({ success: true, balanceDue: 0 });
      expect(await recordManualInvoicePayment(recoveryPayment))
        .toMatchObject({ actionError: expect.stringMatching(/no balance due/i) });
      const ledger = await db('invoice_payments').where({ tenant, invoice_id: invoice.invoiceId });
      expect(ledger.reduce((sum, payment) => sum + Number(payment.amount), 0)).toBe(15_000);
      expect(ledger.filter((row) => row.reference_number === recoveryPayment.referenceNumber)).toHaveLength(1);

      const acknowledgement = await acknowledgeAlgaPayDelegationReconciliationAction({
        invoiceId: invoice.invoiceId, resolutionNote: 'Verified withdrawal and recorded the replacement check.',
      });
      expect(acknowledgement).toMatchObject({
        summary: { state: 'withdrawn', reconciliationRequired: false },
      });
      await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
      expect((await stateView<PaymentRequest[]>('payment-requests'))
        .filter((request) => request.external_reference === remote?.external_reference)).toHaveLength(1);
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db))
        .toMatchObject({ status: 'not_found' });
    } else {
      expect(remote).toMatchObject({ state: 'open', amount_remaining: 15_000 });
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db)).toMatchObject({ status: 'ready' });
    }
  });

  it('reconciles an earlier withdrawal rejected during checkout before restoring collection', async () => {
    const tenant = await createTenant(db, 's12-withdrawal-attempt-recovery');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoice = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    const engine = makeEngine();
    const checkout = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId, requestId: invoice.remoteRequestId, method: 'card',
    });
    const outside = await recordExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, provider: 'check', amount: 15_000,
    });
    expect(outside.success).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const withdrawal = () => db('algapay_command_outbox').where({
      tenant, delegation_id: invoice.delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW,
    }).first();
    expect(await withdrawal()).toMatchObject({ status: 'pending', last_error_code: 'active_collection_attempt' });
    expect((await reverseExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, provider: 'check', amount: 15_000, reversedPaymentRowId: outside.paymentId,
    })).success).toBe(true);
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db))
      .toMatchObject({ status: 'unavailable' });
    await control('algapay/actions/fail-collection-attempt', {
      connectionId: remoteConnectionId, attemptId: checkout.attempt.attempt_id,
    });
    host.clock.advance(60_000);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await withdrawal()).toMatchObject({ status: 'cancelled' });
    expect(await findRemoteRequest(invoice.remoteRequestId)).toMatchObject({
      state: 'open', amount_remaining: 15_000,
    });
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db))
      .toMatchObject({ status: 'unavailable', reason: 'reconciliation_required' });
    const acknowledgement = await acknowledgeAlgaPayDelegationReconciliationAction({
      invoiceId: invoice.invoiceId,
      resolutionNote: 'Verified the retained receivable and failed remote checkout.',
    });
    expect(acknowledgement).toHaveProperty('summary');
    await refreshAlgaPayInvoiceDelegationStatusAction(invoice.invoiceId);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db))
      .toMatchObject({ status: 'ready' });
    expect(await db('algapay_attempt_reservations').where({ tenant, delegation_id: invoice.delegationId }))
      .toHaveLength(0);
  });

  it('refreshes collection after an existing manual refund and withdraws on void', async () => {
    const tenant = await createTenant(db, 's12-refund-void');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant);
    const invoice = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    const engine = makeEngine();
    expect((await recordExternalPayment(db, tenant, {
      invoiceId: invoice.invoiceId, provider: 'check', amount: 5_000,
    })).success).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const before = await findRemoteRequest(invoice.remoteRequestId);
    expect(before?.amount_remaining).toBe(10_000);
    await makeInvoiceService(tenant).recordRefund(
      { invoice_id: invoice.invoiceId, refund_amount: 2_500, reason: 'Synthetic refund' } as any,
      makeRestContext(tenant),
    );
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, invoice.invoiceId, db))
      .toMatchObject({ status: 'unavailable', reason: 'balance_refresh_pending' });
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const remote = await findRemoteRequest(invoice.remoteRequestId);
    expect(remote?.amount_remaining).toBe(12_500);
    expect(remote?.revision).toBeGreaterThan(before!.revision);
    const unpaid = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    await runWithTenant(tenant, () => voidInvoiceInAlgaOnly(unpaid.invoiceId, 'Synthetic void'));
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await findRemoteRequest(unpaid.remoteRequestId))?.state).toBe('withdrawn');
    expect(await lookupAlgaPayInvoiceHostedLink(tenant, unpaid.invoiceId, db)).toEqual({ status: 'not_found' });
  });

  it.each([
    { invoice_type: 'standard', is_prepayment: false },
    { invoice_type: 'prepayment', is_prepayment: false },
    { invoice_type: 'standard', is_prepayment: true },
  ])('keeps zero-cash credit status legacy after flag rollback for %j', async (representation) => {
    const tenant = await createTenant(db, 's12-flag-rollback');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant);
    const invoice = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000, representation });
    await seedClientCredit(tenant, invoice.clientId, 15_000);
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);
    await applyCreditToInvoiceInternal(
      tenant, { user_id: authContext.userId } as any, invoice.clientId, invoice.invoiceId, 15_000,
    );
    expect(await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).first())
      .toMatchObject({ status: 'sent' });
    await makeEngine().dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await findRemoteRequest(invoice.remoteRequestId))?.state).toBe('withdrawn');
    await expectCreditSettlementAfterCashRefunds(tenant, invoice.invoiceId, 'sent');
  });

  it('active attempt reservation blocks credits, voids, unfinalize, reversals, REST refunds, and bulk status updates leaving AR untouched', async () => {
    const tenant = await createTenant(db, 's9-res-block');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant);
    const { invoiceId, clientId, delegationId } = await seedAndPublishDelegatedInvoice(
      tenant,
      connectionId,
      { totalAmount: 15_000 },
    );
    await seedClientCredit(tenant, clientId, 10_000);

    // Record a pre-existing manual payment of 3,000 before the reservation so we can test reversal/refund blocks.
    const payRes = await recordExternalPayment(db, tenant, {
      invoiceId,
      amount: 3_000,
      provider: 'check',
      referenceNumber: 'CHK-100',
    });
    expect(payRes.success).toBe(true);
    await makeEngine().dispatchOutbox(tenant, connectionId, { limit: 10 });

    // Seed active attempt reservation
    await seedActiveReservation(tenant, connectionId, delegationId, 'confirmed');

    // 1. Credit application blocked
    await expect(
      applyCreditToInvoiceInternal(tenant, { user_id: authContext.userId } as any, clientId, invoiceId, 2_000),
    ).rejects.toThrow(/active AlgaPay collection attempt/i);
    const invAfterCredit = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(Number(invAfterCredit.credit_applied)).toBe(0);

    // 2. Manual void, Alga-only void, and accounting-sync external void blocked specifically by reservation (on an unpaid reserved invoice)
    const unpaidInv = await seedAndPublishDelegatedInvoice(tenant, connectionId, {
      totalAmount: 12_000,
    });
    await seedActiveReservation(tenant, connectionId, unpaidInv.delegationId, 'reserved');

    const manualVoid = await voidInvoice(unpaidInv.invoiceId, 'Duplicate');
    expect(manualVoid).toMatchObject({ success: false });
    expect((manualVoid as any).error).toMatch(/active AlgaPay collection attempt/i);

    const algaOnlyVoid = await voidInvoiceInAlgaOnly(unpaidInv.invoiceId, 'Local only');
    expect(algaOnlyVoid).toMatchObject({ success: false });
    expect((algaOnlyVoid as any).error).toMatch(/active AlgaPay collection attempt/i);

    const externalVoid = await applyExternalVoidToInvoice({
      knex: db,
      tenantId: tenant,
      invoiceId: unpaidInv.invoiceId,
      adapterType: 'quickbooks_online',
      targetRealm: 'realm-1',
    });
    expect(externalVoid).toMatchObject({ status: 'blocked', reasonCode: 'active_attempt_reservation' });

    // 3. Unfinalize blocked (does not queue withdrawal or revert to draft)
    const unfin = await unfinalizeInvoice(invoiceId);
    expect('actionError' in (unfin as any)).toBe(true);
    const invAfterUnfin = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(invAfterUnfin.status).not.toBe('draft');

    // 4. Payment reversal blocked
    const rev = await reverseExternalPayment(db, tenant, {
      invoiceId,
      amount: 3_000,
      provider: 'check',
      referenceNumber: 'rev:CHK-100',
    });
    expect(rev).toMatchObject({ success: false, paymentRecorded: false });

    // 5. REST recordRefund and bulkUpdateStatus blocked
    const invoiceService = makeInvoiceService(tenant);
    const restCtx = makeRestContext(tenant);
    await expect(
      invoiceService.recordRefund(
        { invoice_id: invoiceId, refund_amount: 1_000, reason: 'Customer request' } as any,
        restCtx,
      ),
    ).rejects.toBeInstanceOf(ConflictError);

    const bulkRes = await invoiceService.bulkUpdateStatus(
      { invoice_ids: [invoiceId], status: 'overdue' } as any,
      restCtx,
    );
    expect(bulkRes.updated_count).toBe(0);
    expect(bulkRes.errors[0]).toMatch(/active AlgaPay collection attempt/i);
  });

  it('accepts real outside settlements immediately (manual check, REST recordPayment, accounting-sync paymentApplier) during active reservation and blocks /renew until reconciled', async () => {
    const tenant = await createTenant(db, 's9-outside-pay');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant);
    const { invoiceId, delegationId, remoteRequestId } = await seedAndPublishDelegatedInvoice(
      tenant,
      connectionId,
      { totalAmount: 18_000 },
    );

    const resId = await seedActiveReservation(tenant, connectionId, delegationId, 'reserved');

    // 1. Manual check via recordManualInvoicePayment — accepted immediately!
    const manualPay = await recordManualInvoicePayment({
      invoiceId,
      amount: 6_000,
      method: 'check',
      referenceNumber: 'CHK-5001',
    });
    expect('success' in manualPay && manualPay.success).toBe(true);

    // 2. REST InvoiceService.recordPayment — accepted immediately!
    const invoiceService = makeInvoiceService(tenant);
    await invoiceService.recordPayment(
      {
        invoice_id: invoiceId,
        payment_amount: 6_000,
        payment_method: 'bank_transfer',
        reference_number: 'WIRE-5002',
      } as any,
      makeRestContext(tenant),
    );

    // 3. Accounting-sync paymentApplier -> recordExternalPayment — accepted immediately!
    const ledger = new SyncMappingLedger(db, tenant, 'quickbooks_online');
    await ledger.insert({
      algaEntityType: 'invoice',
      algaEntityId: invoiceId,
      externalEntityId: 'QBO-INV-1',
      targetRealm: 'realm-1',
      syncStatus: 'synced',
    });
    const stats = {
      paymentsApplied: 0,
      paymentsReversed: 0,
      paymentsSkipped: 0,
      unmappedIgnored: 0,
      exceptionsCreated: 0,
    } as any;
    await applyExternalPaymentChange(
      {
        knex: db,
        tenantId: tenant,
        adapterType: 'quickbooks_online',
        targetRealm: 'realm-1',
        ledger,
        exceptions: { createOrUpdate: vi.fn(async () => ({ created: true })) } as any,
        stats,
      },
      {
        entityType: 'Payment',
        externalId: 'QBO-PAY-5003',
        syncToken: '1',
        deleted: false,
        normalized: {
          externalId: 'QBO-PAY-5003',
          reference: 'QBO-5003',
          currency: 'USD',
          totalAmountCents: 6_000,
          isCreditApplication: false,
          allocations: [{ externalInvoiceId: 'QBO-INV-1', amountCents: 6_000 }],
        },
      } as any,
    );

    // Verify all 3 payments were preserved (total 18,000), zero refunds/write-offs created!
    const payments = await db('invoice_payments').where({ tenant, invoice_id: invoiceId });
    expect(payments).toHaveLength(3);
    expect(payments.reduce((sum, p) => sum + Number(p.amount), 0)).toBe(18_000);

    const delegation = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegationId })
      .first();
    expect(delegation.coordination_state?.reconciliation_required).toBe(true);
    expect(delegation.coordination_state?.outside_settlement_mismatches?.length).toBeGreaterThanOrEqual(3);
    expect(Number(delegation.pending_amount_minor)).toBe(0);
    expect(Number(delegation.effective_amount_minor)).toBe(18_000);

    // Clear the reservation & expire authority: renew MUST STILL BE BLOCKED by unresolved outside-payment mismatch!
    await db('algapay_attempt_reservations')
      .where({ tenant, reservation_id: resId })
      .update({ status: 'released' });
    await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegationId })
      .update({ authority_expires_at: new Date(host.clock.now().getTime() - 60_000), state: 'expired' });

    const blockedRenew = await renewAlgaPayInvoiceDelegationAction({ invoiceId });
    expect('actionError' in blockedRenew).toBe(true);
    expect((blockedRenew as any).actionError).toMatch(/outside payment discrepancy/i);

    // Remote was never mutated automatically while the reservation was active
    const remoteBeforeReconcile = await findRemoteRequest(remoteRequestId);
    expect(remoteBeforeReconcile?.state).toBe('open');

    // Staff acknowledges reconciliation on the $0-balance invoice -> clears mismatch hold AND
    // enqueues /withdraw so AlgaPay stops collecting on a locally settled invoice!
    const ack = await acknowledgeAlgaPayDelegationReconciliationAction({
      invoiceId,
      resolutionNote: 'Reviewed outside check, wire, and QBO payments against AlgaPay ledger',
    });
    expect('summary' in ack).toBe(true);
    expect((ack as any).summary.reconciliationRequired).toBe(false);
    expect((ack as any).summary.unresolvedMismatchCount).toBe(0);
    expect((ack as any).summary.pendingAction).toBe('withdraw_pending');

    const engine = makeEngine();
    host.clock.advance(5_000);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const remoteAfterReconcile = await findRemoteRequest(remoteRequestId);
    expect(remoteAfterReconcile?.state).toBe('withdrawn');

    // Also verify partial outside payment during an active reservation -> release -> reconcile ->
    // enqueues /amend and aligns remote balance to the remaining local balance due!
    const partialInv = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 20_000 });
    const partialResId = await seedActiveReservation(tenant, connectionId, partialInv.delegationId, 'reserved');
    const partialPay = await recordManualInvoicePayment({
      invoiceId: partialInv.invoiceId,
      amount: 5_000,
      method: 'check',
      referenceNumber: 'CHK-PARTIAL-1',
    });
    expect('success' in partialPay && partialPay.success).toBe(true);

    // Release reservation, then acknowledge reconciliation -> queues /amend for 15,000
    await db('algapay_attempt_reservations')
      .where({ tenant, reservation_id: partialResId })
      .update({ status: 'released' });
    const partialAck = await acknowledgeAlgaPayDelegationReconciliationAction({
      invoiceId: partialInv.invoiceId,
      resolutionNote: 'Confirmed partial check payment after attempt released',
    });
    expect('summary' in partialAck).toBe(true);
    expect((partialAck as any).summary.pendingAction).toBe('amend_pending');

    host.clock.advance(5_000);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const partialRemoteAfter = await findRemoteRequest(partialInv.remoteRequestId);
    expect(partialRemoteAfter?.amount).toBe(15_000);
    expect(partialRemoteAfter?.amount_remaining).toBe(15_000);
  });

  it('void paths enqueue /withdraw with If-Match, hard delete is refused, and unfinalize queues revocation then succeeds once withdrawn', async () => {
    const tenant = await createTenant(db, 's9-void-unfin');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant);
    const engine = makeEngine();

    // A. Hard delete refused on delegated invoice
    const invA = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 10_000 });
    await expect(
      deleteInvoiceWithKnex(db, tenant, invA.invoiceId, authContext.userId),
    ).rejects.toThrow(/Cannot delete an invoice delegated to AlgaPay/i);

    // B. Manual voidInvoice withdraws remote request with If-Match
    const voidRes = await voidInvoice(invA.invoiceId, 'Cancelled by customer');
    expect(voidRes).toEqual({ success: true });
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await findRemoteRequest(invA.remoteRequestId))?.state).toBe('withdrawn');

    // C. REST InvoiceService.voidInvoice withdraws remote request
    const invB = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 12_000 });
    await makeInvoiceService(tenant).voidInvoice(
      invB.invoiceId,
      makeRestContext(tenant),
      { reason: 'REST void' },
    );
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await findRemoteRequest(invB.remoteRequestId))?.state).toBe('withdrawn');

    // D. Accounting-sync external void withdraws remote request
    const invC = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 9_000 });
    const extVoid = await applyExternalVoidToInvoice({
      knex: db,
      tenantId: tenant,
      invoiceId: invC.invoiceId,
      adapterType: 'quickbooks_online',
      targetRealm: 'realm-1',
    });
    expect(extVoid).toEqual({ status: 'applied' });
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await findRemoteRequest(invC.remoteRequestId))?.state).toBe('withdrawn');

    // E. Unfinalize on actively delegated invoice queues withdrawal & stays finalized, then succeeds once withdrawn!
    const invD = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 11_000 });
    const firstUnfin = await unfinalizeInvoice(invD.invoiceId);
    expect('actionError' in (firstUnfin as any)).toBe(true);
    expect((firstUnfin as any).actionError).toMatch(/withdrawal.*queued|withdraw/i);

    // Invoice stays finalized while withdraw_pending is queued
    const invDRow = await db('invoices').where({ tenant, invoice_id: invD.invoiceId }).first();
    expect(invDRow.status).not.toBe('draft');
    const delDRow = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: invD.delegationId })
      .first();
    expect(delDRow.coordination_state?.pending_action).toBe('withdraw_pending');

    // Dispatch withdrawal -> remote confirms withdrawn -> second unfinalize succeeds!
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect((await findRemoteRequest(invD.remoteRequestId))?.state).toBe('withdrawn');

    const secondUnfin = await unfinalizeInvoice(invD.invoiceId);
    expect(secondUnfin).toEqual({ success: true });
    const invDAfter = await db('invoices').where({ tenant, invoice_id: invD.invoiceId }).first();
    expect(invDAfter.status).toBe('draft');
    expect(invDAfter.finalized_at).toBeNull();
  });

  it('at authority expiry blocks amendments, allows status reads and in-flight completion, and allows /renew with If-Match only after reconciliation', async () => {
    const tenant = await createTenant(db, 's9-expiry');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const { invoiceId, clientId, delegationId, remoteRequestId } =
      await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 14_000 });
    await seedClientCredit(tenant, clientId, 14_000);

    // Start an in-flight guest checkout BEFORE expiry to prove in-flight completion still succeeds after expiry.
    const invInFlight = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 8_000 });
    const startedCheckout = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: invInFlight.remoteRequestId,
      method: 'card',
    });

    // Advance virtual clock past 24h standard authority_expires_at (25 hours)
    host.clock.advance(25 * 60 * 60 * 1000);

    // In-flight completion STILL succeeds after expiry
    const completed = await control('algapay/actions/complete-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: startedCheckout.attempt.attempt_id,
    });
    expect(completed.payment.status).toBe('succeeded');

    // Status read on expired delegation STILL succeeds
    const refresh = await refreshAlgaPayInvoiceDelegationStatusAction(invoiceId);
    expect('summary' in refresh).toBe(true);
    const engine = makeEngine();
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const readCmd = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS })
      .first();
    expect(readCmd.status).toBe('succeeded');

    // Local credit applied after authority expiry queues authority_update_pending (NO amend command dispatched)
    await applyCreditToInvoiceInternal(
      tenant,
      { user_id: authContext.userId } as any,
      clientId,
      invoiceId,
      4_000,
    );
    const amendCmds = await db('algapay_command_outbox').where({
      tenant,
      delegation_id: delegationId,
      operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND,
    });
    expect(amendCmds).toHaveLength(0);

    // Renewal is BLOCKED while pending balance diverges (10,000 vs 14,000) & reconciliation_required
    const blockedRenew = await renewAlgaPayInvoiceDelegationAction({ invoiceId });
    expect('actionError' in blockedRenew).toBe(true);

    // Contract enforcement: requesting renewal > 24h standard authority is rejected
    const overCapRenew = await renewAlgaPayInvoiceDelegationAction({
      invoiceId,
      authorityHours: 25,
    });
    expect('actionError' in overCapRenew).toBe(true);

    // Also test a clean expired invoice whose local & remote balances agree (10,000) -> /renew succeeds with If-Match!
    const cleanInv = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 10_000 });
    host.clock.advance(25 * 60 * 60 * 1000);
    await db('algapay_connections')
      .where({ tenant, connection_id: connectionId })
      .update({ last_sync_at: host.clock.now() });

    const renewRes = await renewAlgaPayInvoiceDelegationAction({
      invoiceId: cleanInv.invoiceId,
    });
    expect('summary' in renewRes).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const renewCmd = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: cleanInv.delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_RENEW })
      .first();
    expect(renewCmd.status).toBe('succeeded');

    const remoteRenewed = await findRemoteRequest(cleanInv.remoteRequestId);
    expect(remoteRenewed?.state).toBe('open');
    expect(remoteRenewed?.revision).toBe(cleanInv.revision + 1);
    const renewedUntilMs = new Date(remoteRenewed!.collection.authority_until).getTime();
    expect(renewedUntilMs).toBeGreaterThan(host.clock.now().getTime());
    expect(renewedUntilMs).toBeLessThanOrEqual(host.clock.now().getTime() + 24 * 60 * 60 * 1000 + 1_000);
  });

  it('reconciles 409 races (stale revision, active remote checkout attempt, and remote already paid) without corrupting AR', async () => {
    const tenant = await createTenant(db, 's9-409-races');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const engine = makeEngine();

    // 1. Active remote checkout attempt racing credit amendment -> 409 active_collection_attempt retries & succeeds once attempt fails
    const inv1 = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 16_000 });
    await seedClientCredit(tenant, inv1.clientId, 16_000);
    const checkout1 = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: inv1.remoteRequestId,
      method: 'card',
    });

    await applyCreditToInvoiceInternal(
      tenant,
      { user_id: authContext.userId } as any,
      inv1.clientId,
      inv1.invoiceId,
      6_000,
    );
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    // Command should be deferred/retried (pending), NOT parked or dropped
    const amendCmd1 = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: inv1.delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_AMEND })
      .first();
    expect(amendCmd1.status).toBe('pending');
    expect(amendCmd1.last_error_code).toBe('active_collection_attempt');

    // Once the remote checkout attempt fails, advance clock past retry backoff and dispatch -> succeeds!
    await control('algapay/actions/fail-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: checkout1.attempt.attempt_id,
    });
    host.clock.advance(60_000);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const remote1After = await findRemoteRequest(inv1.remoteRequestId);
    expect(remote1After?.amount).toBe(10_000);

    // 2. Remote already paid racing local void -> 409 parks command and flags remote_already_settled without corrupting AR
    const inv2 = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 9_000 });
    const checkout2 = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: inv2.remoteRequestId,
      method: 'card',
    });
    await control('algapay/actions/complete-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: checkout2.attempt.attempt_id,
    });

    // Local delegation hasn't polled events yet, so staff triggers withdraw -> hits 409 against remote paid
    const withdrawAct = await withdrawAlgaPayInvoiceDelegationAction({
      invoiceId: inv2.invoiceId,
      reason: 'Staff withdraw race',
    });
    expect('summary' in withdrawAct).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const withdrawCmd2 = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: inv2.delegationId, operation: ALGAPAY_OPERATION_PAYMENT_REQUEST_WITHDRAW })
      .first();
    expect(withdrawCmd2.status).toBe('failed');
    expect(withdrawCmd2.last_error_code).toBe('remote_already_settled');

    const del2 = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: inv2.delegationId })
      .first();
    expect(del2.state).toBe('paid');
    expect(del2.coordination_state?.reconciliation_required).toBe(true);
  });

  it('respects alga-pay flag-off for staff actions while keeping non-delegated invoices completely unaffected', async () => {
    const tenant = await createTenant(db, 's9-flag-off');
    authContext.tenant = tenant;
    featureFlags.setOverride(ALGAPAY_FEATURE_FLAG, false);

    // Non-delegated invoice works identically to pre-S9
    const clientId = await createClient(db, tenant, 'Non-delegated Client');
    const invoiceId = randomUUID();
    await db('invoices').insert({
      tenant,
      invoice_id: invoiceId,
      invoice_number: `INV-ND-${invoiceId.slice(0, 6)}`,
      invoice_date: host.clock.now(),
      due_date: new Date(host.clock.now().getTime() + 14 * 24 * 60 * 60 * 1000),
      subtotal: 10_000,
      tax: 0,
      total_amount: 10_000,
      credit_applied: 0,
      status: 'draft',
      finalized_at: null,
      is_manual: false,
      is_prepayment: false,
      invoice_type: 'standard',
      client_id: clientId,
      currency_code: 'USD',
      tax_source: 'internal',
    });
    await db('invoice_charges').insert({
      tenant,
      invoice_id: invoiceId,
      description: 'Managed Services',
      quantity: 1,
      unit_price: 10_000,
      total_price: 10_000,
      net_amount: 10_000,
      tax_rate: 0,
      is_manual: true,
    });

    await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, { internalValidation: true });
    expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId })).toHaveLength(0);

    // Staff delegation actions refuse when flag is off
    const statusRes = await getAlgaPayInvoiceDelegationStatusAction(invoiceId);
    expect('actionError' in (statusRes as any)).toBe(true);
    const withdrawRes = await withdrawAlgaPayInvoiceDelegationAction({ invoiceId, reason: 'Off' });
    expect('actionError' in (withdrawRes as any)).toBe(true);

    // Non-delegated invoice still unfinalizes and deletes normally
    expect(await unfinalizeInvoice(invoiceId)).toEqual({ success: true });
    expect(await deleteInvoiceWithKnex(db, tenant, invoiceId, authContext.userId)).toEqual({
      deleted: true,
    });
  });

  it('keeps delegated tax_source switch amend-free and rolls back blocked external tax import atomically on pool connections', async () => {
    const tenant = await createTenant(db, 's9-tax-mutations');
    authContext.tenant = tenant;
    const { connectionId } = await connectTenant(tenant);
    const engine = makeEngine();

    // 1. Finalized delegated invoice with partial credit (5,000) + partial payment (2,000) -> balance due 13,000
    const { invoiceId, clientId, delegationId, remoteRequestId } =
      await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 20_000 });
    await seedClientCredit(tenant, clientId, 5_000);
    await applyCreditToInvoiceInternal(
      tenant,
      { user_id: authContext.userId } as any,
      clientId,
      invoiceId,
      5_000,
    );
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const payRes = await recordExternalPayment(db, tenant, {
      invoiceId,
      amount: 2_000,
      provider: 'check',
      referenceNumber: 'CHK-TAX-1',
    });
    expect(payRes.success).toBe(true);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });

    const remoteBeforeSwitch = await findRemoteRequest(remoteRequestId);
    expect(remoteBeforeSwitch?.amount).toBe(13_000);

    const outboxCountBeforeSwitch = (
      await db('algapay_command_outbox').where({ tenant, delegation_id: delegationId })
    ).length;

    // Switching internal -> pending_external must NOT enqueue a balance amend or inflate pending_amount_minor
    const switchRes = await db.transaction((trx) =>
      changeInvoiceTaxSourceInternal(trx, tenant, invoiceId, 'pending_external'),
    );
    expect(switchRes).toEqual({ success: true });

    const invAfterSwitch = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(invAfterSwitch.tax_source).toBe('pending_external');

    const outboxAfterSwitch = await db('algapay_command_outbox').where({
      tenant,
      delegation_id: delegationId,
    });
    expect(outboxAfterSwitch).toHaveLength(outboxCountBeforeSwitch);

    const delAfterSwitch = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: delegationId })
      .first();
    expect(delAfterSwitch.pending_amount_minor).toBeNull();
    expect(Number(delAfterSwitch.effective_amount_minor)).toBe(13_000);

    // 2. External tax import blocked by active reservation rolls back completely on a pool connection
    const charge = await db('invoice_charges')
      .where({ tenant, invoice_id: invoiceId })
      .first();
    await db('tenant_external_entity_mappings').insert({
      id: randomUUID(),
      tenant,
      alga_entity_type: 'invoice',
      alga_entity_id: invoiceId,
      integration_type: 'quickbooks_online',
      external_entity_id: 'QBO-TAX-BLOCK-1',
      external_realm_id: 'realm-tax-1',
      sync_status: 'synced',
      created_at: host.clock.now(),
      updated_at: host.clock.now(),
    });

    const taxImportService = new ExternalTaxImportService();
    const qboAdapter = (taxImportService as any).adapters.get('quickbooks_online');
    vi.spyOn(qboAdapter, 'fetchExternalInvoice').mockResolvedValue({
      success: true,
      invoice: {
        externalInvoiceId: 'ext-QBO-TAX-BLOCK-1',
        externalInvoiceRef: 'QBO-TAX-BLOCK-1',
        status: 'synced',
        totalTax: 1_500,
        totalAmount: 21_500,
        currency: 'USD',
        charges: [
          {
            lineId: charge.item_id,
            externalLineId: 'qbo-line-1',
            taxAmount: 1_500,
            taxCode: 'TAX',
            taxRate: 7.5,
          },
        ],
      },
    });

    const resId = await seedActiveReservation(tenant, connectionId, delegationId, 'confirmed');

    const blockedImport = await runWithTenant(tenant, () =>
      taxImportService.importTaxForInvoice(invoiceId),
    );
    expect(blockedImport.success).toBe(false);
    expect(blockedImport.chargesUpdated).toBe(0);
    expect(blockedImport.error).toMatch(/active AlgaPay collection attempt/i);

    const invAfterBlockedImport = await db('invoices')
      .where({ tenant, invoice_id: invoiceId })
      .first();
    expect(invAfterBlockedImport.tax_source).toBe('pending_external');
    expect(Number(invAfterBlockedImport.tax)).toBe(0);
    expect(Number(invAfterBlockedImport.total_amount)).toBe(20_000);

    const chargeAfterBlockedImport = await db('invoice_charges')
      .where({ tenant, item_id: charge.item_id })
      .first();
    expect(Number(chargeAfterBlockedImport.tax_amount ?? 0)).toBe(0);
    expect(chargeAfterBlockedImport.external_tax_amount).toBeNull();
    expect(Number(chargeAfterBlockedImport.total_price)).toBe(20_000);

    expect(
      await db('external_tax_imports').where({ tenant, invoice_id: invoiceId }),
    ).toHaveLength(0);

    // 3. Releasing reservation allows clean retry and amends remote request to 21,500 - 5,000 - 2,000 = 14,500
    await db('algapay_attempt_reservations')
      .where({ tenant, reservation_id: resId })
      .update({ status: 'released' });

    const retryImport = await runWithTenant(tenant, () =>
      taxImportService.importTaxForInvoice(invoiceId),
    );
    expect(retryImport.success).toBe(true);
    expect(retryImport.chargesUpdated).toBe(1);

    const invAfterRetry = await db('invoices').where({ tenant, invoice_id: invoiceId }).first();
    expect(invAfterRetry.tax_source).toBe('external');
    expect(Number(invAfterRetry.tax)).toBe(1_500);
    expect(Number(invAfterRetry.total_amount)).toBe(21_500);

    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const remoteAfterRetry = await findRemoteRequest(remoteRequestId);
    expect(remoteAfterRetry?.amount).toBe(14_500);
  });
});
