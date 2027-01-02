import {
  getAlgaPayDelegationPromptSuppression,
  lookupAlgaPayInvoiceHostedLink,
} from '@alga-psa/billing/services/algapay/hostedLinkResolver';
import { getAlgaPayPortalInvoiceContexts } from '@alga-psa/billing/services/algapay/payerAutopayService';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { EmulatorHost } from '@alga-psa/emulator-host';
import algapay from '@alga-psa/emulator-algapay';
import {
  AlgaPayClient,
  type AlgaPayRetryConfig,
  type Payment,
  type PaymentRequest,
} from '@alga-psa/shared/lib/algapay';
import { featureFlags } from '@alga-psa/core/server';
import { destroyTenantConnection, type AlgapayPreferencesJson } from '@alga-psa/db';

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
  ALGAPAY_FEATURE_FLAG,
  ALGAPAY_OPERATION_CONFIRMATION_APPROVE,
  ALGAPAY_OPERATION_CONFIRMATION_DEFER,
  ALGAPAY_OPERATION_CONFIRMATION_RECONCILE,
  ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS,
  AlgaPayConnectionService,
  AlgaPaySyncEngine,
  createAlgaPayExternalReferenceResolver,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  enqueueAlgaPayConfirmationReconcile,
  registerAlgaPayConfirmationHandlers,
  registerAlgaPayDelegationMutationHandlers,
  registerAlgaPayPublishHandlers,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import {
  ownerPermitsDirectAutopay,
  resolveInvoiceCollectionOwner,
} from '@alga-psa/billing/services/invoiceCollectionOwner';
import { applyCreditToInvoiceInternal } from '@alga-psa/billing/actions/creditActions';
import {
  finalizeInvoiceWithKnex,
  unfinalizeInvoice,
} from '@alga-psa/billing/actions/invoiceModification';
import { voidInvoice } from '@alga-psa/billing/actions/voidInvoiceActions';
import { recordManualInvoicePayment } from '@alga-psa/billing/actions/invoicePaymentActions';
import { renewAlgaPayInvoiceDelegationAction } from '@alga-psa/billing/actions/algapayDelegationActions';
import {
  recordExternalPayment,
  reverseExternalPayment,
} from '@alga-psa/billing/services/accountingSync/recordExternalPayment';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant } from '../../../test-utils/testDataFactory';

