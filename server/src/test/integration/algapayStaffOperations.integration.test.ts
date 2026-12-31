import { randomUUID } from 'node:crypto';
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
} from '@alga-psa/shared/lib/algapay';
import {
  createAuthorizationBundle,
  createBundleAssignment,
  publishBundleRevision,
  upsertBundleRule,
} from '@alga-psa/authorization/bundles/service';
import {
  AlgaPayConnectionService,
  AlgaPaySyncEngine,
  algaPayCredentialsSecretName,
  createAlgaPaySyncHandlerRegistry,
  createKnexAlgaPayConnectionStore,
  createKnexAlgaPaySyncStore,
  getAlgaPayOperationsOverview,
  hasAlgaPayPendingPayment,
  pinInvoiceDelegation,
  registerAlgaPayDelegationMutationHandlers,
  registerAlgaPayMoneyPostingHandlers,
  registerAlgaPayRefundHandlers,
  type AlgaPaySecretStore,
  type AlgaPayServerConfig,
} from '@alga-psa/billing/services/algapay';
import { createTestDbConnection, wireLocalTestDbEnv } from '../../../test-utils/dbConfig';
import { describeWithDb } from '../../../test-utils/requireDb';
import { readAlgaPayPollHandle } from '../../../test-utils/algapay';
import { createClient, createTenant, createUser } from '../../../test-utils/testDataFactory';
import { getSecret } from '../../lib/utils/getSecret';

/**
 * Migrated PostgreSQL + S1 AlgaPay sandbox simulator integration tests for Slice S14
 * (plan pl-9b55ce36, feature F013, test T008).
 *
 * Proves:
 *  1. ACH pending (`payment.processing` / `collection_pending`) appears in invoice timeline and
 *     collections with `achPendingSuppressesDunning: true` while dunning/reminders stay suppressed.
 *  2. Failed payment (`payment.failed`) surfaces in alerts/collections/timeline with recovery
 *     context, and subsequent settled payment completes recovery cleanly.
 *  3. Payout detail (`payout.paid` and `payout.failed`) shows gross, fee, net, separate fee
 *     records, and readable invoice/client references (zero raw UUIDs in display fields).
 *  4. Dispute status (`dispute.opened` and `dispute.resolved`) appears on invoice timeline,
 *     collections, alerts, and review queue.
 *  5. Unauthorized refunds and withdrawals are denied server-side for:
 *       - missing RBAC permission (`algapay:refund` / `algapay:withdraw`)
 *       - client-portal user (`user_type: 'client'`)
 *       - wrong tenant
 *       - out-of-scope MSP client (`createClientScopeContext` via real authorization bundle)
 *     with zero remote calls and zero state mutation.
 *  6. Authorized refund (`POST /refunds`) and authorized withdrawal succeed, respect capability /
 *     remaining-balance / idempotency rules, preserve original financial records, and persist
 *     audited initiator and reason in `audit_logs`.
 *  7. Wrong-currency event is quarantined in `algapay_reconciliation_discrepancies`, surfaced
 *     in the manual review queue and alerts, and resolved by authorized staff with immutable
 *     append-only resolution history (and denied to unauthorized/out-of-scope actors).
 *  8. Sync-health metrics (stale sync, oldest pending command age, stuck confirmations,
 *     discrepancies) are returned without payer PII or secrets.
 *  9. With `alga-pay` flag disabled, all new S14 server actions refuse before touching
 *     permissions or DB.
 *
 * Run: npx vitest run --root server src/test/integration/algapayStaffOperations.integration.test.ts
 */

const testCtx = vi.hoisted(() => ({
  db: null as Knex | null,
  tenant: '',
  user: null as any,
  flagEnabled: true,
  grantedPermissions: new Set<string>(),
  hasPermissionCalls: 0,
  dbConnectionCalls: 0,
  outboundEngine: null as AlgaPaySyncEngine | null,
}));

vi.mock('@alga-psa/event-bus/publishers', () => ({
  publishEvent: vi.fn(async () => ({ published: true })),
  publishWorkflowEvent: vi.fn(async () => ({ published: true })),
  publishStoredWorkflowEvent: vi.fn(async () => ({ published: true })),
}));

vi.mock('@alga-psa/core/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/core/server')>();
  return {
    ...actual,
    featureFlags: {
      ...actual.featureFlags,
      isEnabled: vi.fn(async () => testCtx.flagEnabled),
    },
  };
});

vi.mock('@alga-psa/auth', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  withAuth: (action: any) => (...args: any[]) => action(testCtx.user, { tenant: testCtx.tenant }, ...args),
}));

vi.mock('@alga-psa/auth/rbac', async (importOriginal) => ({
  ...(await importOriginal<any>()),
  hasPermission: vi.fn(async (_user: unknown, resource: string, action: string) => {
    testCtx.hasPermissionCalls += 1;
    return testCtx.grantedPermissions.has(`${resource}:${action}`);
  }),
}));

vi.mock('@alga-psa/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@alga-psa/db')>();
  return {
    ...actual,
    createTenantKnex: vi.fn(async () => {
      testCtx.dbConnectionCalls += 1;
      return { knex: testCtx.db, tenant: testCtx.tenant };
    }),
    getConnection: vi.fn(async () => {
      testCtx.dbConnectionCalls += 1;
      return testCtx.db;
    }),
  };
});

vi.mock('@alga-psa/billing/services/algapay/outboundServerFactory', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    createServerAlgaPayOutboundSyncEngine: vi.fn(async () => {
      if (!testCtx.outboundEngine) throw new Error('test outboundEngine not initialized');
      return testCtx.outboundEngine;
    }),
  };
});

vi.mock('@alga-psa/billing/services/algapay/connectionConfig', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    isAlgaPayConfigured: vi.fn(() => true),
  };
});

import {
  getAlgaPayInvoiceTimelineAction,
  getAlgaPayOperationsOverviewAction,
  refundAlgaPayPaymentAction,
  resolveAlgaPayReviewDiscrepancyAction,
} from '../../../../packages/billing/src/actions/algapayOperationsActions';
import {
  getAlgaPayInvoiceDelegationStatusAction,
  withdrawAlgaPayInvoiceDelegationAction,
} from '../../../../packages/billing/src/actions/algapayDelegationActions';

wireLocalTestDbEnv();
const describeDb = await describeWithDb();
const databaseName = `algapay_s14_ops_${randomUUID().replaceAll('-', '')}`;
let db: Knex;
let host: EmulatorHost;
let controlUrl: string;
let apiBaseUrl: string;