/**
 * Migrated PostgreSQL + S1 AlgaPay sandbox simulator integration tests for Slice S10
 * (plan pl-9b55ce36, feature F010, tests T004 & T005).
 *
 * Run: TEST_DB_PORT=5432 npx vitest run --root server src/test/integration/algapayAutomaticConfirmation.integration.test.ts
 */

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_s10_${randomUUID().replaceAll('-', '')}`;
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 's10-t004-t005-essentials-appliance',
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

describeDb('AlgaPay Slice S10 / F010 (T004 & T005) — automatic debit confirmations, reservations & exclusive ownership (migrated PostgreSQL + S1 simulator)', () => {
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

  function makeEngine() {
    const registry = registerAlgaPayConfirmationHandlers(
      registerAlgaPayDelegationMutationHandlers(
        registerAlgaPayPublishHandlers(createAlgaPaySyncHandlerRegistry()),
      ),
    );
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
      description: 'S10 test credit',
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
      billingProfileId?: string | null;
      skipAutoApply?: boolean;
    } = {},
  ): Promise<{
    invoiceId: string;
    clientId: string;
    delegationId: string;
    remoteRequestId: string;
    revision: number;
  }> {
    const clientId =
      opts.clientId ?? (await createClient(db, tenant, `S10 Client ${randomUUID().slice(0, 6)}`));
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
      billing_profile_id: opts.billingProfileId ?? null,
      currency_code: currencyCode,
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

    await finalizeInvoiceWithKnex(invoiceId, db, tenant, null, {
      internalValidation: true,
      skipAutoApply: opts.skipAutoApply,
    });

    const engine = makeEngine();
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    await engine.pollEvents(tenant, connectionId);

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

  async function findRemoteRequest(requestId: string): Promise<PaymentRequest | undefined> {
    const requests = await stateView<PaymentRequest[]>('payment-requests');
    return requests.find((r) => r.request_id === requestId);
  }

  async function findRemotePaymentsForRequest(requestId: string): Promise<Payment[]> {
    const payments = await stateView<Payment[]>('payments');
    return payments.filter((p) => p.request_id === requestId);
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    host = new EmulatorHost({
      emulators: [algapay],
      controlPort: 0,
      ports: { algapay: 0 },
      seed: 1010,
    });
    const started = await host.start();
    controlUrl = `http://127.0.0.1:${started.controlPort}`;
    apiBaseUrl = `http://127.0.0.1:${started.ports.algapay}/v1`;

    // Essentials (CE) mode to prove zero EE runtime dependencies and CE transaction safety.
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

  it('T004 — approve & S9 reservation serialization: reserved -> confirmed -> processing -> succeeded/failed resolves without S11 AR posting', async () => {
    const tenant = await createTenant(db, 's10-approve-s9');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const engine = makeEngine();

    // Invoice A: full lifecycle reserved -> confirmed -> processing -> payment.succeeded
    // (no prior payments so credit, void, unfinalize, and renewal all hit the active reservation blocker)
    const invA = await seedAndPublishDelegatedInvoice(tenant, connectionId, {
      totalAmount: 20_000,
    });
    await seedClientCredit(tenant, invA.clientId, 5_000);

    // Request automatic confirmation from simulator
    const { attempt: attA } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invA.remoteRequestId,
    });
    expect(attA.amount).toBe(20_000);

    // 1. Poll event: transactionally creates `reserved` reservation + enqueues `confirmation.approve`
    const poll1 = await engine.pollEvents(tenant, connectionId);
    expect(poll1.eventsApplied).toBeGreaterThanOrEqual(1);

    const resReserved = await db('algapay_attempt_reservations')
      .where({ tenant, connection_id: connectionId, attempt_ref: attA.attempt_id })
      .first();
    expect(resReserved).toBeTruthy();
    expect(resReserved.status).toBe('reserved');
    expect(Number(resReserved.amount_minor)).toBe(20_000);
    expect(resReserved.resolved_at).toBeNull();

    // 2. While `reserved`, S9 MUST block credit, void, unfinalize, and renewal!
    await expect(
      applyCreditToInvoiceInternal(
        tenant,
        { user_id: authContext.userId } as any,
        invA.clientId,
        invA.invoiceId,
        5_000,
      ),
    ).rejects.toThrow(/active AlgaPay collection attempt/i);

    const voidBlocked = await voidInvoice(invA.invoiceId, 'Blocked while reserved');
    expect(voidBlocked.success).toBe(false);
    expect('error' in voidBlocked ? voidBlocked.error : '').toMatch(
      /active AlgaPay collection attempt/i,
    );

    const unfinBlocked = await unfinalizeInvoice(invA.invoiceId);
    expect('actionError' in (unfinBlocked as any)).toBe(true);
    expect((unfinBlocked as any).actionError).toMatch(/active AlgaPay collection attempt/i);

    const renewBlocked = await renewAlgaPayInvoiceDelegationAction({ invoiceId: invA.invoiceId });
    expect('actionError' in renewBlocked && renewBlocked.actionError).toMatch(
      /active collection attempt/i,
    );

    // 3. Dispatch outbox -> sends POST /v1/confirmations (approve) -> moves reservation reserved -> confirmed
    const outbox1 = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(outbox1.succeeded).toBe(1);

    const resConfirmed = await db('algapay_attempt_reservations')
      .where({ tenant, reservation_id: resReserved.reservation_id })
      .first();
    expect(resConfirmed.status).toBe('confirmed');
    expect(resConfirmed.resolved_at).toBeNull();

    // Still blocks S9 while confirmed!
    const voidBlockedConfirmed = await voidInvoice(invA.invoiceId, 'Still blocked while confirmed');
    expect(voidBlockedConfirmed.success).toBe(false);
    expect('error' in voidBlockedConfirmed ? voidBlockedConfirmed.error : '').toMatch(
      /active AlgaPay collection attempt/i,
    );

    // 4. Poll `collection.confirmation_resolved` + `payment.processing`: reservation stays `confirmed`
    await engine.pollEvents(tenant, connectionId);
    const resProcessing = await db('algapay_attempt_reservations')
      .where({ tenant, reservation_id: resReserved.reservation_id })
      .first();
    expect(resProcessing.status).toBe('confirmed');
    expect(resProcessing.resolved_at).toBeNull();

    // 5. Complete attempt remotely -> poll `payment.succeeded` -> resolves reservation WITHOUT posting S11 AR payments
    await control('algapay/actions/complete-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: attA.attempt_id,
    });
    await engine.pollEvents(tenant, connectionId);

    const resSucceeded = await db('algapay_attempt_reservations')
      .where({ tenant, reservation_id: resReserved.reservation_id })
      .first();
    expect(resSucceeded.status).toBe('resolved');
    expect(resSucceeded.resolved_at).not.toBeNull();

    // Zero S11 AR rows posted!
    const arPaymentsA = await db('invoice_payments').where({ tenant, invoice_id: invA.invoiceId });
    expect(arPaymentsA).toHaveLength(0);

    // Invoice B: payment reversal blocked during active reservation, then `payment.failed` resolves reservation and unblocks S9 mutations
    const invB = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 12_000 });
    const preExtPay = await recordExternalPayment(db, tenant, {
      invoiceId: invB.invoiceId,
      amount: 2_000,
      provider: 'check',
      referenceNumber: 'EXT-PRE-B1',
    });
    expect(preExtPay.success).toBe(true);
    await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: invB.delegationId })
      .update({
        coordination_state: JSON.stringify({}),
        pending_amount_minor: null,
      });
    await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: invB.delegationId,
      operation: 'payment_request.amend',
      idempotencyKey: `s10-align:${invB.delegationId}`,
      payload: {
        version: 1,
        invoice_id: invB.invoiceId,
        if_match_revision: invB.revision,
        amount: 10_000,
        reason: 'Align balance before automatic confirmation',
      },
    });
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    await engine.pollEvents(tenant, connectionId);

    const { attempt: attB } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invB.remoteRequestId,
    });
    expect(attB.amount).toBe(10_000);
    await engine.pollEvents(tenant, connectionId);

    // While reserved, S9 blocks payment_reversal!
    const reversalBlockedReserved = await reverseExternalPayment(db, tenant, {
      invoiceId: invB.invoiceId,
      amount: 2_000,
      provider: 'check',
      referenceNumber: 'EXT-PRE-B1-REV',
      reversedPaymentRowId: preExtPay.paymentId!,
    });
    expect(reversalBlockedReserved.success).toBe(false);
    expect(reversalBlockedReserved.error).toMatch(/active AlgaPay collection attempt/i);

    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    await engine.pollEvents(tenant, connectionId);

    await control('algapay/actions/fail-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: attB.attempt_id,
      failureCode: 'insufficient_funds',
    });
    await engine.pollEvents(tenant, connectionId);

    const resFailed = await db('algapay_attempt_reservations')
      .where({ tenant, connection_id: connectionId, attempt_ref: attB.attempt_id })
      .first();
    expect(resFailed.status).toBe('resolved');
    expect(resFailed.resolved_at).not.toBeNull();

    // Now reversal + void succeed cleanly because the failed attempt reservation resolved!
    const reversalAfterFail = await reverseExternalPayment(db, tenant, {
      invoiceId: invB.invoiceId,
      amount: 2_000,
      provider: 'check',
      referenceNumber: 'EXT-PRE-B1-REV-OK',
      reversedPaymentRowId: preExtPay.paymentId!,
    });
    expect(reversalAfterFail.success).toBe(true);
    const voidAfterFail = await voidInvoice(invB.invoiceId, 'Voided after failed automatic debit');
    expect(voidAfterFail).toEqual({ success: true });
  });

  it.each([
    { invoice_type: 'prepayment', is_prepayment: false },
    { invoice_type: 'standard', is_prepayment: true },
  ])('T023 defers automatic debit for a fully credited prepayment %j', async (representation) => {
    const tenant = await createTenant(db, 'S12 prepayment confirmation');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const invoice = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).update(representation);
    await seedClientCredit(tenant, invoice.clientId, 15_000);
    const engine = makeEngine();
    await engine.pollEvents(tenant, connectionId);
    await applyCreditToInvoiceInternal(
      tenant, { user_id: authContext.userId } as any, invoice.clientId, invoice.invoiceId, 15_000,
    );

    // The provider can request confirmation before it learns of the withdrawal.
    const { attempt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invoice.remoteRequestId,
    });
    await engine.pollEvents(tenant, connectionId);
    expect(await db('invoices').where({ tenant, invoice_id: invoice.invoiceId }).first())
      .toMatchObject({ status: 'paid' });
    expect(await db('algapay_attempt_reservations').where({ tenant, attempt_ref: attempt.attempt_id }))
      .toHaveLength(0);
    expect(await db('algapay_command_outbox').where({
      tenant, delegation_id: invoice.delegationId, operation: ALGAPAY_OPERATION_CONFIRMATION_DEFER,
    })).toHaveLength(1);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await findRemotePaymentsForRequest(invoice.remoteRequestId)).toHaveLength(0);
  });

  it('T004 — race & staleness gates: stale revision, outside check payment, TOCTOU race, voided invoice, replay, lost HTTP response, and stuck/expired reservation reconciliation', async () => {
    const tenant = await createTenant(db, 's10-races');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const engine = makeEngine();

    // 1. Stale revision: credit bumps revision to 2, simulator asks confirmation for stale revision 1 -> deferred, never charged, reconciled
    const invStale = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 15_000 });
    await seedClientCredit(tenant, invStale.clientId, 5_000);
    await applyCreditToInvoiceInternal(
      tenant,
      { user_id: authContext.userId } as any,
      invStale.clientId,
      invStale.invoiceId,
      5_000,
    );
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    await engine.pollEvents(tenant, connectionId);
    expect(await findRemoteRequest(invStale.remoteRequestId)).toMatchObject({
      revision: invStale.revision + 1,
      amount_remaining: 10_000,
    });

    const { attempt: staleAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invStale.remoteRequestId,
      revision: invStale.revision,
      amount: 15_000,
    });
    await engine.pollEvents(tenant, connectionId);

    expect(
      await db('algapay_attempt_reservations').where({ tenant, attempt_ref: staleAtt.attempt_id }),
    ).toHaveLength(0);
    const staleCmds = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: invStale.delegationId })
      .orderBy('created_at', 'asc');
    expect(staleCmds.some((c) => c.operation === ALGAPAY_OPERATION_CONFIRMATION_DEFER)).toBe(true);
    expect(staleCmds.some((c) => c.operation === ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS)).toBe(true);

    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await findRemotePaymentsForRequest(invStale.remoteRequestId)).toHaveLength(0);
    expect((await findRemoteRequest(invStale.remoteRequestId))?.active_attempt_id).toBeNull();

    // 2. Unreconciled outside payment by check before confirmation arrives -> deferred, never charged
    const invCheck = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 10_000 });
    const checkPay = await recordManualInvoicePayment({
      invoiceId: invCheck.invoiceId,
      amount: 4_000,
      method: 'check',
      referenceNumber: 'CHK-S10-1',
    });
    expect('success' in checkPay && checkPay.success).toBe(true);

    const { attempt: checkAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invCheck.remoteRequestId,
    });
    await engine.pollEvents(tenant, connectionId);
    expect(
      await db('algapay_attempt_reservations').where({ tenant, attempt_ref: checkAtt.attempt_id }),
    ).toHaveLength(0);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await findRemotePaymentsForRequest(invCheck.remoteRequestId)).toHaveLength(0);

    // 3. TOCTOU race: reservation created first, then outside check arrives before dispatchOutbox -> downgrades to defer, releases reservation only after remote confirms defer
    const invToctou = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 11_000 });
    const { attempt: toctouAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invToctou.remoteRequestId,
    });
    await engine.pollEvents(tenant, connectionId);
    expect(
      (await db('algapay_attempt_reservations').where({ tenant, attempt_ref: toctouAtt.attempt_id }).first())?.status,
    ).toBe('reserved');

    // Outside check payment lands right before outbox runs (allowed by S9!)
    const toctouCheck = await recordManualInvoicePayment({
      invoiceId: invToctou.invoiceId,
      amount: 11_000,
      method: 'check',
      referenceNumber: 'CHK-TOCTOU-1',
    });
    expect('success' in toctouCheck && toctouCheck.success).toBe(true);

    // First dispatch cancels approve and enqueues defer without charging
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await findRemotePaymentsForRequest(invToctou.remoteRequestId)).toHaveLength(0);
    const approveToctouCmd = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: invToctou.delegationId, operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE })
      .first();
    expect(approveToctouCmd.status).toBe('cancelled');

    // Second dispatch sends defer -> remote confirms defer -> reservation transitions to released!
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await findRemotePaymentsForRequest(invToctou.remoteRequestId)).toHaveLength(0);
    const resToctouAfter = await db('algapay_attempt_reservations')
      .where({ tenant, attempt_ref: toctouAtt.attempt_id })
      .first();
    expect(resToctouAfter.status).toBe('released');
    expect(resToctouAfter.resolved_at).not.toBeNull();

    // 4. Voided/cancelled invoice -> deferred, never charged
    const invVoid = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 9_000 });
    // Mark locally voided directly before confirmation request arrives (simulating racing local cancellation)
    await db('invoices').where({ tenant, invoice_id: invVoid.invoiceId }).update({ status: 'void' });
    const { attempt: voidAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invVoid.remoteRequestId,
    });
    await engine.pollEvents(tenant, connectionId);
    expect(
      await db('algapay_attempt_reservations').where({ tenant, attempt_ref: voidAtt.attempt_id }),
    ).toHaveLength(0);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await findRemotePaymentsForRequest(invVoid.remoteRequestId)).toHaveLength(0);

    // 5. Lost HTTP response on POST /v1/confirmations -> retries with exact same Idempotency-Key -> single remote payment!
    const invLost = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 13_000 });
    const { attempt: lostAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invLost.remoteRequestId,
    });
    await engine.pollEvents(tenant, connectionId);

    await control('algapay/faults/lost-response/arm', {
      operation: 'POST /confirmations',
      mode: 'destroy',
      remaining: 1,
    });
    const firstTry = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(firstTry.retried).toBe(1);

    const retryRow = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: invLost.delegationId, operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE })
      .first();
    expect(retryRow.status).toBe('pending');
    expect(retryRow.attempt_count).toBe(1);

    // Advance past retry backoff and replay exact Idempotency-Key
    host.clock.advance(5_000);
    const secondTry = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(secondTry.succeeded).toBeGreaterThanOrEqual(1);
    const retryAfter = await db('algapay_command_outbox')
      .where({ tenant, command_id: retryRow.command_id })
      .first();
    expect(retryAfter.status).toBe('succeeded');
    expect(retryAfter.attempt_count).toBe(1);
    expect(await findRemotePaymentsForRequest(invLost.remoteRequestId)).toHaveLength(1);
    expect(
      (await db('algapay_attempt_reservations').where({ tenant, attempt_ref: lostAtt.attempt_id }).first())?.status,
    ).toBe('confirmed');

    // Replayed collection.confirmation_requested (duplicate attempt_id with new event_id) -> never double-reserves or double-charges!
    const confHandler = engine.registry.resolveEventHandler('collection.confirmation_requested')!;
    const replayOutcome = await syncStore.connectionTransaction(tenant, connectionId, (tx) =>
      confHandler({
        tenant,
        connectionId,
        event: {
          event_id: `evt_replay_${randomUUID().slice(0, 8)}`,
          sequence: 99_999,
          schema_version: '1.0',
          occurred_at: host.clock.now().toISOString(),
          type: 'collection.confirmation_requested',
          external_reference: lostAtt.external_reference,
          request_id: invLost.remoteRequestId,
          revision: lostAtt.revision,
          payload: {
            attempt_id: lostAtt.attempt_id,
            request_id: invLost.remoteRequestId,
            external_reference: lostAtt.external_reference,
            revision: lostAtt.revision,
            amount: lostAtt.amount,
            currency: lostAtt.currency,
            deadline: lostAtt.deadline,
            authorization_reference: lostAtt.authorization_reference,
          },
        },
        tx,
        clock: () => host.clock.now(),
        externalReferenceResolver: createAlgaPayExternalReferenceResolver(CONFIG),
      }),
    );
    expect(replayOutcome).toEqual({ status: 'ignored' });
    expect(
      await db('algapay_attempt_reservations').where({ tenant, attempt_ref: lostAtt.attempt_id }),
    ).toHaveLength(1);
    expect(await findRemotePaymentsForRequest(invLost.remoteRequestId)).toHaveLength(1);

    // 6. Expired deadline & stuck past-deadline reservation: never blindly released, surfaces in stuckConfirmations, releases only after remote outcome reconciliation
    const invStuck = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 8_000 });
    const { attempt: stuckAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invStuck.remoteRequestId,
      deadlineMsFromNow: 60_000,
    });
    await engine.pollEvents(tenant, connectionId);
    const stuckRes = await db('algapay_attempt_reservations')
      .where({ tenant, attempt_ref: stuckAtt.attempt_id })
      .first();
    expect(stuckRes.status).toBe('reserved');

    // Advance clock past deadline BEFORE approve is dispatched
    host.clock.advance(120_000);

    // Reservation must STILL be active (never blindly released!) and reported under stuckConfirmations
    const obsStuck = await engine.getObservability(tenant);
    expect(obsStuck.totals.stuckConfirmationCount).toBeGreaterThanOrEqual(1);

    // Attempting to dispatch approve now sees elapsed deadline -> cancels approve, enqueues defer (which hits expired/deferred remotely and releases cleanly)
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(await findRemotePaymentsForRequest(invStuck.remoteRequestId)).toHaveLength(0);

    // Also test explicit `confirmation.reconcile` (`read_reconcile`) on a stuck past-deadline reservation!
    const invReconcile = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 7_500 });
    const { attempt: recAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invReconcile.remoteRequestId,
      deadlineMsFromNow: 60_000,
    });
    await engine.pollEvents(tenant, connectionId);
    // Cancel the approve command locally to simulate an orphaned past-deadline reservation
    await db('algapay_command_outbox')
      .where({ tenant, delegation_id: invReconcile.delegationId, operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE })
      .update({ status: 'cancelled' });

    // Advance past deadline, and trigger remote expiration via an attempt to confirm late or defer
    host.clock.advance(120_000);
    // Remotely mark it expired by sending a late approve directly or deferring so remote clears active_attempt_id
    await engine.enqueueCommand({
      tenant,
      connectionId,
      delegationId: invReconcile.delegationId,
      operation: ALGAPAY_OPERATION_CONFIRMATION_DEFER,
      idempotencyKey: `s10-clear-remote:${recAtt.attempt_id}`,
      payload: {
        version: 1,
        attempt_id: recAtt.attempt_id,
        request_id: invReconcile.remoteRequestId,
        amount: 7_500,
        currency: 'USD',
        revision: 1,
        reason: 'Expired before dispatch',
      },
    });
    // Actually test `confirmation.reconcile` directly against a manually-seeded past-deadline reservation whose remote request has active_attempt_id=null!
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    const orphanAttemptRef = `att_orphan_${randomUUID().slice(0, 8)}`;
    await db('algapay_attempt_reservations').insert({
      tenant,
      connection_id: connectionId,
      delegation_id: invReconcile.delegationId,
      attempt_ref: orphanAttemptRef,
      revision: 1,
      amount_minor: 7_500,
      currency_code: 'USD',
      status: 'reserved',
      expires_at: new Date(host.clock.now().getTime() - 60_000),
      created_at: new Date(host.clock.now().getTime() - 120_000),
      updated_at: new Date(host.clock.now().getTime() - 120_000),
    });

    await enqueueAlgaPayConfirmationReconcile(syncStore, {
      tenant,
      connectionId,
      delegationId: invReconcile.delegationId,
      attemptId: orphanAttemptRef,
      requestId: invReconcile.remoteRequestId,
      nextAttemptAt: host.clock.now(),
    });
    const recDispatch = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(recDispatch.succeeded).toBeGreaterThanOrEqual(1);

    const resolvedOrphan = await db('algapay_attempt_reservations')
      .where({ tenant, attempt_ref: orphanAttemptRef })
      .first();
    expect(resolvedOrphan.status).toBe('expired');
    expect(resolvedOrphan.resolved_at).not.toBeNull();
  });

  it('T005 — disconnect, repair_required, authority expiry, snapshot repair resolution before /renew, and revoked/fenced blocks', async () => {
    const tenant = await createTenant(db, 's10-t005-offline');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const engine = makeEngine();

    // 1. Offline / repair_required pauses automatic debit approval EVEN BEFORE authority expiry
    const invOffline = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 14_000 });
    const { attempt: offAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invOffline.remoteRequestId,
      deadlineMsFromNow: 60 * 60 * 1000,
    });
    await engine.pollEvents(tenant, connectionId);

    // Mark connection offline (before authority expiry!)
    await engine.markConnectionNeedsRepair(tenant, connectionId, 'network_outage', { markOffline: true });
    const offlineDispatch = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(offlineDispatch.deferred).toBeGreaterThanOrEqual(1);
    expect(offlineDispatch.succeeded).toBe(0);
    expect(await findRemotePaymentsForRequest(invOffline.remoteRequestId)).toHaveLength(0);

    const offlineCmd = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: invOffline.delegationId, operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE })
      .first();
    expect(offlineCmd.status).toBe('pending');
    expect(offlineCmd.last_error_code).toBe('automatic_debit_deferred_offline');

    // Bring connection back to ready, STILL repair_required -> automatic debit STILL paused!
    await db('algapay_connections')
      .where({ tenant, connection_id: connectionId })
      .update({ status: 'ready', health: 'healthy' });
    const repairDispatch = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(repairDispatch.deferred).toBeGreaterThanOrEqual(1);
    expect(repairDispatch.succeeded).toBe(0);
    const repairCmd = await db('algapay_command_outbox')
      .where({ tenant, delegation_id: invOffline.delegationId, operation: ALGAPAY_OPERATION_CONFIRMATION_APPROVE })
      .first();
    expect(repairCmd.last_error_code).toBe('automatic_debit_deferred_unsynced');

    // 2. In-flight attempt approved BEFORE disconnect, then disconnect + advance past authority_expires_at:
    //    - Offline/expired invoice's un-approved attempt is BLOCKED past authority_expires_at
    //    - In-flight attempt fails remotely while disconnected -> snapshot repair resolves reservation -> /renew succeeds!
    const invInFlight = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 16_000 });
    // Clear repair_required temporarily so invInFlight's attempt can get approved & enter processing
    await engine.repairFromSnapshot(tenant, connectionId);
    // Cancel invOffline's approve? No, leave invOffline's approve or pause it by setting next_attempt_at far later until expiry test:
    await db('algapay_command_outbox')
      .where({ tenant, command_id: offlineCmd.command_id })
      .update({ next_attempt_at: new Date(host.clock.now().getTime() + 25 * 60 * 60 * 1000) });

    const { attempt: inFlightAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: invInFlight.remoteRequestId,
    });
    await engine.pollEvents(tenant, connectionId);
    await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(
      (await db('algapay_attempt_reservations').where({ tenant, attempt_ref: inFlightAtt.attempt_id }).first())?.status,
    ).toBe('confirmed');

    // Disconnect and advance past 24h authority_expires_at!
    await engine.markConnectionNeedsRepair(tenant, connectionId, 'appliance_offline', { markOffline: true });
    host.clock.advance(25 * 60 * 60 * 1000);

    // While disconnected & past expiry, the in-flight attempt fails remotely (emulator permits completion/failure after authority expiry)
    await control('algapay/actions/fail-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: inFlightAtt.attempt_id,
      failureCode: 'ach_rejected',
    });

    // Bring connection back online (`ready`), run snapshot repair (reconciles expired delegation + resolves in-flight reservation!)
    await db('algapay_connections')
      .where({ tenant, connection_id: connectionId })
      .update({ status: 'ready', health: 'healthy' });

    // Before snapshot repair: invInFlight's reservation is still `confirmed`, blocking /renew!
    const renewBeforeRepair = await renewAlgaPayInvoiceDelegationAction({ invoiceId: invInFlight.invoiceId });
    expect('actionError' in renewBeforeRepair).toBe(true);

    const repaired = await engine.repairFromSnapshot(tenant, connectionId);
    expect(repaired.reconciledDelegations).toBeGreaterThanOrEqual(1);

    const resAfterRepair = await db('algapay_attempt_reservations')
      .where({ tenant, attempt_ref: inFlightAtt.attempt_id })
      .first();
    expect(resAfterRepair.status).toBe('resolved');
    expect(resAfterRepair.resolved_at).not.toBeNull();

    // Now invOffline's due approve command (past authority_expires_at) is BLOCKED by authority_expired!
    const afterExpiryDispatch = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(afterExpiryDispatch.parked).toBeGreaterThanOrEqual(1);
    const blockedCmd = await db('algapay_command_outbox')
      .where({ tenant, command_id: offlineCmd.command_id })
      .first();
    expect(blockedCmd.status).toBe('failed');
    expect(blockedCmd.last_error_code).toBe('authority_expired');
    expect(await findRemotePaymentsForRequest(invOffline.remoteRequestId)).toHaveLength(0);

    // And now `/renew` on invInFlight succeeds after snapshot repair resolved its reservation!
    const renewAfterRepair = await renewAlgaPayInvoiceDelegationAction({ invoiceId: invInFlight.invoiceId });
    expect('summary' in renewAfterRepair && renewAfterRepair.summary).toBeTruthy();
    const renewDispatch = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(renewDispatch.succeeded).toBeGreaterThanOrEqual(1);

    const renewedDel = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: invInFlight.delegationId })
      .first();
    expect(new Date(renewedDel.authority_expires_at).getTime()).toBeGreaterThan(host.clock.now().getTime());

    // 3. Writer-fenced and revoked connections NEVER send automatic confirmation approvals
    host.clock.resetOffset();
    const fencedTenant = await createTenant(db, 's10-t005-fenced');
    authContext.tenant = fencedTenant;
    const { connectionId: fencedConnId, remoteConnectionId: fencedRemoteConnId } =
      await connectTenant(fencedTenant);
    const invFenced = await seedAndPublishDelegatedInvoice(fencedTenant, fencedConnId, {
      totalAmount: 6_000,
    });
    const { attempt: fencedAtt } = await control('algapay/actions/request-confirmation', {
      connectionId: fencedRemoteConnId,
      requestId: invFenced.remoteRequestId,
    });
    await engine.pollEvents(fencedTenant, fencedConnId);
    const connRow = await db('algapay_connections')
      .where({ tenant: fencedTenant, connection_id: fencedConnId })
      .first();
    await db('algapay_connections')
      .where({ tenant: fencedTenant, connection_id: fencedConnId })
      .update({
        capabilities: JSON.stringify({
          ...(connRow.capabilities ?? {}),
          writer_fenced: {
            reason: 'stale_writer_generation',
            detected_at: host.clock.now().toISOString(),
            local_writer_generation: 1,
          },
        }),
      });
    const fencedDispatch = await engine.dispatchOutbox(fencedTenant, fencedConnId, { limit: 10 });
    expect(fencedDispatch.stoppedReason).toBe('stale_writer_generation');
    expect(fencedDispatch.succeeded).toBe(0);
    expect(await findRemotePaymentsForRequest(invFenced.remoteRequestId)).toHaveLength(0);
    expect(
      (
        await db('algapay_attempt_reservations')
          .where({ tenant: fencedTenant, attempt_ref: fencedAtt.attempt_id })
          .first()
      )?.status,
    ).toBe('reserved');

    // Revoked connection also never dispatches automatic approvals
    await db('algapay_connections')
      .where({ tenant: fencedTenant, connection_id: fencedConnId })
      .update({ status: 'disconnected', revoked_at: host.clock.now() });
    const revokedDispatch = await engine.dispatchOutbox(fencedTenant, fencedConnId, { limit: 10 });
    expect(revokedDispatch.stoppedReason).toBe('connection_revoked');
    expect(revokedDispatch.succeeded).toBe(0);
    expect(await findRemotePaymentsForRequest(invFenced.remoteRequestId)).toHaveLength(0);
  });

  it('reads request status after the deferral it reconciles when both commands were queued in the same millisecond', async () => {
    const tenant = await createTenant(db, 's10-defer-read-order');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const engine = makeEngine();
    const inv = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 9_000 });

    // A competing reservation makes the confirmation defer and queue a status read.
    await db('algapay_attempt_reservations').insert({
      tenant,
      reservation_id: randomUUID(),
      connection_id: connectionId,
      delegation_id: inv.delegationId,
      attempt_ref: 's10-competing-attempt',
      revision: inv.revision,
      amount_minor: 9_000,
      currency_code: 'USD',
      status: 'reserved',
      expires_at: new Date(host.clock.now().getTime() + 60_000),
    });
    await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: inv.remoteRequestId,
    });
    await engine.pollEvents(tenant, connectionId);
    expect((await findRemoteRequest(inv.remoteRequestId))?.state).toBe('collection_pending');

    // Tie the timestamps and give the read the lower id, the order a fast host can produce by chance.
    const queuedAt = host.clock.now();
    for (const [operation, commandId] of [
      [ALGAPAY_OPERATION_PAYMENT_REQUEST_READ_STATUS, '00000000-0000-4000-8000-000000000001'],
      [ALGAPAY_OPERATION_CONFIRMATION_DEFER, 'ffffffff-ffff-4fff-bfff-ffffffffffff'],
    ]) {
      expect(
        await db('algapay_command_outbox')
          .where({ tenant, delegation_id: inv.delegationId, operation, status: 'pending' })
          .update({ command_id: commandId, next_attempt_at: queuedAt, created_at: queuedAt }),
      ).toBe(1);
    }

    // A one-command batch must also claim the deferral first.
    expect((await engine.dispatchOutbox(tenant, connectionId, { limit: 1 })).succeeded).toBe(1);
    expect((await findRemoteRequest(inv.remoteRequestId))?.state).toBe('open');
    expect((await engine.dispatchOutbox(tenant, connectionId, { limit: 1 })).succeeded).toBe(1);

    const delegation = await db('algapay_invoice_delegations')
      .where({ tenant, delegation_id: inv.delegationId })
      .first();
    expect(delegation.state).toBe('open');
  });

  it('CE schema without EE autopay tables executes confirmation handling inside PG event transaction without aborting', async () => {
    const ceCatalog = await db.raw<{
      rows: Array<{ has_mandate: boolean; has_attempts: boolean; has_links: boolean; has_receipts: boolean }>;
    }>(
      `SELECT
         to_regclass('public.billing_profile_autopay') IS NOT NULL AS has_mandate,
         to_regclass('public.invoice_autopay_attempts') IS NOT NULL AS has_attempts,
         to_regclass('public.invoice_payment_links') IS NOT NULL AS has_links,
         to_regclass('public.payment_webhook_events') IS NOT NULL AS has_receipts`,
    );
    expect(ceCatalog.rows[0]).toEqual({
      has_mandate: false,
      has_attempts: false,
      has_links: false,
      has_receipts: false,
    });

    const tenant = await createTenant(db, 's10-ce-tx-safe');
    authContext.tenant = tenant;
    const { connectionId, remoteConnectionId } = await connectTenant(tenant);
    const engine = makeEngine();

    const inv = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 9_500 });
    const { attempt } = await control('algapay/actions/request-confirmation', {
      connectionId: remoteConnectionId,
      requestId: inv.remoteRequestId,
    });

    const poll = await engine.pollEvents(tenant, connectionId);
    expect(poll.eventsApplied).toBeGreaterThanOrEqual(1);
    const res = await db('algapay_attempt_reservations')
      .where({ tenant, attempt_ref: attempt.attempt_id })
      .first();
    expect(res?.status).toBe('reserved');

    const dispatch = await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
    expect(dispatch.succeeded).toBeGreaterThanOrEqual(1);
    expect(await findRemotePaymentsForRequest(inv.remoteRequestId)).toHaveLength(1);
  });

  it('exclusive provider ownership: defers AlgaPay confirmation for legacy direct mandates and outstanding direct activity after credit resolution', async () => {
    // Provision minimal EE direct-payment tables on this isolated disposable test DB if absent,
    // and drop any tables created by this test in `finally` so test shuffling stays order-independent.
    const preCatalog = await db.raw<{
      rows: Array<{ has_mandate: boolean; has_attempts: boolean; has_links: boolean; has_receipts: boolean }>;
    }>(
      `SELECT
         to_regclass('public.billing_profile_autopay') IS NOT NULL AS has_mandate,
         to_regclass('public.invoice_autopay_attempts') IS NOT NULL AS has_attempts,
         to_regclass('public.invoice_payment_links') IS NOT NULL AS has_links,
         to_regclass('public.payment_webhook_events') IS NOT NULL AS has_receipts`,
    );
    const createdTables: string[] = [];
    if (!preCatalog.rows[0].has_mandate) {
      await db.raw(`
        CREATE TABLE public.billing_profile_autopay (
          tenant uuid NOT NULL,
          billing_profile_id uuid NOT NULL,
          payment_method_id uuid,
          authorized_at timestamptz,
          is_enabled boolean NOT NULL DEFAULT false
        );
      `);
      createdTables.push('billing_profile_autopay');
    }
    if (!preCatalog.rows[0].has_attempts) {
      await db.raw(`
        CREATE TABLE public.invoice_autopay_attempts (
          tenant uuid NOT NULL,
          attempt_id uuid NOT NULL,
          invoice_id uuid NOT NULL,
          status text NOT NULL
        );
      `);
      createdTables.push('invoice_autopay_attempts');
    }
    if (!preCatalog.rows[0].has_links) {
      await db.raw(`
        CREATE TABLE public.invoice_payment_links (
          tenant uuid NOT NULL,
          link_id uuid NOT NULL,
          invoice_id uuid NOT NULL,
          status text NOT NULL,
          provider_type text NOT NULL DEFAULT 'stripe',
          external_link_id text NOT NULL,
          url text NOT NULL,
          amount integer NOT NULL,
          currency text NOT NULL,
          credit_recovery_checkout jsonb,
          metadata jsonb
        );
      `);
      createdTables.push('invoice_payment_links');
    }
    if (!preCatalog.rows[0].has_receipts) {
      await db.raw(`
        CREATE TABLE public.payment_webhook_events (
          tenant uuid NOT NULL,
          invoice_id uuid,
          provider_type text NOT NULL,
          event_type text NOT NULL,
          event_data jsonb NOT NULL,
          processed boolean NOT NULL DEFAULT false,
          processing_status text,
          processing_error text,
          event_id uuid
        );
      `);
      createdTables.push('payment_webhook_events');
    }

    try {
      const tenant = await createTenant(db, 's10-exclusive-owner');
      authContext.tenant = tenant;
      const { connectionId, remoteConnectionId } = await connectTenant(tenant);
      const engine = makeEngine();

      // A legacy delegation still yields to an enabled direct mandate.
      const clientId = await createClient(db, tenant, 'Direct Mandate Client');
      const profileId = randomUUID();
      await db('client_billing_profiles').insert({
        tenant,
        billing_profile_id: profileId,
        client_id: clientId,
        name: 'Primary Profile',
        is_default: true,
      });
      const invMandate = await seedAndPublishDelegatedInvoice(tenant, connectionId, {
        totalAmount: 10_000,
        skipAutoApply: true,
        clientId,
        billingProfileId: profileId,
      });
      await db('billing_profile_autopay').insert({
        tenant,
        billing_profile_id: profileId,
        is_enabled: true,
      });

      const { attempt: mandateAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invMandate.remoteRequestId,
      });
      await engine.pollEvents(tenant, connectionId);
      expect(
        await db('algapay_attempt_reservations').where({ tenant, attempt_ref: mandateAtt.attempt_id }),
      ).toHaveLength(0);
      await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
      expect(await findRemotePaymentsForRequest(invMandate.remoteRequestId)).toHaveLength(0);

      async function expectDirectActivityBlocksConfirmation(invoiceId: string, remoteRequestId: string) {
        expect(await db('algapay_invoice_delegations').where({ tenant, invoice_id: invoiceId }).first())
          .toMatchObject({ coordination_state: { initial_credit_resolved: true } });
        const { attempt } = await control('algapay/actions/request-confirmation', {
          connectionId: remoteConnectionId,
          requestId: remoteRequestId,
        });
        await engine.pollEvents(tenant, connectionId);
        await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
        const reservations = await db('algapay_attempt_reservations')
          .where({ tenant, attempt_ref: attempt.attempt_id });
        const payments = await findRemotePaymentsForRequest(remoteRequestId);
        expect.soft({ invoiceId, reservations: reservations.length, payments: payments.length }).toEqual({
          invoiceId, reservations: 0, payments: 0,
        });
      }

      const mandateDelegation = { tenant, delegation_id: invMandate.delegationId };
      const verifyMandate = () => resolveInvoiceCollectionOwner({
        tenantId: tenant, invoiceId: invMandate.invoiceId, knex: db, purpose: 'autopay',
        failClosedOnDirectLookupError: true, directAutopay: {},
      });
      for (const status of ['reserved', 'confirmed'] as const) {
        const reservation = { ...mandateDelegation, reservation_id: randomUUID() };
        await db('algapay_attempt_reservations').insert({
          ...reservation, connection_id: connectionId, attempt_ref: `s12-direct-mandate-${status}`,
          revision: invMandate.revision, amount_minor: 10_000, currency_code: 'USD', status,
          expires_at: new Date(host.clock.now().getTime() + 60_000),
        });
        const delegation = await db('algapay_invoice_delegations').where(mandateDelegation).first();
        expect(delegation.coordination_state?.pending_payment).toBeFalsy();
        expect(await verifyMandate()).toMatchObject({ owner: 'none', reason: 'algapay-collection-conflict' });
        await db('algapay_attempt_reservations').where(reservation).update({ status: 'released' });
        expect(await verifyMandate()).toMatchObject({ owner: 'direct', verifiedBalanceDue: 10_000 });
      }

      // Case 2: Open invoice_autopay_attempts (`scheduled`) -> AlgaPay confirmation deferred
      const invAttempt = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 10_500 });
      await db('invoice_autopay_attempts').insert({
        tenant,
        attempt_id: randomUUID(),
        invoice_id: invAttempt.invoiceId,
        status: 'scheduled',
      });
      const directRow = { tenant, invoice_id: invAttempt.invoiceId };
      const checkDirectOwner = (attemptId?: string) => resolveInvoiceCollectionOwner({
        tenantId: tenant, invoiceId: invAttempt.invoiceId, purpose: 'autopay', knex: db,
        failClosedOnDirectLookupError: true, directAutopay: { attemptId },
      });
      const readPortal = async () => (await getAlgaPayPortalInvoiceContexts({
        knex: db, tenant, clientId: invAttempt.clientId,
        invoiceIds: [invAttempt.invoiceId], permittedProfileIds: null,
      }))[invAttempt.invoiceId];
      expect(await checkDirectOwner()).toMatchObject({ owner: 'direct', verifiedBalanceDue: 10_500 });
      expect(await readPortal()).toMatchObject({ canPay: true });
      expect(await getAlgaPayDelegationPromptSuppression(db, tenant, invAttempt.invoiceId)).toBeNull();
      await db('invoice_autopay_attempts').where(directRow).update({ status: 'processing' });
      expect(await checkDirectOwner()).toMatchObject({ owner: 'none', reason: 'algapay-collection-conflict' });
      expect(await readPortal()).toMatchObject({ canPay: false });
      const processing = await db('invoice_autopay_attempts').where(directRow).first('attempt_id');
      expect(await checkDirectOwner(processing.attempt_id)).toMatchObject({ owner: 'direct', verifiedBalanceDue: 10_500 });
      expect(await getAlgaPayDelegationPromptSuppression(db, tenant, invAttempt.invoiceId)).toBe('payment_pending');
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invAttempt.invoiceId, db)).toMatchObject({
        status: 'unavailable', reason: 'payment_pending',
      });
      const { attempt: directAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invAttempt.remoteRequestId,
      });
      await engine.pollEvents(tenant, connectionId);
      expect(
        await db('algapay_attempt_reservations').where({ tenant, attempt_ref: directAtt.attempt_id }),
      ).toHaveLength(0);
      await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
      expect(await findRemotePaymentsForRequest(invAttempt.remoteRequestId)).toHaveLength(0);
      await db('invoice_autopay_attempts').where(directRow).update({ status: 'failed' });
      expect(await getAlgaPayDelegationPromptSuppression(db, tenant, invAttempt.invoiceId)).toBeNull();
      expect(await lookupAlgaPayInvoiceHostedLink(tenant, invAttempt.invoiceId, db)).toMatchObject({ status: 'ready' });
      expect(await readPortal()).toMatchObject({ canPay: true, balanceDueMinor: 10_500 });

      await db('invoices').where(directRow).update({ status: 'paid' });
      await db('invoice_autopay_attempts').where(directRow).update({ status: 'succeeded' });
      expect(await readPortal()).toMatchObject({ canPay: false });
      expect(await getAlgaPayDelegationPromptSuppression(db, tenant, invAttempt.invoiceId)).toBe('nothing_due');

      for (const status of ['scheduled', 'processing']) {
        const invAttempt = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 10_500 });
        await db('invoice_autopay_attempts').insert({
          tenant,
          attempt_id: randomUUID(),
          invoice_id: invAttempt.invoiceId,
          status,
        });
        await expectDirectActivityBlocksConfirmation(invAttempt.invoiceId, invAttempt.remoteRequestId);
      }

      for (const status of ['creating', 'active', 'expire_pending', 'completed']) {
        const invLink = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 11_500 });
        await db('invoice_payment_links').insert({
          tenant,
          link_id: randomUUID(),
          invoice_id: invLink.invoiceId,
          external_link_id: `cs_${randomUUID()}`,
          provider_type: 'stripe',
          url: 'https://checkout.stripe.com/t004',
          amount: 11_500,
          currency: 'USD',
          status,
          metadata: status === 'completed' ? { expire_state: 'confirmed', payment_intent: 'pi_unposted_t004' } : {},
        });
        await expectDirectActivityBlocksConfirmation(invLink.invoiceId, invLink.remoteRequestId);
      }

      // Case 4: Pure AlgaPay-owned invoice (delegated, no direct mandate/attempt/link) ->
      //   S6 resolves 'algapay' (blocking direct AutopayService), and AlgaPay confirmation approves cleanly!
      const invAlgaPay = await seedAndPublishDelegatedInvoice(tenant, connectionId, { totalAmount: 12_500 });
      const ownerRes = await resolveInvoiceCollectionOwner({
        tenantId: tenant,
        invoiceId: invAlgaPay.invoiceId,
        purpose: 'autopay',
        knex: db,
      });
      expect(ownerRes).toEqual({ owner: 'algapay', reason: 'delegated', initialCreditResolved: true });
      expect(ownerPermitsDirectAutopay(ownerRes)).toBe(false);

      const { attempt: okAtt } = await control('algapay/actions/request-confirmation', {
        connectionId: remoteConnectionId,
        requestId: invAlgaPay.remoteRequestId,
      });
      await engine.pollEvents(tenant, connectionId);
      await engine.dispatchOutbox(tenant, connectionId, { limit: 10 });
      expect(await findRemotePaymentsForRequest(invAlgaPay.remoteRequestId)).toHaveLength(1);
      expect(
        (await db('algapay_attempt_reservations').where({ tenant, attempt_ref: okAtt.attempt_id }).first())?.status,
      ).toBe('confirmed');
    } finally {
      for (const table of createdTables) {
        await db.raw(`DROP TABLE IF EXISTS public."${table}"`);
      }
    }
  });
});