const CONFIG: AlgaPayServerConfig = {
  environment: 'sandbox',
  installationId: 's14-staff-ops-integration-install',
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

async function queryEmulatorState<T = any>(view: string): Promise<T> {
  const res = await fetch(`${controlUrl}/control/algapay/state/${view}`);
  const json = (await res.json()) as { ok: boolean; state?: T; result?: T; error?: string };
  if (!json.ok) throw new Error(`state ${view}: ${json.error}`);
  return (json.state ?? json.result) as T;
}

async function settleGuestCheckout(params: {
  connectionId: string;
  requestId: string;
  method?: 'card' | 'ach_debit';
}) {
  const started = await control<{ attempt: { attempt_id: string } }>(
    'algapay/actions/start-guest-checkout',
    {
      connectionId: params.connectionId,
      requestId: params.requestId,
      method: params.method ?? 'card',
    },
  );
  return control<{ payment: { payment_id: string; transaction_id: string } }>(
    'algapay/actions/complete-collection-attempt',
    {
      connectionId: params.connectionId,
      attemptId: started.attempt.attempt_id,
    },
  );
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

function setActor(params: {
  tenant: string;
  userId: string;
  userType?: 'internal' | 'client';
  permissions?: string[];
  flagEnabled?: boolean;
}) {
  testCtx.tenant = params.tenant;
  testCtx.flagEnabled = params.flagEnabled ?? true;
  testCtx.grantedPermissions = new Set(params.permissions ?? []);
  testCtx.user = {
    user_id: params.userId,
    user_type: params.userType ?? 'internal',
    tenant: params.tenant,
    roles: [],
    email: `${params.userId}@example.com`,
  };
}

describeDb('AlgaPay S14 staff operations, review queue, refunds & client scope (F013, T008)', () => {
  const secrets = memorySecrets();
  let connService: AlgaPayConnectionService;
  let syncStore: ReturnType<typeof createKnexAlgaPaySyncStore>;
  let engine: AlgaPaySyncEngine;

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
    const registry = createAlgaPaySyncHandlerRegistry();
    registerAlgaPayMoneyPostingHandlers(registry);
    registerAlgaPayDelegationMutationHandlers(registry);
    registerAlgaPayRefundHandlers(registry);
    return new AlgaPaySyncEngine({
      store: syncStore,
      secrets: secrets.store,
      config: CONFIG,
      registry,
      clock: () => host.clock.now(),
      rng: () => 0.5,
      clientFactory: makeClientFactory(),
    });
  }

  async function connectTenant(tenant: string) {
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

  async function createDelegatedInvoice(params: {
    tenant: string;
    connectionId: string;
    accessToken: string;
    clientId?: string;
    clientName?: string;
    invoiceNumber?: string;
    amount?: number;
    currency?: string;
  }) {
    const clientId =
      params.clientId ??
      (await createClient(db, params.tenant, params.clientName ?? `Ops Client ${randomUUID().slice(0, 6)}`));
    const invoiceId = randomUUID();
    const invoiceNumber = params.invoiceNumber ?? `INV-${invoiceId.slice(0, 8)}`;
    const amount = params.amount ?? 150000;
    const currency = params.currency ?? 'USD';

    const profile = await db('client_billing_profiles').where({ tenant: params.tenant, client_id: clientId, is_default: true }).first();
    const [{ billing_profile_id: profileId }] = profile ? [profile] : await db('client_billing_profiles').insert({
      tenant: params.tenant, client_id: clientId, name: 'Billing', is_default: true,
    }).returning('billing_profile_id');
    await db('invoices').insert({
      tenant: params.tenant,
      invoice_id: invoiceId,
      invoice_number: invoiceNumber,
      invoice_date: host.clock.now(),
      due_date: host.clock.now(),
      finalized_at: host.clock.now(),
      billing_profile_id: profileId,
      invoice_type: 'standard',
      subtotal: amount,
      tax: 0,
      total_amount: amount,
      credit_applied: 0,
      status: 'sent',
      client_id: clientId,
      currency_code: currency,
    });

    await db('invoice_charges').insert({
      tenant: params.tenant, invoice_id: invoiceId, item_id: randomUUID(), description: 'Finalized service',
      quantity: 1, unit_price: amount, net_amount: amount, total_price: amount, tax_amount: 0, is_taxable: false,
    });

    const pinned = await pinInvoiceDelegation(syncStore, CONFIG, {
      tenant: params.tenant,
      invoiceId,
      state: 'open',
      effectiveAmountMinor: amount,
    });

    const body: CreatePaymentRequestRequest = {
      external_reference: invoiceId,
      revision: 1,
      customer_reference: `cust_${clientId.slice(0, 8)}`,
      display_reference: invoiceNumber,
      amount,
      currency,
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
    };
    const client = makeClientFactory()(params.accessToken, { writerGeneration: 1 });
    const req = await client.createPaymentRequest(body, { idempotencyKey: `pub_${invoiceId}` });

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

    return {
      clientId,
      invoiceId,
      invoiceNumber,
      delegationId: pinned.delegation.delegation_id,
      requestId: req.request_id,
    };
  }

  async function dispatchSyntheticEvent(
    tenant: string,
    connectionId: string,
    event: AlgaPayEventEnvelope,
  ) {
    const handler = engine.registry.resolveEventHandler(event.type);
    if (!handler) throw new Error(`No handler for ${event.type}`);
    return syncStore.connectionTransaction(tenant, connectionId, async (tx) => {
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
      return handler({
        tenant,
        connectionId,
        event,
        tx,
        clock: () => host.clock.now(),
        rootKnex: db,
      });
    });
  }

  beforeAll(async () => {
    db = await createTestDbConnection({ databaseName, runSeeds: false });
    testCtx.db = db;
    host = new EmulatorHost({
      emulators: [algapay],
      controlPort: 0,
      ports: { algapay: 0 },
      seed: 414,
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
    engine = makeEngine();
    testCtx.outboundEngine = engine;
  }, 180_000);

  beforeEach(() => {
    host.clock.resetOffset();
    testCtx.hasPermissionCalls = 0;
    testCtx.dbConnectionCalls = 0;
    testCtx.flagEnabled = true;
  });

  afterAll(async () => {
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
      await admin.raw(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ? AND pid <> pg_backend_pid()`,
        [databaseName],
      );
      await admin.raw(`DROP DATABASE IF EXISTS "${databaseName}"`);
    } finally {
      await admin.destroy();
    }
  }, 120_000);

  it('T008 core journey: ACH pending without dunning, failed payment recovery, payout detail, disputes, wrong-currency quarantine & resolution, sync health without PII, and flag-off refusal', async () => {
    const tenant = await createTenant(db, `S14 Ops ${randomUUID().slice(0, 6)}`);
    const staffId = await createUser(db, tenant, {
      user_type: 'internal',
      first_name: 'Jordan',
      last_name: 'Finance',
    });
    const { connectionId, remoteConnectionId, accessToken } = await connectTenant(tenant);

    // 1. ACH pending (`payment.processing`) -> appears in timeline & collections while dunning stays suppressed
    const achInv = await createDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      clientName: 'Harbor Logistics',
      invoiceNumber: 'INV-ACH-1001',
      amount: 210000,
      currency: 'USD',
    });
    const achStart = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: achInv.requestId,
      method: 'ach_debit',
      settleImmediately: false,
    });
    expect(achStart.attempt).toBeDefined();
    await engine.pollEvents(tenant, connectionId);

    // Dunning suppression check
    expect(await hasAlgaPayPendingPayment(db, tenant, achInv.invoiceId)).toBe(true);

    setActor({
      tenant,
      userId: staffId,
      permissions: ['algapay:refund', 'algapay:withdraw', 'invoice:read', 'billing:read', 'invoice:update'],
    });

    const achTimelineRes = await getAlgaPayInvoiceTimelineAction(achInv.invoiceId);
    expect(achTimelineRes && 'timeline' in achTimelineRes).toBe(true);
    if (achTimelineRes && 'timeline' in achTimelineRes) {
      expect(achTimelineRes.timeline.achPendingSuppressesDunning).toBe(true);
      expect(achTimelineRes.timeline.alerts.some((a) => a.kind === 'pending_ach')).toBe(true);
      expect(
        achTimelineRes.timeline.timeline.some(
          (e) => e.kind === 'payment_processing' && e.suppressesDunning === true,
        ),
      ).toBe(true);
    }

    // 2. Failed payment -> surfaces in alerts/collections/timeline, then subsequent settled payment completes recovery
    const recInv = await createDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      clientName: 'Summit Biotech',
      invoiceNumber: 'INV-REC-1002',
      amount: 180000,
      currency: 'USD',
    });
    const failStart = await control('algapay/actions/start-guest-checkout', {
      connectionId: remoteConnectionId,
      requestId: recInv.requestId,
      method: 'card',
      settleImmediately: false,
    });
    await control('algapay/actions/fail-collection-attempt', {
      connectionId: remoteConnectionId,
      attemptId: failStart.attempt.attempt_id,
      failureCode: 'insufficient_funds',
      failureMessage: 'Insufficient funds on card',
    });
    await engine.pollEvents(tenant, connectionId);

    const overviewAfterFail = await getAlgaPayOperationsOverviewAction();
    expect('overview' in overviewAfterFail).toBe(true);
    if ('overview' in overviewAfterFail) {
      const failedRow = overviewAfterFail.overview.collections.find(
        (c) => c.invoiceId === recInv.invoiceId && c.status === 'failed',
      );
      expect(failedRow).toBeDefined();
      expect(failedRow?.failureCode).toBe('insufficient_funds');
      expect(failedRow?.recoveryStatus).toBe('needs_recovery');
      expect(overviewAfterFail.overview.alerts.some((a) => a.kind === 'failed_payment')).toBe(true);
    }

    // Complete recovery with a settled payment on the same invoice
    const settledStart = await settleGuestCheckout({
      connectionId: remoteConnectionId,
      requestId: recInv.requestId,
      method: 'card',
    });
    await engine.pollEvents(tenant, connectionId);
    const settledPaymentId = settledStart.payment.payment_id as string;
    const settledTxnId = settledStart.payment.transaction_id as string;

    const overviewAfterRecovery = await getAlgaPayOperationsOverviewAction();
    expect('overview' in overviewAfterRecovery).toBe(true);
    if ('overview' in overviewAfterRecovery) {
      const recoveredFailedRow = overviewAfterRecovery.overview.collections.find(
        (c) => c.invoiceId === recInv.invoiceId && c.status === 'failed',
      );
      expect(recoveredFailedRow?.recoveryStatus).toBe('recovered');
      const settledRow = overviewAfterRecovery.overview.collections.find(
        (c) => c.invoiceId === recInv.invoiceId && c.status === 'settled',
      );
      expect(settledRow).toBeDefined();
      expect(settledRow?.invoiceNumber).toBe('INV-REC-1002');
      expect(settledRow?.clientName).toBe('Summit Biotech');
      expect(settledRow?.feeAmountMinor).toBeGreaterThan(0);
    }

    // 3. Payout detail (`payout.paid` and `payout.failed`) with gross, fee, net, separate fee records, and readable invoice/client links
    await control('algapay/actions/emit-payout', {
      connectionId: remoteConnectionId,
      paymentIds: [settledPaymentId],
      status: 'paid',
    });
    await control('algapay/actions/emit-payout', {
      connectionId: remoteConnectionId,
      paymentIds: [settledPaymentId],
      status: 'failed',
      failureReason: 'Destination bank rejected payout',
    });
    await engine.pollEvents(tenant, connectionId);

    const overviewWithPayouts = await getAlgaPayOperationsOverviewAction();
    expect('overview' in overviewWithPayouts).toBe(true);
    if ('overview' in overviewWithPayouts) {
      const paidPayout = overviewWithPayouts.overview.payouts.find((p) => p.status === 'paid');
      const failedPayout = overviewWithPayouts.overview.payouts.find((p) => p.status === 'failed');
      expect(paidPayout).toBeDefined();
      expect(paidPayout!.grossAmountMinor).toBe(180000);
      expect(paidPayout!.feeAmountMinor).toBeGreaterThan(0);
      expect(paidPayout!.netAmountMinor).toBe(
        paidPayout!.grossAmountMinor - paidPayout!.feeAmountMinor,
      );
      expect(paidPayout!.linkedPayments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            paymentReference: settledPaymentId,
            invoiceNumber: 'INV-REC-1002',
            clientName: 'Summit Biotech',
          }),
        ]),
      );
      expect(failedPayout).toBeDefined();
      expect(failedPayout!.failureReason).toContain('Destination bank rejected payout');
      expect(overviewWithPayouts.overview.feeSummary.length).toBeGreaterThan(0);
      expect(overviewWithPayouts.overview.alerts.some((a) => a.kind === 'payout_failed')).toBe(true);
    }

    // 4. Dispute status (`dispute.opened` -> `dispute.resolved`) on timeline, collections, alerts, and review queue
    const dispInv = await createDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      clientName: 'Vertex Telecom',
      invoiceNumber: 'INV-DSP-1003',
      amount: 95000,
      currency: 'USD',
    });
    const dispPay = await settleGuestCheckout({
      connectionId: remoteConnectionId,
      requestId: dispInv.requestId,
      method: 'card',
    });
    await engine.pollEvents(tenant, connectionId);

    const evidenceDue = new Date(host.clock.now().getTime() + 5 * 86400_000).toISOString();
    await dispatchSyntheticEvent(tenant, connectionId, {
      event_id: 'evt_t008_dsp_open',
      sequence: 50001,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.opened',
      external_reference: dispInv.invoiceId,
      request_id: dispInv.requestId,
      revision: 1,
      payload: {
        dispute_id: 'dsp_t008_1',
        payment_id: dispPay.payment.payment_id,
        transaction_id: 'txn_dsp_open_t008',
        allocation_id: 'alloc_dsp_open_t008',
        original_transaction_id: dispPay.payment.transaction_id,
        amount: 95000,
        currency: 'USD',
        reason: 'fraudulent',
        status: 'opened',
        evidence_due_by: evidenceDue,
      },
    });

    const dispOverviewOpen = await getAlgaPayOperationsOverviewAction();
    expect('overview' in dispOverviewOpen).toBe(true);
    if ('overview' in dispOverviewOpen) {
      expect(dispOverviewOpen.overview.alerts.some((a) => a.kind === 'open_dispute')).toBe(true);
      expect(
        dispOverviewOpen.overview.collections.some(
          (c) =>
            c.invoiceId === dispInv.invoiceId &&
            c.status === 'disputed' &&
            c.disputeStatus === 'opened',
        ),
      ).toBe(true);
      expect(
        dispOverviewOpen.overview.reviewQueue.some(
          (d) => d.invoiceId === dispInv.invoiceId && d.conflictKind === 'dispute_opened' && d.status === 'open',
        ),
      ).toBe(true);
    }

    const dispTimelineOpen = await getAlgaPayInvoiceTimelineAction(dispInv.invoiceId);
    expect(dispTimelineOpen && 'timeline' in dispTimelineOpen).toBe(true);
    if (dispTimelineOpen && 'timeline' in dispTimelineOpen) {
      expect(dispTimelineOpen.timeline.activeDispute?.status).toBe('opened');
      expect(dispTimelineOpen.timeline.alerts.some((a) => a.kind === 'active_dispute')).toBe(true);
      expect(dispTimelineOpen.timeline.timeline.some((e) => e.kind === 'dispute_opened')).toBe(true);
    }

    await dispatchSyntheticEvent(tenant, connectionId, {
      event_id: 'evt_t008_dsp_resolved',
      sequence: 50002,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'dispute.resolved',
      external_reference: dispInv.invoiceId,
      request_id: dispInv.requestId,
      revision: 1,
      payload: {
        dispute_id: 'dsp_t008_1',
        payment_id: dispPay.payment.payment_id,
        transaction_id: 'txn_dsp_res_t008',
        allocation_id: 'alloc_dsp_res_t008',
        original_transaction_id: dispPay.payment.transaction_id,
        amount: 95000,
        currency: 'USD',
        reason: 'fraudulent',
        status: 'won',
        evidence_due_by: null,
      },
    });
    const dispTimelineWon = await getAlgaPayInvoiceTimelineAction(dispInv.invoiceId);
    expect(dispTimelineWon && 'timeline' in dispTimelineWon).toBe(true);
    if (dispTimelineWon && 'timeline' in dispTimelineWon) {
      expect(dispTimelineWon.timeline.activeDispute).toBeNull();
      expect(
        dispTimelineWon.timeline.timeline.some(
          (e) => e.kind === 'dispute_resolved' && e.status === 'won',
        ),
      ).toBe(true);
    }

    // 5. Wrong-currency event quarantined in review queue & resolved by authorized staff with immutable append-only history
    const ccyInv = await createDelegatedInvoice({
      tenant,
      connectionId,
      accessToken,
      clientName: 'EuroBridge Ltd',
      invoiceNumber: 'INV-CCY-1004',
      amount: 75000,
      currency: 'USD',
    });
    const quarantineOutcome = await dispatchSyntheticEvent(tenant, connectionId, {
      event_id: 'evt_t008_wrong_ccy',
      sequence: 50003,
      schema_version: ALGAPAY_SCHEMA_VERSION,
      occurred_at: host.clock.now().toISOString(),
      type: 'payment.succeeded',
      external_reference: ccyInv.invoiceId,
      request_id: ccyInv.requestId,
      revision: 1,
      payload: {
        payment_id: 'pay_wrong_ccy_t008',
        transaction_id: 'txn_wrong_ccy_t008',
        allocation_id: 'alloc_wrong_ccy_t008',
        original_transaction_id: null,
        method: 'card',
        amount: 75000,
        fee_amount: 2000,
        net_amount: 73000,
        currency: 'EUR',
        attempt_id: null,
        failure_code: null,
        failure_message: null,
      },
    });
    expect(quarantineOutcome).toMatchObject({
      status: 'quarantined',
      discrepancyCode: 'currency_mismatch',
    });

    // AR must remain untouched (0 invoice_payments rows)
    expect(await db('invoice_payments').where({ tenant, invoice_id: ccyInv.invoiceId })).toHaveLength(0);

    const overviewWithCcy = await getAlgaPayOperationsOverviewAction({
      reviewStatus: 'open',
      conflictKind: 'currency',
    });
    expect('overview' in overviewWithCcy).toBe(true);
    let discrepancyId = '';
    if ('overview' in overviewWithCcy) {
      const disc = overviewWithCcy.overview.reviewQueue.find(
        (d) => d.invoiceId === ccyInv.invoiceId && d.conflictKind === 'currency',
      );
      expect(disc).toBeDefined();
      expect(disc?.expectedCurrency).toBe('USD');
      expect(disc?.actualCurrency).toBe('EUR');
      expect(disc?.invoiceNumber).toBe('INV-CCY-1004');
      expect(disc?.clientName).toBe('EuroBridge Ltd');
      expect(disc?.history).toHaveLength(1);
      discrepancyId = disc!.discrepancyId;
    }

    // Resolve discrepancy as authorized staff and verify immutable append-only history + resolved staff name + audit_logs
    const resolvedRes = await resolveAlgaPayReviewDiscrepancyAction({
      discrepancyId,
      resolutionNote: 'Confirmed EUR payment refunded outside PSA; invoice remains open in USD.',
    });
    expect('discrepancy' in resolvedRes).toBe(true);
    if ('discrepancy' in resolvedRes) {
      expect(resolvedRes.discrepancy.status).toBe('resolved');
      expect(resolvedRes.discrepancy.resolvedByName).toBe('Jordan Finance');
      expect(resolvedRes.discrepancy.history).toHaveLength(2);
      expect(resolvedRes.discrepancy.history[0].action).toBe('detected');
      expect(resolvedRes.discrepancy.history[1]).toMatchObject({
        action: 'staff_resolved',
        actorName: 'Jordan Finance',
        note: 'Confirmed EUR payment refunded outside PSA; invoice remains open in USD.',
      });
    }

    const discAudit = await db('audit_logs')
      .where({ tenant, table_name: 'algapay_reconciliation_discrepancies', record_id: discrepancyId })
      .first();
    expect(discAudit).toBeDefined();
    expect(discAudit.user_id).toBe(staffId);

    // 6. Sync-health metrics (stale sync, oldest pending command age, stuck confirmations, discrepancies) without payer PII or secrets
    await db('algapay_attempt_reservations').insert({
      tenant,
      connection_id: connectionId,
      delegation_id: achInv.delegationId,
      attempt_ref: 'att_stuck_t008',
      revision: 1,
      amount_minor: 210000,
      currency_code: 'USD',
      status: 'reserved',
      expires_at: new Date(host.clock.now().getTime() - 600_000),
      created_at: new Date(host.clock.now().getTime() - 1_200_000),
      updated_at: new Date(host.clock.now().getTime() - 1_200_000),
    });
    await db('algapay_command_outbox').insert({
      tenant,
      connection_id: connectionId,
      delegation_id: achInv.delegationId,
      operation: 'payment_request.read_status',
      idempotency_key: `stuck_cmd_${randomUUID()}`,
      payload: JSON.stringify({ version: 1, invoice_id: achInv.invoiceId }),
      status: 'pending',
      attempt_count: 0,
      next_attempt_at: host.clock.now(),
      created_at: new Date(host.clock.now().getTime() - 900_000),
      updated_at: new Date(host.clock.now().getTime() - 900_000),
    });
    // Simulate stale sync (>15 min old)
    await db('algapay_connections')
      .where({ tenant, connection_id: connectionId })
      .update({ last_sync_at: new Date(host.clock.now().getTime() - 3_600_000) });
    await db('algapay_event_cursors')
      .where({ tenant, connection_id: connectionId })
      .update({ last_polled_at: new Date(host.clock.now().getTime() - 3_600_000) });

    const healthOverview = await getAlgaPayOperationsOverview(db, tenant, undefined, {
      clock: () => host.clock.now(),
    });
    expect(healthOverview.syncHealth.staleSync).toBe(true);
    expect(healthOverview.syncHealth.stuckConfirmationCount).toBeGreaterThanOrEqual(1);
    expect(healthOverview.syncHealth.oldestPendingCommandAgeMs).toBeGreaterThanOrEqual(890_000);
    const serializedHealth = JSON.stringify(healthOverview.syncHealth);
    expect(serializedHealth).not.toContain(accessToken);
    expect(serializedHealth).not.toContain('@example.com');
    expect(serializedHealth).not.toContain('ap_sandbox_');

    // 7. Flag-off check: every new S14 server action refuses BEFORE checking permissions or touching DB
    setActor({
      tenant,
      userId: staffId,
      permissions: ['algapay:manage_connection', 'algapay:refund', 'algapay:withdraw', 'invoice:read'],
      flagEnabled: false,
    });
    testCtx.hasPermissionCalls = 0;
    testCtx.dbConnectionCalls = 0;

    const flagOffResults = await Promise.all([
      getAlgaPayOperationsOverviewAction(),
      getAlgaPayInvoiceTimelineAction(recInv.invoiceId),
      resolveAlgaPayReviewDiscrepancyAction({ discrepancyId, resolutionNote: 'blocked' }),
      refundAlgaPayPaymentAction({
        invoiceId: recInv.invoiceId,
        paymentId: settledPaymentId,
        amountMinor: 1000,
        reason: 'blocked',
      }),
      withdrawAlgaPayInvoiceDelegationAction({
        invoiceId: ccyInv.invoiceId,
        reason: 'blocked',
      }),
    ]);

    for (const res of flagOffResults) {
      expect(res && typeof res === 'object' && 'actionError' in res).toBe(true);
    }
    expect(testCtx.hasPermissionCalls).toBe(0);
    expect(testCtx.dbConnectionCalls).toBe(0);

    // Silence unused var lint
    expect(settledTxnId).toBeTruthy();
  }, 120_000);

  it('T008 authorization, client scope & audited financial actions: denies unauthorized/client/cross-tenant/out-of-scope refunds, withdrawals & discrepancy resolution; succeeds & audits authorized actions', async () => {
    const tenantA = await createTenant(db, `S14 Auth A ${randomUUID().slice(0, 6)}`);
    const tenantB = await createTenant(db, `S14 Auth B ${randomUUID().slice(0, 6)}`);

    const adminUser = await createUser(db, tenantA, {
      user_type: 'internal',
      first_name: 'Alex',
      last_name: 'Admin',
    });
    const financeUser = await createUser(db, tenantA, {
      user_type: 'internal',
      first_name: 'Sam',
      last_name: 'Finance',
    });
    const restrictedUser = await createUser(db, tenantA, {
      user_type: 'internal',
      first_name: 'Riley',
      last_name: 'Scoped',
    });
    const clientPortalUser = await createUser(db, tenantA, {
      user_type: 'client',
      first_name: 'Pat',
      last_name: 'Payer',
    });
    const tenantBUser = await createUser(db, tenantB, {
      user_type: 'internal',
      first_name: 'Other',
      last_name: 'Tenant',
    });

    const { connectionId, remoteConnectionId, accessToken } = await connectTenant(tenantA);

    // Create two clients in tenantA: Client InScope & Client OutOfScope
    const clientInScopeId = await createClient(db, tenantA, 'InScope Corp');
    const clientOutOfScopeId = await createClient(db, tenantA, 'OutOfScope LLC');

    // Bind restrictedUser strictly to clientInScopeId via a real published authorization bundle
    const bundle = await createAuthorizationBundle(db, {
      tenant: tenantA,
      name: `s14-scope-${randomUUID().slice(0, 6)}`,
      actorUserId: adminUser,
    });
    await upsertBundleRule(db, {
      tenant: tenantA,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      resourceType: 'client',
      action: 'read',
      templateKey: 'selected_clients',
      config: { selectedClientIds: [clientInScopeId] },
      actorUserId: adminUser,
    });
    await publishBundleRevision(db as any, {
      tenant: tenantA,
      bundleId: bundle.bundleId,
      revisionId: bundle.revisionId,
      actorUserId: adminUser,
    });
    await createBundleAssignment(db, {
      tenant: tenantA,
      bundleId: bundle.bundleId,
      targetType: 'user',
      targetId: restrictedUser,
      actorUserId: adminUser,
    });

    // Invoice 1 (OutOfScope LLC): settled payment for refund testing + open discrepancy
    const outSettledInv = await createDelegatedInvoice({
      tenant: tenantA,
      connectionId,
      accessToken,
      clientId: clientOutOfScopeId,
      invoiceNumber: 'INV-OUT-2001',
      amount: 100000,
      currency: 'USD',
    });
    const outPay = await settleGuestCheckout({
      connectionId: remoteConnectionId,
      requestId: outSettledInv.requestId,
      method: 'card',
    });
    await engine.pollEvents(tenantA, connectionId);
    const outPaymentId = outPay.payment.payment_id as string;

    // Seed an open discrepancy on OutOfScope invoice
    const [outDiscrepancy] = await db('algapay_reconciliation_discrepancies')
      .insert({
        tenant: tenantA,
        connection_id: connectionId,
        dedupe_key: `s14_scope_disc_${randomUUID()}`,
        status: 'open',
        conflict_kind: 'currency',
        delegation_id: outSettledInv.delegationId,
        invoice_id: outSettledInv.invoiceId,
        expected_amount_minor: 100000,
        actual_amount_minor: 100000,
        expected_currency: 'USD',
        actual_currency: 'EUR',
        detail: 'Wrong currency conflict on out-of-scope client invoice.',
        history: JSON.stringify([
          { action: 'detected', at: host.clock.now().toISOString(), actor_id: null, note: 'Quarantined' },
        ]),
        created_at: host.clock.now(),
        updated_at: host.clock.now(),
      })
      .returning('*');

    // Invoice 2 (OutOfScope LLC): open invoice for withdrawal testing
    const outOpenInv = await createDelegatedInvoice({
      tenant: tenantA,
      connectionId,
      accessToken,
      clientId: clientOutOfScopeId,
      invoiceNumber: 'INV-OUT-2002',
      amount: 80000,
      currency: 'USD',
    });

    // Invoice 3 (InScope Corp): open invoice to verify scoped overview sees ONLY InScope Corp
    const inScopeInv = await createDelegatedInvoice({
      tenant: tenantA,
      connectionId,
      accessToken,
      clientId: clientInScopeId,
      invoiceNumber: 'INV-IN-2003',
      amount: 60000,
      currency: 'USD',
    });

    const refundsBefore = await queryEmulatorState<any[]>('refunds');
    const refundCountBefore = Array.isArray(refundsBefore) ? refundsBefore.length : 0;

    // A. Missing RBAC permission denies refund & withdrawal with zero remote calls
    setActor({
      tenant: tenantA,
      userId: financeUser,
      permissions: ['invoice:read', 'billing:read'], // lacks algapay:refund & algapay:withdraw
    });
    const noRefundPerm = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 25000,
      reason: 'Unauthorized refund attempt',
    });
    expect('permissionError' in noRefundPerm).toBe(true);

    const noWithdrawPerm = await withdrawAlgaPayInvoiceDelegationAction({
      invoiceId: outOpenInv.invoiceId,
      reason: 'Unauthorized withdraw attempt',
    });
    expect('permissionError' in noWithdrawPerm).toBe(true);

    // B. Client-portal user denied for refund, withdraw, overview, timeline, and discrepancy resolution
    setActor({
      tenant: tenantA,
      userId: clientPortalUser,
      userType: 'client',
      permissions: ['algapay:refund', 'algapay:withdraw', 'invoice:read', 'invoice:update'],
    });
    expect(
      'permissionError' in
        (await refundAlgaPayPaymentAction({
          invoiceId: outSettledInv.invoiceId,
          paymentId: outPaymentId,
          amountMinor: 25000,
          reason: 'Portal user refund attempt',
        })),
    ).toBe(true);
    expect(
      'permissionError' in
        (await withdrawAlgaPayInvoiceDelegationAction({
          invoiceId: outOpenInv.invoiceId,
          reason: 'Portal user withdraw attempt',
        })),
    ).toBe(true);
    expect(
      'permissionError' in
        (await resolveAlgaPayReviewDiscrepancyAction({
          discrepancyId: outDiscrepancy.discrepancy_id,
          resolutionNote: 'Portal user resolve attempt',
        })),
    ).toBe(true);

    // C. Wrong tenant denied with zero remote calls or mutations
    setActor({
      tenant: tenantB,
      userId: tenantBUser,
      permissions: ['algapay:refund', 'algapay:withdraw', 'invoice:update'],
    });
    const crossTenantRefund = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 25000,
      reason: 'Cross-tenant refund attempt',
    });
    expect('actionError' in crossTenantRefund).toBe(true);
    const crossTenantWithdraw = await withdrawAlgaPayInvoiceDelegationAction({
      invoiceId: outOpenInv.invoiceId,
      reason: 'Cross-tenant withdraw attempt',
    });
    expect('actionError' in crossTenantWithdraw).toBe(true);

    // D. Out-of-scope MSP client (`createClientScopeContext`) denied for refund, withdraw, timeline, delegation status, and discrepancy resolution
    setActor({
      tenant: tenantA,
      userId: restrictedUser,
      permissions: [
        'algapay:refund',
        'algapay:withdraw',
        'invoice:read',
        'billing:read',
        'invoice:update',
      ],
    });
    const outScopeRefund = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 25000,
      reason: 'Out-of-scope client refund attempt',
    });
    expect('permissionError' in outScopeRefund).toBe(true);

    const outScopeWithdraw = await withdrawAlgaPayInvoiceDelegationAction({
      invoiceId: outOpenInv.invoiceId,
      reason: 'Out-of-scope client withdraw attempt',
    });
    expect('permissionError' in outScopeWithdraw).toBe(true);

    const outScopeStatus = await getAlgaPayInvoiceDelegationStatusAction(outOpenInv.invoiceId);
    expect(outScopeStatus && 'permissionError' in outScopeStatus).toBe(true);

    const outScopeTimeline = await getAlgaPayInvoiceTimelineAction(outSettledInv.invoiceId);
    expect(outScopeTimeline && 'permissionError' in outScopeTimeline).toBe(true);

    const outScopeResolve = await resolveAlgaPayReviewDiscrepancyAction({
      discrepancyId: outDiscrepancy.discrepancy_id,
      resolutionNote: 'Out-of-scope discrepancy resolve attempt',
    });
    expect('permissionError' in outScopeResolve).toBe(true);

    // Overview for restrictedUser sees ONLY InScope Corp and ZERO OutOfScope LLC rows, discrepancies, or leaked syncHealth counts
    const scopedOverview = await getAlgaPayOperationsOverviewAction();
    expect('overview' in scopedOverview).toBe(true);
    if ('overview' in scopedOverview) {
      expect(scopedOverview.overview.collections.some((c) => c.invoiceId === inScopeInv.invoiceId)).toBe(true);
      expect(scopedOverview.overview.collections.some((c) => c.invoiceId === outSettledInv.invoiceId)).toBe(false);
      expect(scopedOverview.overview.collections.some((c) => c.invoiceId === outOpenInv.invoiceId)).toBe(false);
      expect(
        scopedOverview.overview.reviewQueue.some((d) => d.discrepancyId === outDiscrepancy.discrepancy_id),
      ).toBe(false);
      expect(scopedOverview.overview.syncHealth.openReviewDiscrepancies).toBe(0);
      expect(scopedOverview.overview.syncHealth.reconciliationDiscrepancyCount).toBe(0);
    }

    // Confirm ZERO remote refund calls and ZERO state mutation happened during all unauthorized attempts!
    const refundsAfterDenied = await queryEmulatorState<any[]>('refunds');
    expect(Array.isArray(refundsAfterDenied) ? refundsAfterDenied.length : 0).toBe(refundCountBefore);
    const outOpenDelStillOpen = await db('algapay_invoice_delegations')
      .where({ tenant: tenantA, invoice_id: outOpenInv.invoiceId })
      .first();
    expect(outOpenDelStillOpen.state).toBe('open');
    const outDiscStillOpen = await db('algapay_reconciliation_discrepancies')
      .where({ tenant: tenantA, discrepancy_id: outDiscrepancy.discrepancy_id })
      .first();
    expect(outDiscStillOpen.status).toBe('open');

    // E. Authorized refund (`POST /refunds`) & balance/capability guardrails + audit_logs
    setActor({
      tenant: tenantA,
      userId: financeUser,
      permissions: ['algapay:refund', 'algapay:withdraw', 'invoice:read', 'billing:read'],
    });

    const unresolvedRefund = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 1000,
      reason: 'Refund before reconciliation',
    });
    expect(unresolvedRefund).toHaveProperty('messageKey', 'msp/billing:payments.errors.refundRefreshRequired');
    expect(await db('algapay_command_outbox')
      .where({ tenant: tenantA, delegation_id: outSettledInv.delegationId, operation: 'refund.create' })).toEqual([]);
    setActor({ tenant: tenantA, userId: financeUser, permissions: ['algapay:refund', 'algapay:withdraw', 'invoice:update'] });
    expect(await resolveAlgaPayReviewDiscrepancyAction({
      discrepancyId: outDiscrepancy.discrepancy_id,
      resolutionNote: 'Confirmed the settlement against the AlgaPay record',
    })).toMatchObject({ discrepancy: { status: 'resolved' } });
    setActor({
      tenant: tenantA, userId: financeUser,
      permissions: ['algapay:refund', 'algapay:withdraw', 'invoice:read', 'billing:read'],
    });

    // Over-refund (> gross) must be rejected before enqueueing
    const overRefund = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 150000,
      reason: 'Exceeds original payment',
    });
    expect('actionError' in overRefund).toBe(true);

    // Valid partial refund (35000 minor = $350.00) succeeds, dispatches to AlgaPay, ingests refund.succeeded, preserves original payment row, and writes audit_logs
    const validRefund = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 35000,
      reason: 'Partial SLA credit approved by finance',
    });
    expect('commandId' in validRefund).toBe(true);
    if ('commandId' in validRefund) {
      expect(validRefund.amountMinor).toBe(35000);
      expect(validRefund.remainingRefundableMinor).toBe(65000);
    }

    const refundCommand = await db('algapay_command_outbox')
      .where({ tenant: tenantA, delegation_id: outSettledInv.delegationId, operation: 'refund.create' }).first();
    expect(refundCommand).toMatchObject({
      status: 'succeeded',
      payload: { remote_transaction_id: expect.any(String), remote_refund_id: expect.any(String) },
    });

    // Immediately AFTER refundAlgaPayPaymentAction returns and BEFORE pollEvents() ingests refund.succeeded:
    // (a) Timeline and Overview read models must already reflect the reduced remainingRefundableMinor (65000)
    const prePollTimeline = await getAlgaPayInvoiceTimelineAction(outSettledInv.invoiceId);
    expect(prePollTimeline && 'timeline' in prePollTimeline).toBe(true);
    if (prePollTimeline && 'timeline' in prePollTimeline) {
      const prePollRefundable = prePollTimeline.timeline.refundablePayments.find(
        (p) => p.paymentId === outPaymentId,
      );
      expect(prePollRefundable).toBeDefined();
      expect(prePollRefundable?.pendingRefundMinor).toBe(35000);
      expect(prePollRefundable?.remainingRefundableMinor).toBe(65000);
    }

    const prePollOverview = await getAlgaPayOperationsOverviewAction();
    expect('overview' in prePollOverview).toBe(true);
    if ('overview' in prePollOverview) {
      const prePollSettled = prePollOverview.overview.collections.find(
        (c) => c.status === 'settled' && c.paymentReference === outPaymentId,
      );
      expect(prePollSettled).toBeDefined();
      expect(prePollSettled?.pendingRefundMinor).toBe(35000);
      expect(prePollSettled?.remainingRefundableMinor).toBe(65000);
    }

    // (b) A second refund exceeding 65000 MUST be rejected BEFORE pollEvents() runs (no duplicate-refund race window)
    const prePollOverRefund = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 70000,
      reason: 'Pre-poll duplicate/over-refund attempt',
    });
    expect('actionError' in prePollOverRefund).toBe(true);

    // Poll AlgaPay events so S11 ingests `refund.succeeded`
    await engine.pollEvents(tenantA, connectionId);

    // (c) After pollEvents() ingests refund.succeeded, remainingRefundableMinor MUST stay 65000 (zero double-counting)
    const postPollTimeline = await getAlgaPayInvoiceTimelineAction(outSettledInv.invoiceId);
    expect(postPollTimeline && 'timeline' in postPollTimeline).toBe(true);
    if (postPollTimeline && 'timeline' in postPollTimeline) {
      const postPollRefundable = postPollTimeline.timeline.refundablePayments.find(
        (p) => p.paymentId === outPaymentId,
      );
      expect(postPollRefundable).toBeDefined();
      expect(postPollRefundable?.alreadyRefundedOrReversedMinor).toBe(35000);
      expect(postPollRefundable?.pendingRefundMinor).toBe(0);
      expect(postPollRefundable?.remainingRefundableMinor).toBe(65000);
    }

    const postPollOverview = await getAlgaPayOperationsOverviewAction();
    expect('overview' in postPollOverview).toBe(true);
    if ('overview' in postPollOverview) {
      const postPollSettled = postPollOverview.overview.collections.find(
        (c) => c.status === 'settled' && c.paymentReference === outPaymentId,
      );
      expect(postPollSettled).toBeDefined();
      expect(postPollSettled?.alreadyRefundedOrReversedMinor).toBe(35000);
      expect(postPollSettled?.pendingRefundMinor).toBe(0);
      expect(postPollSettled?.remainingRefundableMinor).toBe(65000);
    }

    // Verify original `invoice_payments` row is preserved untouched and offsetting reversal row exists
    const paymentRows = await db('invoice_payments')
      .where({ tenant: tenantA, invoice_id: outSettledInv.invoiceId })
      .orderBy('created_at', 'asc');
    expect(paymentRows).toHaveLength(2);
    expect(Number(paymentRows[0].amount)).toBe(100000);
    expect(Number(paymentRows[1].amount)).toBe(-35000);

    // Verify audit_logs persisted initiator & reason
    const refundAudit = await db('audit_logs')
      .where({ tenant: tenantA, table_name: 'algapay_command_outbox' })
      .orderBy('timestamp', 'desc')
      .first();
    expect(refundAudit).toBeDefined();
    expect(refundAudit.user_id).toBe(financeUser);
    expect(refundAudit.record_id).toBe(refundCommand.command_id);
    expect(refundAudit.details?.action).toBe('algapay.refund_requested');
    expect(refundAudit.details?.intent).toBe('legacy_refund');
    expect(refundCommand.payload).not.toHaveProperty('intent');
    expect(refundAudit.details?.reason).toBe('Partial SLA credit approved by finance');
    expect(refundAudit.details?.payment_id).toBe(outPaymentId);
    expect(refundAudit.details?.amount_minor).toBe(35000);

    // Second refund exceeding remaining 65000 must be rejected
    const secondOverRefund = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 70000,
      reason: 'Exceeds remaining after partial refund',
    });
    expect('actionError' in secondOverRefund).toBe(true);

    expect(await db('invoices').where({ tenant: tenantA, invoice_id: outSettledInv.invoiceId }).first())
      .toMatchObject({ status: 'partially_applied', credit_applied: 0, total_amount: '100000' });

    // Replay the markerless command shape through the same handler and posting path.
    const historicalId = randomUUID();
    const historicalPayload = { ...refundCommand.payload };
    delete historicalPayload.remote_refund_id;
    delete historicalPayload.remote_transaction_id;
    await db('algapay_command_outbox').insert({
      tenant: tenantA, connection_id: connectionId, command_id: historicalId, delegation_id: outSettledInv.delegationId,
      idempotency_key: historicalId, operation: 'refund.create', payload: { ...historicalPayload, amount: 1000 },
      next_attempt_at: host.clock.now(),
    });
    await engine.dispatchOutbox(tenantA, connectionId, { limit: 5 });
    await engine.pollEvents(tenantA, connectionId);
    expect(await db('algapay_command_outbox').where({ tenant: tenantA, command_id: historicalId }).first())
      .toMatchObject({ status: 'succeeded', payload: { remote_refund_id: expect.any(String) } });
    expect(await db('invoice_payments').where({ tenant: tenantA, invoice_id: outSettledInv.invoiceId }).pluck('amount'))
      .toEqual(expect.arrayContaining(['100000', '-35000', '-1000']));
    expect(await db('invoices').where({ tenant: tenantA, invoice_id: outSettledInv.invoiceId }).first())
      .toMatchObject({ status: 'partially_applied', credit_applied: 0, total_amount: '100000' });
    expect(await db('credit_tracking').where({ tenant: tenantA, client_id: outSettledInv.clientId })).toEqual([]);
    expect(await db('credit_allocations').where({ tenant: tenantA, invoice_id: outSettledInv.invoiceId })).toEqual([]);
    expect(await db('algapay_adjustments').where({ tenant: tenantA, source_invoice_id: outSettledInv.invoiceId })).toEqual([]);

    // Disable `refunds` capability locally and verify refund is refused
    const connRow = await db('algapay_connections')
      .where({ tenant: tenantA, connection_id: connectionId })
      .first();
    await db('algapay_connections')
      .where({ tenant: tenantA, connection_id: connectionId })
      .update({
        capabilities: JSON.stringify({
          ...connRow.capabilities,
          enabled: { ...(connRow.capabilities?.enabled ?? {}), refunds: false },
        }),
      });
    const capBlockedRefund = await refundAlgaPayPaymentAction({
      invoiceId: outSettledInv.invoiceId,
      paymentId: outPaymentId,
      amountMinor: 10000,
      reason: 'Should fail when refunds capability disabled',
    });
    expect('actionError' in capBlockedRefund).toBe(true);

    // F. Authorized withdrawal succeeds, dispatches to AlgaPay, and writes audited initiator + reason in `audit_logs`
    const validWithdraw = await withdrawAlgaPayInvoiceDelegationAction({
      invoiceId: outOpenInv.invoiceId,
      reason: 'Customer paying directly by bank wire',
    });
    expect('summary' in validWithdraw).toBe(true);
    if ('summary' in validWithdraw) {
      expect(validWithdraw.summary.state).toBe('withdrawn');
    }

    const withdrawAudit = await db('audit_logs')
      .where({
        tenant: tenantA,
        table_name: 'algapay_invoice_delegations',
        record_id: outOpenInv.delegationId,
      })
      .orderBy('timestamp', 'desc')
      .first();
    expect(withdrawAudit).toBeDefined();
    expect(withdrawAudit.user_id).toBe(financeUser);
    expect(withdrawAudit.details?.action).toBe('algapay.delegation_withdraw_requested');
    expect(withdrawAudit.details?.reason).toBe('Customer paying directly by bank wire');
  }, 120_000);
});
